import { chatProblem } from './readers/index.ts'
import { LinkBackoff } from './recovery.ts'
// Every agent Shepherdr talks to is an ordinary herdr agent. This keeps which herdr agent and which log files belong
// to each chat, starts and resumes agents, and sends what you write: at once, even while the agent works (Claude Code,
// Codex and pi take it mid-turn, as steering). It waits only while the CLI shows a menu or permission prompt, where typed
// text could pick an option, or is still starting; then it goes in as soon as it can.
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { mkdirSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { Emitter } from '../source.ts'
import { readJson, writeJson } from '../store.ts'
import type { AgentRuntime, TermScreen } from '../../shared/types.ts'
import { herdr, Subscription, type AgentInfo, type AgentStatus, type HerdrError, type HerdrEvent, type ProcessInfo } from './herdr.ts'
import { missingWords, paneProgram, paneState, PaneMissing, waitsForAgent, type PaneLook, type PaneState } from './pane.ts'
import { ClaudeSessions, Reviewers, screenBackground, sessionBackground, type Background } from './readers/background.ts'
import { claudeHome, claudeLogPath, findClaudeLog, findCodexLog, findLog, findPiLogById, findPiLogsSince, logKind, mainCodexLog, piLogHeader, piUserTexts } from './readers/find.ts'
import { effortFor, modelArg } from './models.ts'
import { tag } from './chatlines.ts'
import { hookSettings, HookLogs, type Said } from './readers/hooks.ts'
import * as task from './mfs.ts'
import { boxDir, mirrored } from './mfs.ts'
import { agentEnv, BOX, helperDir, q, run, runSync } from './box.ts'
import { ROOT } from '../root.ts'
import { leftAtPrompt } from './commands.ts'
import { paneWrong, type Wrong } from './revive.ts'
import type { ResumeLook } from './resume.ts'
import { readCodexRuntime } from './codex-runtime.ts'
import { capturedTranscript, privateRuntimePath } from './autopilot-sandbox.ts'
import { SecretAccess } from './secret-access.ts'
import { isAgentProcess } from './agent-process.ts'

/** a log's name (its session id), wherever it lies: one named both by its mirrored path and by its own is one log */
const logName = (f: string) => f.slice(f.lastIndexOf('/') + 1)

/**
 * How long a wake's readiness check waits before it looks again, by how many looks it already made: herdr lists a CLI
 * its pane is starting before the CLI takes input, and a Pi loading a large session loads well past herdr's own
 * readiness wait. Bounded, with backoff, and then one failure. Nothing is started, closed or renamed meanwhile.
 */
export const RESUME_WAITS = [2_000, 4_000, 8_000, 16_000]

/** what a wake's look says when herdr did not answer at all: it learned nothing, which is not the same as a missing agent */
const HERDR_SILENT = 'herdr did not answer'

export async function isolatedReady(kind: string, inspect: () => Promise<Pick<AgentInfo, 'agent' | 'interactive_ready'> | undefined>, pause = () => new Promise<void>((resolve) => setTimeout(resolve, 500)), attempts = 120) {
  for (let i = 0; i < attempts; i++) {
    const info = await inspect()
    if (info?.agent === kind && info.interactive_ready === true) return
    await pause()
  }
  throw new Error(`${kind} did not become ready inside its isolation. Autopilot was not started.`)
}

/**
 * herdr starts an agent only in a pane already at its shell prompt, and over its socket API `agent.start` only queues
 * the launch: it answers before the agent is interactive and leaves the launch pending until something waits on the
 * agent. herdr's TUI reads a pending launch as "not started yet" (what you type waits) and refuses to close its pane.
 * So: wait for the prompt before asking, and wait on the agent afterwards. `agent_not_ready` is not a failure — herdr
 * took the launch and keeps the name — so it is finished by waiting, never by swallowing it or starting it again.
 */
export async function startAgent(o: {
  name: string
  kind: string
  pane: string
  args?: string[]
  start?: (name: string, kind: string, pane: string, args: string[]) => Promise<unknown>
  atPrompt?: (pane: string) => Promise<boolean>
  /** waits for herdr to settle the launch: herdr's own `agent.wait` unless a test says otherwise */
  ready?: (name: string) => Promise<unknown>
  pause?: () => Promise<void>
  tries?: number
}) {
  const start = o.start ?? herdr.start
  const atPrompt = o.atPrompt ?? herdr.paneIdle
  const ready = o.ready ?? herdr.waitReady
  const pause = o.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 750)))
  const tries = o.tries ?? 8
  for (let i = 0; ; i++) {
    // a new pane takes a moment to spawn its shell, and herdr answers `agent_not_ready` to a start that is too early
    if (!(await atPrompt(o.pane).catch(() => false))) {
      if (i >= tries) throw new Error('The pane never reached its shell prompt. No agent was started.')
      await pause()
      continue
    }
    try {
      await start(o.name, o.kind, o.pane, o.args ?? [])
    } catch (e) {
      if ((e as { code?: string }).code === 'agent_not_ready') {
        // it is starting: the name is kept, and starting it again would only race that launch
      } else if (i >= tries) {
        throw e
      } else {
        await pause()
        continue
      }
    }
    // the launch is over only once herdr has settled it. One that never reached herdr is asked again; a wait that
    // still can't be made, or an agent herdr still calls pending, is said aloud rather than passed off as finished.
    for (let j = 0; j <= 2; j++) {
      try {
        const settled = (await ready(o.name)) as { launch_pending?: boolean } | undefined
        if (settled?.launch_pending) console.error(`shepherdr: herdr still reports the launch of ${o.name} pending`)
        break
      } catch (e) {
        if (j >= 2) console.error(`shepherdr: herdr did not settle the launch of ${o.name}: ${(e as Error).message}`)
        else await pause()
      }
    }
    return
  }
}

/** Herdr starts a canonical command in the pane's shell. A login profile may have
 * replaced its PATH or aliased that command: use a clean non-login sh and verify
 * its actual process environment BEFORE asking Herdr to start any agent. */
export const isolatedShellCommand = (wrapper: string) => `exec /usr/bin/env PATH=${q(`${dirname(wrapper)}:/usr/local/bin:/usr/bin:/bin`)} ENV=/dev/null /bin/sh -i`
export async function isolatedShell(pane: string, wrapper: string, io = {
  idle: herdr.paneIdle, text: herdr.paneText, keys: herdr.paneKeys, info: herdr.processInfo,
  read: (file: string) => readFileSync(file, 'utf8'),
  pause: () => new Promise<void>((resolve) => setTimeout(resolve, 100)),
}) {
  const path = `${dirname(wrapper)}:/usr/local/bin:/usr/bin:/bin`
  let idle = false
  for (let i = 0; i < 100; i++) { if (await io.idle(pane)) { idle = true; break }; await io.pause() }
  if (!idle) throw new Error('The isolated launch shell did not become ready. No agent was started.')
  await io.text(pane, isolatedShellCommand(wrapper))
  await io.keys(pane, ['enter'])
  for (let i = 0; i < 100; i++) {
    const pid = (await io.info(pane)).shell_pid
    try {
      const argv = io.read(`/proc/${pid}/cmdline`).split('\0').filter(Boolean)
      const env = io.read(`/proc/${pid}/environ`).split('\0')
      if (argv.length === 2 && argv[0] === '/bin/sh' && argv[1] === '-i' && env.includes(`PATH=${path}`) && env.includes('ENV=/dev/null')) return
    } catch { /* shell is replacing itself */ }
    await io.pause()
  }
  throw new Error('Could not verify the clean isolated launch shell. No agent was started.')
}

/** the logs with each one once, where it first came, by the path it was named by last (a session carried to another
 *  folder goes on there): the same log twice is read twice, and a big one holds up the server */
export function uniqueLogs(logs: string[]): string[] {
  const at = new Map<string, number>()
  const out: string[] = []
  for (const f of logs) {
    const i = at.get(logName(f))
    if (i === undefined) (at.set(logName(f), out.length), out.push(f))
    else out[i] = f
  }
  return out
}

/** adds a log the record doesn't have yet; true when it was new */
function addLog(r: AgentRecord, f: string): boolean {
  if (!f) return false
  if (r.logs.some((x) => logName(x) === logName(f))) return false
  r.logs.push(f)
  return true
}

/** a Claude Code session, copied into the project folder of the cwd it resumes in (Claude Code looks for it only
 *  there) from wherever it was written on that machine; its log path, or nothing when there is none */
export function carryClaudeSession(id: string, cwd: string): string | undefined {
  const to = claudeLogPath(cwd, id)
  const sh = `[ -e "$1" ] && exit 0; src=$(ls -t "$2"/*/"$3.jsonl" 2>/dev/null | head -n 1); [ -n "$src" ] || exit 1; mkdir -p "$(dirname "$1")" && cp "$src" "$1"`
  return runSync(['/bin/sh', '-c', sh, 'carry', task.unmirrored(to), task.unmirrored(join(claudeHome(), 'projects')), id]).code === 0 ? to : undefined
}

/** the launch as args passes it: resolved when it starts (a model by its id, a level its model takes), and kept, so a
 *  later catalog cannot rewrite what a chat says it started on */
export const launchOf = (r: Pick<AgentRecord, 'kind' | 'model' | 'effort'>) => {
  const model = modelArg(r.kind, r.model)
  const effort = effortFor(r.kind, r.effort, r.model)
  return { kind: r.kind, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

export interface AgentRecord {
  /** Trusted isolation metadata; never set by a prompt. */
  isolation?: { run: string; home: string; captures?: string; control: string; path: string }
  /** Identity of this launch, for startup instructions and queued words: every replacement invalidates the old ones. */
  launchId?: string
  /** chat key */
  key: string
  /** herdr agent name */
  name: string
  /** herdr agent kind: claude, codex, pi */
  kind: string
  cwd: string
  /** herdr workspace label it lives in */
  workspace: string
  tab?: string
  model?: string
  effort?: string
  /** the launch it was started on, as passed: resolved then, so a later catalog does not rewrite it */
  launch?: { kind: string; model?: string; effort?: string }
  /** instructions appended to the CLI's system prompt (or sent first, hidden, where it has no such option) */
  system?: string
  /** log files, oldest first: one per session */
  logs: string[]
  /** the CLI's own session id (claude, pi), for resuming */
  sessionId?: string
  /** session ids this chat positively owns (launched or resumed by Shepherdr, reported active by herdr, or switched to by
   *  its own session command). Absent on records written before this was kept: their linked Pi logs stay unverified. */
  ownedSessions?: string[]
  /** the herdr pane this run was started in: a look at it never takes an agent of the same name in another pane for it */
  startedPane?: string
  started: number
  /** set when the agent's run ended for good (task done): writing resumes it */
  finished?: boolean
  /** 'ask' keeps the CLI's own approvals; otherwise (task agents) it runs without asking */
  access?: 'full' | 'ask'
  /** environment for its terminal: who it is to the shepherdr command */
  env?: Record<string, string>
  /** where its hooks record what it reports of itself (Claude Code: readers/hooks.ts) */
  hooks?: string
  /** the CLI, model and effort Settings said for its role when it last started on them: a change since is offered as
   *  a restart in its chat (restart.ts) */
  set?: { kind: string; model?: string; effort?: string }
}

export interface OutItem {
  generation?: string
  launchId?: string
  id: string
  key: string
  text: string
  /** a reaction line: shown as a faded pill until it goes in */
  reaction?: { message: string; emoji: string }
  at: number
  /** the screen's own id for it (Message.cid) */
  cid?: string
  /** a CLI command (/model, /compact): goes in only between turns */
  idle?: boolean
  /** a slash command you typed: Shepherdr follows what it does (commands.ts) */
  command?: boolean
  /** it met a pane that no longer held the agent: it waits for one that does, without standing in the way of what is
   *  behind it once holdFor is up (see stuck) */
  awaitsAgent?: boolean
}

/** what starts an agent: its record, the first thing it is told, and where its pane comes from when it isn't its
 *  workspace by label (a task's herdr worktree space) */
/** was: the label its workspace had before, renamed in place when that one is still open */
export type Spec = Omit<AgentRecord, 'logs' | 'started'> & {
  first?: string
  pane?: () => Promise<string>
  was?: string
  fresh?: boolean
  /** a launch for a Wake or a sleep resume: words for this chat wait for this run's route (holdForRoute) from before the CLI
   *  can be listed, and the bind at the end of the launch opens that gate again */
  gateRoute?: boolean
}

/** why what you send waits: a menu or permission prompt is up, the agent is starting (or its pane no longer holds it), a
 *  CLI command is mid-turn, or a wake has not bound its command route yet */
export type Hold = 'menu' | 'start' | 'turn' | 'route'

/** words meant for an agent met a pane that doesn't hold it: wait for its next run, or say why nothing was typed */
export type MissingWords = 'hold' | 'refuse'

/** how Shepherdr looks at a pane and types into it: herdr, unless a test says otherwise */
export interface PaneIO {
  info(pane_id: string): Promise<ProcessInfo>
  /** what herdr's agent API types into a named agent's pane, as a message */
  prompt(target: string, text: string): Promise<unknown>
  text(pane_id: string, text: string): Promise<unknown>
  keys(pane_id: string, keys: string[]): Promise<unknown>
  /** text and its Enter in one input admission, as the terminal takes them (herdr's pane.send_input) */
  run(pane_id: string, text: string): Promise<unknown>
}

export interface SendOpts {
  generation?: string
  /** a reaction line: shown as a faded pill until it goes in */
  reaction?: OutItem['reaction']
  /** starts (or resumes) the agent when it isn't running */
  ensure?: () => Promise<unknown>
  /** the screen's own id for it */
  cid?: string
  /** a CLI command: only between turns */
  idle?: boolean
  /** a slash command you typed (commands.ts) */
  command?: boolean
}

export interface Sent {
  waiting: boolean
  /** why it waits */
  waitsFor?: Hold
  item: OutItem
}

export const ROUTING_FAILURE = 'Could not provision private agent command routing'

/**
 * Why a route attempt could not ask herdr about a pane, in one plain condition: none of these is evidence about the run
 * itself, so each is tried again on a later pass (and none of them carries a route, a credential or a socket's words).
 */
function routeCondition(e: unknown) {
  const code = (e as { code?: string }).code ?? ''
  const message = (e as Error)?.message ?? ''
  if (code === 'pane_not_found' || code === 'stale_pane_target' || /no such pane|pane .*not found|gone/i.test(message)) return 'its pane is gone (asked again later)'
  if (code === 'timeout' || /timed out/i.test(message)) return 'herdr did not answer for its pane in time (asked again later)'
  if (code === 'unreachable' || code === 'lost' || code === 'closed') return 'herdr was not reachable (asked again later)'
  return 'its pane could not be read (asked again later)'
}

type Events = {
  routed: [key: string]
  status: [key: string, status: AgentStatus | 'gone']
  logs: [key: string]
  sent: [item: OutItem]
  /** what a screen sent couldn't go in */
  failed: [key: string]
  output: [key: string]
}

/** where the hooks of the agents Shepherdr starts record their events */
export const HOOKS_DIR = join(boxDir(), 'hooks')

/** where an agent's instructions are kept for its CLI to read */
const promptPath = (name: string) => join(boxDir(), 'prompts', `${name}.md`)

/**
 * The one place an agent's status is decided. What the agent reports of itself wins: its CLI's own hooks today (Claude
 * Code, readers/hooks.ts), OSC 7501's program status once herdr passes that on (then only `said` changes). herdr's
 * reading of its screen counts where the agent reports nothing (Codex, pi, one started before hooks), and for a menu
 * up between turns that no hook tells of (a rate-limit or login menu), where typed text could pick an option.
 */
export function statusFrom(said: Said | undefined, seen: AgentStatus | 'gone'): AgentStatus | 'gone' {
  if (seen === 'gone' || !said) return seen
  if (said.helper) return 'blocked'
  if (said.state !== 'idle') return said.state
  return seen === 'done' || seen === 'blocked' ? seen : 'idle'
}

/** what a refusal from herdr means for what you send: a menu is up, or the agent just started and herdr doesn't count
 *  it as its named agent yet ("agent shep-all is not an active named agent"); anything else, it can't go in */
export function holdFrom(e: unknown): Hold | undefined {
  // its pane fell back to a shell (or is gone): it waits for the agent that starts next
  if (waitsForAgent(e)) return 'start'
  const code = (e as HerdrError).code
  if (code === 'agent_blocked') return 'menu'
  if (code === 'agent_not_found' || code === 'agent_not_ready' || code === 'agent_not_running') return 'start'
  if (/not an active named agent/.test((e as Error)?.message ?? '')) return 'start'
  return undefined
}

/** herdr's refusals that mean the pane or the connection took nothing at all: what was meant for it is still for its
 *  next launch. `unreachable` is a socket that never connected, so no request was written. */
export function neverTyped(e: unknown) {
  const code = (e as HerdrError).code
  return (
    code === 'unreachable' ||
    code === 'pane_not_found' ||
    code === 'stale_pane_target' ||
    code === 'pane_unavailable' ||
    code === 'invalid_params' ||
    // herdr checked the input and refused it before queueing it (a key it doesn't know, a full or closed queue)
    code === 'pane_send_failed' ||
    code === 'invalid_key'
  )
}

/** what an agent's hooks said is read again at most this often */
const SAID_MS = 250

/** wraps text Shepherdr sends that is not for the chat (instructions, news), in a tag of what it is when it is one
 *  of its lines: <shepherdr><news task="SHE-9" event="merged">…</news></shepherdr>; readers' text is stripped of it */
export const hidden = (s: string, kind?: string, attrs: Record<string, string> = {}) => tag('shepherdr', {}, kind ? tag(kind, attrs, s) : s)
/** a news line Shepherdr carries itself (source.ts): an answer to a task a coordinator asked for, or news it forwards
 *  from another space. Not one a screen sent, so there is no screen to give it back to */
export const queuedNews = (cid?: string) => !!cid && (cid.startsWith('requested-news:') || cid.startsWith('forwarded-news:'))
/** news forwarded from another space: it waits for its coordinator quietly, as the news it is, though it keeps an id
 *  so that it can be taken back while no news is forwarded (see source.ts) */
export const forwardedNews = (cid?: string) => !!cid && cid.startsWith('forwarded-news:')

/** a news line Shepherdr carries that may no longer be said: the source said so after its pane was looked at, before
 *  anything was typed (see put), so the line is dropped rather than typed or kept */
class NotWanted extends Error {}
export { stripHidden } from './chatlines.ts'

/**
 * A launch's first words, in the order the agent reads them: the instructions a CLI has no flag for, then what waited
 * for the agent to be back in its pane, then what the launch itself tells it (a restart's note). The agent hears the
 * human's words before it acts on the restart, and the held message keeps its own id and bubble.
 */
export function launchOpening(instructions: string | undefined, held: OutItem[], first?: string): (string | OutItem)[] {
  return [...(instructions ? [instructions] : []), ...held, ...(first ? [first] : [])]
}

/**
 * What a launch puts in the outbox, as items: the instructions a CLI has no flag for belong to this launch (a later
 * launch says its own), while the launch's own words (a task's brief, a restart's note) belong to the chat. Those carry
 * no launchId, so a launch replaced before they went in cannot lose them: nothing of the human's is dropped.
 */
export function launchItems(opening: (string | OutItem)[], launchId: string, key: string, first?: string, now = Date.now()): OutItem[] {
  // launchOpening puts the launch's own words last: those, and what waited for the pane, belong to the chat itself
  const words = first ? opening.length - 1 : -1
  return opening.map((o, i) =>
    typeof o === 'string'
      ? { ...(i === words ? {} : { launchId }), id: randomUUID(), key, text: o, at: now }
      : // what waited for the pane belongs to the agent that just started, not to the pane that didn't hold the one before
        { ...o, awaitsAgent: undefined },
  )
}

export class Agents extends Emitter<Events> {
  records: Record<string, AgentRecord> = readJson('agents.json', {})
  outbox: OutItem[] = readJson('outbox.json', [])
  live = new Map<string, AgentInfo>()
  /** every agent herdr lists, named or not: one of ours can lose its name and still be right there in its pane */
  private agents: AgentInfo[] = []
  private adopted = new Set<string>()
  private byName = new Map<string, string>()
  private timer: ReturnType<typeof setInterval> | null = null
  private sub: Subscription
  readonly secretAccess = new SecretAccess()
  secretScope: (chat: string) => string[] | undefined = () => undefined
  private readingBackground = false
  private refreshing = false
  private stopped = false
  private retryAt = 0
  private recovery = new LinkBackoff()
  private routesAt = 0
  private routing = false
  private routes = new Map<string, string>()
  /** what a run's authority is issued under: a stop, a finish or a newer launch revokes it, and a bind that started before
   *  that can never grant authority afterwards (see bindRoute) */
  private routeEpoch = new Map<string, number>()
  /** the condition a chat's last route attempt stopped on, so one that keeps failing says it once rather than every pass */
  private routeSaid = new Map<string, string>()
  /** this worker's attempts, in order: two attempts made in one tick are ordered by this, so the helper keeps the later
   *  one's write and an earlier attempt's late write cannot land on top of it */
  private routeSeq = 0
  /** the attempts in flight for each chat: an attempt that fails leaves a proof alone while another attempt of the same
   *  chat may be writing it (see withdrawProof) */
  private routeInFlight = new Map<string, number>()
  /** how often the timer repairs routes, and how soon it asks again while a chat that is up has no route yet (each
   *  attempt is bounded, and a test turns both off or shortens them) */
  routesEvery = 30_000
  routesRetry = 5_000
  /** one route attempt's whole budget, herdr's answer for the pane and the provisioning write together: a pane herdr is
   *  slow or silent about ends an attempt rather than pinning a launch or a repair pass */
  routeWithin = 8_000
  /** how many chats one repair pass binds at a time: an agent herdr is slow about holds up no other agent */
  routeFanout = 3
  /** the provisioning command (helper/route.pl); a test fakes the write instead of running perl */
  routeProvision = (argv: string[], o: { stdin?: string; timeoutMs?: number }) => run(argv, o)
  private starting = new Map<string, Promise<AgentInfo | null>>()
  /** agents being stopped for a restart: what you send waits for the one it starts */
  private stopping = new Set<string>()
  /** the run each of those stops was begun for: only a launch that makes a newer run than the one a stop was begun for may
   *  bind a route while it lasts (see beginStop and bindRoute) */
  private stopRun = new Map<string, string | undefined>()
  private delivering = new Map<string, Promise<void>>()
  /** what went in lately with a screen's id: the chat gives the id back once it reads the message from the log */
  private delivered: OutItem[] = []
  /** Durable internal news receipts, unlike the screen's short-lived send history. */
  private newsReceipts: string[] = readJson('requested-news-receipts.json', [])
  /** everything that went in lately, with when: what a merge checks the agent has read, so kept across a restart */
  private typed: OutItem[] = readJson('typed.json', [])
  /** what a screen sent that waited and then couldn't go in: the screen says so and offers Retry */
  private failures: { key: string; cid: string; error: string; at: number }[] = []
  /** what a screen sent that is on its way now, by its id: sent again meanwhile, it goes in once */
  private inflight = new Map<string, Promise<Sent>>()
  /** since when an agent with screen sends waiting for it is gone, or herdr out of reach */
  private stranded = new Map<string, number>()
  /** how long that may last (an agent starting again) before what waits for it fails */
  strandAfter = 30_000
  /** since when herdr lists an agent that just started but won't take input yet (not yet its named agent): what waits
   *  for it is tried again on each refresh, and fails after unreadyFor */
  private unready = new Map<string, number>()
  unreadyFor = 60_000
  /** words meant for a chat whose wake found the run up without its command route bound: they wait for the route of that
   *  same run (see holdForRoute). Not a timeout: typing into an agent whose `shepherdr` calls cannot reach the server only
   *  splits one conversation in two, so a screen's words that keep waiting past holdFor are given back with Retry instead */
  private routeHold = new Map<string, { launchId?: string }>()
  /** where those holds are kept with the space (source.ts wires Places): a Shepherdr restart must not open the gate it shut */
  routeHoldStore?: { get(key: string): string | undefined; set(key: string, launchId: string | undefined): void }
  /** the waits a wake's readiness check makes, in all (waitSleepResumed); a test shortens them or steers the clock */
  resumeWaits = RESUME_WAITS
  resumeWait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  /** how long those waits may go on in all: no new one starts after it, so they add up to about half a minute */
  resumeWithin = 30_000
  /** the clock that budget is measured by (a test's fake time, as Engine.time is for starts) */
  resumeClock = () => Date.now()
  /** how long anything may wait to go in before it stops standing in the way of what is behind it, and a message the
   *  screen sent is given back rather than held forever (releaseStale): a long or stuck turn, a menu nobody answers,
   *  an agent herdr never counts as ready */
  holdFor = 10 * 60_000
  /** what is being typed into an agent right now, by item id: the sweep leaves it alone */
  private putting = new Set<string>()
  /** the chats whose pane is being read to see whether an agent that lost it is back */
  private lostReading = new Set<string>()
  reachable = true
  lastReach = Date.now()
  watchedPanes = new Set<string>()
  sessions = new ClaudeSessions()
  /** headless reviewers of another CLI (codex exec, claude -p) each chat's agent runs: subagents, not shells */
  reviewers = new Reviewers()
  /** what the screen of a Claude Code with no session file says still runs in the background */
  private screens = new Map<string, Background>()
  /** what its hooks, session file or screen say still runs in the background, since when, and after which turn */
  private seen = new Map<string, { what: Background; since: number; turn?: number }>()
  /** the background work last told, so a change is told once */
  private bg = new Map<string, Background | undefined>()
  /** servers alone (a dev server, a preview) keep it at work this long after its turn ended: one it started for you
   *  to look at never wakes it, and what it said then may want an answer */
  serversFor = 10 * 60_000
  /** shells and monitors that end (a test run, a review) keep it at work this long after its turn ended: each wakes it
   *  when it ends, but one may hang */
  shellsFor = 60 * 60_000
  /** each watched pane's size in cells, and when it was read */
  private sizes = new Map<string, { at: number; size: { cols: number; rows: number } | null }>()
  hooks = new HookLogs()
  /** the status last told, by chat key */
  private told = new Map<string, AgentStatus | 'gone'>()
  private hookWatch: FSWatcher | null = null
  private saidAt = new Map<string, { at: number; said?: Said }>()
  private soon: ReturnType<typeof setTimeout> | null = null
  /** whether a menu a slash command opened is up, which herdr doesn't see: typed text could pick an option */
  menuUp?: (key: string) => boolean
  /** Read startup menus herdr may classify as idle before any text can choose from them. */
  beforeInput?: (key: string) => Promise<void>
  /** whether its log shows its turn ended after this time: a turn cut short (Esc, a prompt turned down) runs no hook */
  endedSince?: (key: string, at: number) => boolean

  private deliveryPaused = new Set<string>()
  /** does the CLI's own log say the turn it was in is over: herdr calls an agent working while only its background work
   *  runs, and for as long as it runs where the CLI reports no state at all */
  turnOver?: (key: string) => boolean
  private relaunching = new Set<string>()
  /** a plain shell tab reserved in a sleeping coordinator's workspace, by chat key: herdr refuses to close the last pane
   *  of a workspace that holds a worktree group, so one is reserved first and the agent's pane closed alone. Waking reuses
   *  it while this server runs */
  private spares = new Map<string, string>()
  pauseDelivery(key: string, on: boolean) { if (on) this.deliveryPaused.add(key); else { this.deliveryPaused.delete(key); void this.deliver(key) } }
  acceptInput?: (item: OutItem) => boolean
  prepare?: (spec: Spec) => Promise<Spec>
  launchAllowed?: (spec: Spec) => void

  /** how it looks at panes and types into them: herdr (herdr.ts), unless a test says otherwise */
  panes: PaneIO = {
    info: (pane_id) => herdr.processInfo(pane_id),
    prompt: (target, text) => herdr.prompt(target, text),
    text: (pane_id, text) => herdr.paneText(pane_id, text),
    keys: (pane_id, keys) => herdr.paneKeys(pane_id, keys),
    run: (pane_id, text) => herdr.run(pane_id, text),
  }
  /** its pane no longer holds its agent, so nothing was typed: the source starts it again, once, and tells the chat */
  missing?: (key: string, state: PaneState | 'unknown', program?: string) => void

  constructor() {
    super()
    // records written before logs were kept once each, and before a launch was kept: resolved once here, then kept
    let filled = false
    for (const r of Object.values(this.records)) {
      r.logs = uniqueLogs(r.logs ?? [])
      if (!r.launch) {
        r.launch = launchOf(r)
        filled = true
      }
      // a record from before launch ids, or one adopted from herdr: its run gets one, so a wake's route gate can be scoped to it
      if (!r.launchId) {
        r.launchId = randomUUID()
        filled = true
      }
      this.byName.set(r.name, r.key)
    }
    if (filled) this.save()
    this.sub = new Subscription(
      (e) => this.onEvent(e),
      () => this.refresh(),
    )
  }

  start() {
    this.refresh()
    this.timer = setInterval(() => this.refresh(), 2000)
    // a hook event is read at once, not at the next look
    try {
      mkdirSync(mirrored(HOOKS_DIR), { recursive: true })
      this.hookWatch = watch(mirrored(HOOKS_DIR), () => {
        this.soon ??= setTimeout(() => {
          this.soon = null
          this.refresh()
        }, 150)
      })
    } catch {
      /* read at the next look */
    }
  }

  stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    if (this.soon) clearTimeout(this.soon)
    this.hookWatch?.close()
    this.sub.stop()
  }

  save() {
    writeJson('agents.json', this.records)
    writeJson('outbox.json', this.outbox)
  }

  record(key: string) {
    return this.records[key]
  }

  info(key: string) {
    const r = this.records[key]
    if (!r) return undefined
    const named = this.live.get(r.name)
    if (named) return named
    // herdr holds the pane but no name for it: the agent it started before naming it, or one whose name it lost. It is
    // the agent this chat means, in the record's own folder, so adopting it is what lets words reach it instead of
    // waiting forever for one that never arrives.
    const orphan = this.orphanFor(r)
    if (!orphan) return undefined
    this.giveName(r, orphan)
    return orphan
  }

  /** an unnamed agent of the right kind, in the record's own folder, that no other record already speaks to */
  private orphanFor(r: AgentRecord): AgentInfo | undefined {
    const folder = (r.cwd ?? '').replace(/\/+$/, '')
    if (!folder) return undefined
    const claimed = new Set([...this.live.values()].map((a) => a.pane_id))
    return this.agents.find(
      (a) =>
        !a.name &&
        a.agent === r.kind &&
        !claimed.has(a.pane_id) &&
        ((a.foreground_cwd ?? a.cwd ?? '').replace(/\/+$/, '') === folder),
    )
  }

  /** name it the way the record expects, once, so herdr knows it from the next refresh on */
  private giveName(r: AgentRecord, a: AgentInfo) {
    if (this.adopted.has(a.pane_id)) return
    this.adopted.add(a.pane_id)
    void herdr.rename(a.pane_id, r.name).catch(() => this.adopted.delete(a.pane_id))
  }

  /** Private routing was bound to this session's actual CLI process. */
  routed(key: string) {
    return this.reachable && !!this.info(key)?.agent && !this.record(key)?.finished && this.routes.has(key)
  }

  status(key: string): AgentStatus | 'gone' {
    return statusFrom(this.said(key), this.info(key)?.agent_status ?? 'gone')
  }

  private codexState = new Map<string, AgentRuntime>()
  private runtimeAt = 0
  private runtimeReading = false

  runtime(key: string): AgentRuntime | undefined {
    const state = this.codexState.get(key)
    return this.info(key) && state && Date.now() - state.at < 10_000 ? state : undefined
  }

  private async readRuntime() {
    if (this.runtimeReading || Date.now() - this.runtimeAt < 5000) return
    this.runtimeReading = true
    this.runtimeAt = Date.now()
    try {
      const sessions = new Map<string, { id: string; started: number }>()
      for (const [key, r] of Object.entries(this.records)) {
        if (r.kind !== 'codex' || r.isolation || !this.info(key)) continue
        const active = this.info(key)?.agent_session
        const id = active?.kind === 'id' ? active.value
          : (active?.kind === 'path' ? active.value : r.logs.at(-1))?.match(/([0-9a-f-]{36})\.jsonl$/)?.[1]
        if (id) sessions.set(key, { id, started: r.started })
      }
      const states = await readCodexRuntime([...new Set([...sessions.values()].map((s) => s.id))])
      this.codexState.clear()
      for (const [key, session] of sessions) {
        if (this.records[key]?.started !== session.started) continue
        const state = states.get(session.id)
        if (state) this.codexState.set(key, state)
        this.emit('logs', key)
      }
    } catch { this.codexState.clear() } finally { this.runtimeReading = false }
  }

  /** Runtime fields reported by this launch's main Claude process, never its subagents. */
  runtimeHook(key: string) {
    const r = this.records[key]
    if (!r?.hooks || r.kind !== 'claude' || !this.info(key)) return undefined
    const h = this.hooks.read(r.isolation ? privateRuntimePath(r.isolation.home, r.hooks) ?? '' : mirrored(r.hooks)).runtime
    return h && h.at >= r.started && (!h.session || h.session === r.sessionId) ? h : undefined
  }

  /** what the agent reports of itself, from its hooks; nothing when it reports nothing (see statusFrom). A turn its log
   *  shows ended after its last event was cut short with no hook: it is over. */
  said(key: string): Said | undefined {
    const r = this.records[key]
    if (!r?.hooks || !this.info(key)) return undefined
    // asked many times over for one screen: read at most every SAID_MS
    const now = Date.now()
    const c = this.saidAt.get(key)
    if (c && now - c.at < SAID_MS) return c.said
    let said = this.hooks.read(r.isolation ? privateRuntimePath(r.isolation.home, r.hooks) ?? '' : mirrored(r.hooks)).said
    if (said && said.state !== 'idle' && this.endedSince?.(key, said.at)) said = { state: 'idle', turnAt: said.turnAt, at: said.at, last: said.last, helper: said.helper, paused: said.paused }
    this.saidAt.set(key, { at: now, said })
    return said
  }

  /** a name herdr accepts: [a-z][a-z0-9_-]{0,31} */
  static nameFor(s: string) {
    const n = s
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[^a-z]+/, '')
      .slice(0, 32)
      .replace(/-+$/, '')
    return n || `shep-${randomUUID().slice(0, 6)}`
  }

  /* ---------- herdr state ---------- */

  async refresh() {
    if (this.stopped || this.refreshing || (BOX && Date.now() < this.retryAt)) return
    this.refreshing = true
    this.saidAt.clear()
    try {
      const list = await herdr.agents()
      if (this.stopped) return
      // on stderr: a worker's stdout belongs to whatever started it (tests read it as their answer)
      if (!this.reachable && BOX) console.warn('shepherdr: herdr link recovered')
      this.recovery.success()
      this.retryAt = 0
      this.reachable = true
      this.lastReach = Date.now()
      this.agents = list
      this.live = new Map(list.filter((a) => a.name).map((a) => [a.name!, a]))
      // a record marked finished whose agent herdr still has: it was stopped, and herdr brought it back when it restored
      // its panes, or the stop was never seen through. Left finished, everything meant for that chat waits for an agent
      // that is right there, and nothing says so.
      let revived = false
      for (const r of Object.values(this.records)) {
        if (r.finished && this.live.has(r.name) && !this.stopping.has(r.key)) {
          r.finished = false
          revived = true
        }
      }
      if (revived) this.save()
      // a record from before a run kept the pane it started in learns it once, from herdr's answer for its name in the
      // folder that record runs in: a route binds only a pane the run itself started in, so without it such a record could
      // never be routed again — and a name herdr has in some other folder is no evidence of where this run was started
      let pinned = false
      for (const r of Object.values(this.records)) {
        const a = this.live.get(r.name)
        if (r.startedPane !== undefined || !a || r.finished) continue
        const at = (a.foreground_cwd ?? a.cwd ?? '').replace(/\/+$/, '')
        if (!r.cwd || at !== r.cwd.replace(/\/+$/, '')) continue
        // a pane another chat already has is that chat's agent, whatever name it is registered under now
        if (Object.values(this.records).some((o) => o !== r && o.startedPane === a.pane_id)) continue
        r.startedPane = a.pane_id
        pinned = true
      }
      if (pinned) this.save()
      for (const key of this.byName.values()) {
        const now = this.status(key)
        const was = this.told.get(key) ?? 'gone'
        this.told.set(key, now)
        if (was !== now) this.changed(key, now)
      }
      for (const r of Object.values(this.records)) {
        if (!this.live.has(r.name) || r.finished) this.revokeRoute(r.key)
      }
      // Repair running sessions without interrupting them, including ones restored by herdr. A chat that is up with no
      // route yet is asked again soon: an agent whose own commands cannot reach Shepherdr (a coordinator's exchange and
      // secret calls) must not wait out the timer's longer cycle for it.
      const waiting = Object.values(this.records).some((r) => this.live.has(r.name) && !r.finished && !this.routes.has(r.key))
      if (Date.now() - this.routesAt > (waiting ? this.routesRetry : this.routesEvery) && !this.routing) {
        this.routesAt = Date.now()
        void this.repairRoutes()
      }
      void this.readRuntime()
      // Slow pane reads must not hold up transport health checks.
      if (!this.readingBackground) {
        this.readingBackground = true
        void this.readBackground().catch(() => undefined).finally(() => { this.readingBackground = false })
      }
      // learn log files herdr names (its agent integrations report them)
      for (const [name, key] of this.byName) this.learnSession(key, this.live.get(name))
      // and the session its hooks say it is in now, which herdr doesn't name: a /clear starts another
      for (const key of this.byName.values()) { this.followSession(key); if (this.records[key]?.isolation) this.discoverLog(key) }
      // what waits goes in as soon as its agent can take it
      for (const key of new Set(this.outbox.map((o) => o.key))) if (!this.heldBy(key)) this.deliver(key)
      this.checkStranded()
      this.sub.set([
        { type: 'pane.agent_status_changed' },
        { type: 'pane.closed' },
        { type: 'pane.created' },
        ...[...this.watchedPanes].map((pane_id) => ({ type: 'pane.output_changed', pane_id })),
      ])
    } catch {
      if (BOX) this.retryAt = Date.now() + this.recovery.fail()
      if (this.reachable) {
        if (BOX) console.warn('shepherdr: herdr link lost; retrying (3–30s backoff)')
        this.reachable = false
        this.emit('status', '*', 'gone')
      }
      this.checkStranded()
    } finally {
      this.refreshing = false
    }
  }

  /** what a run's route authority is issued under: every revocation (a stop, a finish, a newer launch) changes it */
  private routeEpochOf(key: string) {
    return this.routeEpoch.get(key) ?? 0
  }

  /** a chat's run is being stopped, for a restart, a relaunch or a sleep: the run it has now is the one the stop is for */
  private beginStop(key: string) {
    this.stopping.add(key)
    this.stopRun.set(key, this.records[key]?.launchId)
  }

  private endStop(key: string) {
    this.stopping.delete(key)
    this.stopRun.delete(key)
  }

  /** take this chat's route and credential away for good: only a bind that starts after this may grant them again */
  private revokeRoute(key: string) {
    this.routes.delete(key)
    this.secretAccess.revoke(key)
    this.routeEpoch.set(key, this.routeEpochOf(key) + 1)
  }

  /**
   * An attempt that verified nothing: no authority is granted and what the chat already holds is left alone (a pane herdr
   * is briefly slow or silent about is no evidence that the run it holds is gone). Says once which condition it stopped
   * on, never a route's contents, and the next pass asks again.
   */
  private routeDeferred(key: string, why: string) {
    if (this.routeSaid.get(key) !== why) {
      this.routeSaid.set(key, why)
      console.error(`shepherdr: routing ${key}: ${why}`)
    }
    return false
  }

  /**
   * Take back the proof one attempt minted, and only where nothing else holds it: a route this chat already has carries a
   * working proof (a concurrent attempt of the same run, or a newer run's), and an attempt still in flight for this chat
   * may be about to write this very proof (the run's proof is one per run, so a retry shares it). An attempt that is on
   * its own and registered nothing withdraws it, so a write that partly landed leaves a dead credential rather than a
   * working one, and the next pass asks again.
   */
  private withdrawProof(key: string, capability?: string) {
    if (!capability) return
    const held = this.routes.get(key)
    if (held && held.includes(capability)) return
    // the count includes this attempt: more than one means another attempt of this chat is writing right now
    if ((this.routeInFlight.get(key) ?? 1) > 1) return
    this.secretAccess.revokeProof(key, capability)
  }

  /** the promise's own answer, or a rejection once its budget is spent: whatever it would have said later changes nothing */
  private withinRoute<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const spent = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('route attempt timed out'), { code: 'timeout' })), ms)
    })
    return Promise.race([work, spent]).finally(() => clearTimeout(timer))
  }

  /**
   * Bind the actual CLI process, not HERDR_PANE_ID (old shells can inherit another pane's id).
   *
   * A bind is authorized for the run it was asked for, and only while that run is still the one this chat has: the same
   * launch, in the pane it was started in, and nothing revoked since it began (a stop, a finish, a newer launch — see
   * routeEpochOf). A stop that is still going (a restart, a relaunch, a sleep) may only be crossed by a launch that made a
   * newer run than the one the stop was begun for, so a restart's or a relaunch's own new run is authorized where the run
   * before it, and anything that starts a bind while it is being stopped, is not; the transition flags (`stopping`) hold
   * what words wait for, and this is the one thing they say about authority. Everything here is bounded (routeWithin), the
   * pane answer and the write each, so a pane herdr is slow or silent about, or a write that never ends, ends this attempt;
   * nothing is granted on a failed or superseded one, and the next pass asks again.
   */
  private async bindRoute(r: AgentRecord, pane: string): Promise<boolean> {
    const key = r.key
    if (r.isolation) {
      if (r.finished) return false
      this.routes.set(key, `isolated:${r.isolation.run}`)
      this.emit('routed', key)
      return true
    }
    this.routeInFlight.set(key, (this.routeInFlight.get(key) ?? 0) + 1)
    try {
      return await this.bindTo(r, pane)
    } finally {
      const left = (this.routeInFlight.get(key) ?? 1) - 1
      if (left > 0) this.routeInFlight.set(key, left)
      else this.routeInFlight.delete(key)
    }
  }

  /** one attempt: see bindRoute */
  private async bindTo(r: AgentRecord, pane: string): Promise<boolean> {
    const key = r.key
    // the run this bind is for: a bind that crosses a new launch must not hand the new run's chat a route to an older process
    const launch = r.launchId
    const epoch = this.routeEpochOf(key)
    const current = () => {
      const now = this.records[key]
      if (now ? now.finished : r.finished) return false
      if (now && now.launchId !== launch) return false
      // only the run a chat was started in, recorded when it started: a pane herdr names today is not that run
      if ((now?.startedPane ?? r.startedPane) !== pane) return false
      // stopped right now: only a launch that made a newer run than the one the stop was begun for may grant anything
      if (this.stopping.has(key) && this.stopRun.get(key) === launch) return false
      return this.routeEpochOf(key) === epoch
    }
    if (!current()) return this.routeDeferred(key, 'the run was replaced or stopped')
    // one budget for this attempt: herdr's answer for the pane first (at most half of it), then the write with what is
    // left and always enough for a helper to start (a long pane read must not leave the write a moment to run in)
    const endsAt = Date.now() + this.routeWithin
    const readFor = Math.max(250, Math.min(5_000, Math.round(this.routeWithin / 2)))
    let proc: { pid?: number } | undefined
    try {
      const p = await this.withinRoute(herdr.processInfo(pane), readFor)
      proc = p.foreground_processes?.find((x) => x.pid && isAgentProcess(r.kind, x.argv))
    } catch (e) {
      return this.routeDeferred(key, routeCondition(e))
    }
    if (!proc?.pid) return this.routeDeferred(key, 'its pane holds no agent process (asked again later)')
    if (!current()) return this.routeDeferred(key, 'the run was replaced or stopped')
    const env = agentEnv(key, ROOT)
    const chain = this.secretScope(key)
    // what the credential proves: this chat and this process, never a chat or a pane it was not verified in. It belongs to
    // the run, so asking again for the same run keeps the same proof and writes nothing (below).
    const attempt = ++this.routeSeq
    const capability = chain ? this.secretAccess.issue(key, `${proc.pid}:${r.started}`, chain) : undefined
    const route = { chat: key, cwd: r.cwd, capability, credentialFile: this.records[key]?.env?.SHEPHERDR_SECRET_FILE ?? r.env?.SHEPHERDR_SECRET_FILE ?? env.SHEPHERDR_SECRET_FILE, ...(BOX ? { helper: env.SHEPHERDR_COMMAND } : { url: env.SHEPHERDR_URL }) }
    // the run this route is for, by when it started: a credential file is not overwritten by a run older than the one it
    // already holds (helper/route.pl), so a write overtaken by a replacement leaves that replacement's proof in place
    const payload = { ...route, started: r.started, at: Date.now(), seq: attempt }
    const signature = JSON.stringify([proc.pid, route])
    if (this.routes.get(key) === signature) { this.routeSaid.delete(key); this.emit('routed', key); return true }
    const router = BOX ? join(helperDir(BOX.home), 'route.pl') : join(ROOT, 'helper', 'route.pl')
    let result: { code: number; out?: string }
    try {
      result = await this.withinRoute(this.routeProvision(['perl', router, '--bind', String(proc.pid)], { stdin: JSON.stringify(payload), timeoutMs: Math.max(2_500, endsAt - Date.now()) }), Math.max(2_500, endsAt - Date.now()))
    } catch (e) {
      // the write never ran to an answer: nothing is installed and the proof this attempt minted is taken back (a write that
      // partly landed then leaves a dead credential, never a working one), and the next pass asks again
      this.withdrawProof(key, capability)
      this.routeDeferred(key, (e as { code?: string }).code === 'timeout' ? 'the provisioning write did not finish in time (asked again later)' : 'the provisioning write could not be made (asked again later)')
      throw new Error(ROUTING_FAILURE)
    }
    // A stop, a finish or a newer launch may have raced the asynchronous provisioning write: never restore its authority
    // (only what this attempt issued is taken back; a newer run's route and proof are left untouched).
    if (!current()) {
      // superseded while it wrote: this attempt's proof says nothing now (and a newer run's is not touched)
      this.withdrawProof(key, capability)
      return this.routeDeferred(key, 'the run was replaced or stopped')
    }
    if (result.code) {
      this.withdrawProof(key, capability)
      this.routeDeferred(key, result.code === 124 ? 'the provisioning write timed out (asked again later)' : `the provisioning write was refused (${result.code})`)
      throw new Error(ROUTING_FAILURE)
    }
    // the helper kept another write as the newest (a newer run's, or a later attempt's): what is on disk is not this
    // proof, so nothing is installed and this attempt's own proof is taken back rather than passing off a dead route
    if (result.out?.includes('superseded')) {
      this.withdrawProof(key, capability)
      return this.routeDeferred(key, 'a newer route write holds its files (asked again later)')
    }
    // the process that was verified in its pane is still the one there after the write: a pid that exited while the helper
    // read it (and was reused since) is not this run, so nothing is installed for it
    try {
      const after = await this.withinRoute(herdr.processInfo(pane), Math.max(250, endsAt - Date.now()))
      const still = after.foreground_processes?.find((x) => x.pid && isAgentProcess(r.kind, x.argv))
      if (still?.pid !== proc.pid) {
        this.withdrawProof(key, capability)
        return this.routeDeferred(key, 'its pane holds a different process now (asked again later)')
      }
    } catch (e) {
      // herdr did not answer about the pane again: nothing was verified after the write, so this attempt installs nothing
      this.withdrawProof(key, capability)
      return this.routeDeferred(key, routeCondition(e))
    }
    this.routes.set(key, signature)
    this.routeSaid.delete(key)
    this.emit('routed', key)
    return true
  }

  /**
   * Repair the routes of the runs that are up, a few at a time, each attempt bounded by its own budget (bindRoute): one
   * agent herdr is slow or silent about holds up neither another agent nor the next pass, and a pass that fails grants
   * nothing and is asked again on a later one. Never starts, closes or renames anything.
   */
  async repairRoutes() {
    if (this.routing) return
    this.routing = true
    const up = Object.values(this.records).flatMap((r) => {
      const a = this.live.get(r.name)
      return a ? [{ r, pane: a.pane_id }] : []
    })
    const queue = up.values()
    try {
      const workers = Math.max(1, Math.min(this.routeFanout, up.length))
      await Promise.all(
        Array.from({ length: workers }, async () => {
          for (let next = queue.next(); !next.done; next = queue.next()) {
            const { r, pane } = next.value
            await this.bindRoute(r, pane).catch((e) => {
              // a provisioning write that failed is said already, in its own words, by the attempt that made it
              if ((e as Error).message !== ROUTING_FAILURE) console.error(`shepherdr: routing ${r.key}: ${(e as Error).message}`)
            })
          }
        }),
      )
    } finally { this.routing = false }
  }

  /**
   * Its turn ended, but work it started in the background still runs and will wake it: a subagent, a shell, a monitor
   * (Claude Code; see readers/background.ts). Nothing while it works, asks in a menu, or is gone.
   */
  background(key: string, now = Date.now()): Background | undefined {
    const what = this.stillRuns(key)
    if (what !== 'shells' && what !== 'servers') return what
    const s = this.seen.get(key)
    return s?.what === what && now - s.since >= (what === 'servers' ? this.serversFor : this.shellsFor) ? undefined : what
  }

  /** what its hooks said still ran as its turn ended, else its session file, else its screen; a shell that is a
   *  headless reviewer counts as a subagent. However long it has run (background() leaves shells out after a while) */
  stillRuns(key: string): Background | undefined {
    const what = this.ranOn(key)
    return what && what !== 'agents' && this.reviewers.runs(key) ? 'agents' : what
  }

  private ranOn(key: string): Background | undefined {
    const r = this.records[key]
    const st = this.status(key)
    if (r?.kind !== 'claude' || r.isolation || st === 'working' || st === 'blocked' || st === 'gone') return undefined
    const file = this.sessions.status(r.sessionId, r.cwd)
    // its hooks said what still ran as its turn ended; its session file is newer once that work is gone, or once a
    // subagent runs again (one that paused on shells of its own woke)
    const said = this.said(key)
    if (said) return file === 'idle' ? undefined : said.bg && file === 'busy' ? 'agents' : said.bg
    return file === undefined ? this.screens.get(key) : sessionBackground(file)
  }

  /** what still runs in the background, read again: from the screen where there is no session file. A change is told
   *  as a status change, since the agent may have woken, said a word and stopped again in between herdr's looks. */
  private async readBackground() {
    for (const key of this.byName.values()) {
      if (this.stopped) return
      const r = this.records[key]
      const st = this.status(key)
      const pane = this.info(key)?.pane_id
      if (r?.kind === 'claude' && !r.isolation && pane && (st === 'idle' || st === 'done') && !this.said(key) && this.sessions.status(r.sessionId, r.cwd) === undefined) {
        const seen = screenBackground(await herdr.visible(pane).catch(() => ''))
        if (seen) this.screens.set(key, seen)
        else this.screens.delete(key)
      } else this.screens.delete(key)
      // counted from when it was first seen after its turn ended: a turn that woke and ended again in between herdr's
      // looks, which its hooks tell, starts the count again
      const what = this.stillRuns(key)
      const turn = this.said(key)?.turnAt
      const was = this.seen.get(key)
      if (!what) this.seen.delete(key)
      else if (was?.what !== what || was.turn !== turn) this.seen.set(key, { what, since: Date.now(), turn })
      const now = this.background(key)
      if (now === this.bg.get(key)) continue
      this.bg.set(key, now)
      this.emit('status', key, st)
    }
  }

  /** what a screen sent waits only on a menu or a starting agent: one whose agent is gone (or herdr out of reach) for a
   *  while fails */
  checkStranded(now = Date.now()) {
    this.releaseStale(now)
    const keys = new Set(this.outbox.filter((o) => o.cid && !queuedNews(o.cid) && !o.awaitsAgent).map((o) => o.key))
    for (const key of this.stranded.keys()) if (!keys.has(key)) this.stranded.delete(key)
    for (const key of keys) {
      if (this.reachable && this.status(key) !== 'gone') {
        this.stranded.delete(key)
        continue
      }
      const since = this.stranded.get(key) ?? now
      this.stranded.set(key, since)
      if (now - since < this.strandAfter) continue
      this.stranded.delete(key)
      this.fail(key, this.reachable ? 'The agent stopped before it went in.' : "Lost herdr before it went in.")
    }
    // and what has stopped standing in the way (stuck) lets what is behind it go in now
    for (const key of new Set(this.outbox.map((o) => o.key))) if (!this.heldBy(key)) void this.deliver(key)
    if (this.outbox.some((o) => o.awaitsAgent && now - o.at >= this.holdFor)) void this.lostAgent(now).catch(() => undefined)
  }

  /** what a screen sent that waits for this agent fails: the screen says why and offers Retry. `all`: nothing can go
   *  into its pane (another program holds it), so nothing it holds waits any longer */
  private fail(key: string, error: string, all = false) {
    const mine = this.outbox.filter((o) => o.key === key && (o.awaitsAgent ? all : all || (o.cid && !queuedNews(o.cid))))
    if (!mine.length) return
    const now = Date.now()
    this.outbox = this.outbox.filter((o) => !mine.includes(o))
    this.save()
    this.failures = [...this.failures.filter((f) => now - f.at < 600_000), ...mine.filter((o) => o.cid).map((o) => ({ key, cid: o.cid!, error, at: now }))]
    this.emit('failed', key)
  }

  /** has this waited past holdFor and still can't go in now (a hold that lifts by itself, or a pane that lost its
   *  agent)? Such a one stops standing in the way of the items behind it: it keeps its place and goes in the moment it
   *  can, but nothing waits on it forever. Not one being typed right now. */
  private stuck(key: string, o: OutItem, now = Date.now()) {
    return now - o.at >= this.holdFor && !this.putting.has(o.id) && (!!this.holdOf(key, o) || !!o.awaitsAgent)
  }

  /** the first of this chat's waiting items that may go in now: the one in line, unless it has stopped standing in the
   *  way (see stuck) */
  private firstInLine(key: string, now = Date.now()) {
    const mine = this.outbox.filter((o) => o.key === key)
    const head = mine[0]
    if (!head || !this.stuck(key, head, now)) return head
    return mine.find((o) => !this.stuck(key, o, now))
  }

  /** What a screen sent that has waited this long (holdFor) and still can't go in is given back rather than held
   *  forever: it fails, so the chat says why under its words with Retry (its cid keeps its words for that), and it was
   *  never typed, so nothing can go in twice. What Shepherdr itself queued (a heartbeat, a news line, an answer typed
   *  on a card) has no screen to be given back to and is never dropped: it keeps its place and goes in when it can,
   *  without standing in the way (stuck, firstInLine). */
  private releaseStale(now = Date.now()) {
    this.giveBack(this.outbox.filter((o) => !!o.cid && !queuedNews(o.cid) && now - o.at >= this.holdFor && !this.putting.has(o.id) && !!this.holdOf(o.key, o)), now)
  }

  /** what waited past holdFor for a pane that lost its agent: if it holds one again, it goes in; if it doesn't, what a
   *  screen sent is given back (the pane has to be read, so this runs off the sweep) */
  private async lostAgent(now = Date.now()) {
    const lost = new Set(this.outbox.filter((o) => o.awaitsAgent && now - o.at >= this.holdFor).map((o) => o.key))
    for (const key of lost) {
      if (this.lostReading.has(key)) continue
      this.lostReading.add(key)
      try {
        const pane = await this.paneOf(key)
        // read again once the pane has been: what happened meanwhile (the agent back, one being typed) is what counts,
        // and each item is given back only once its own wait is up
        const mine = this.outbox.filter((o) => o.key === key && o.awaitsAgent)
        if (!mine.length) continue
        if (pane?.state === 'agent') {
          // it is back: they are for it now, not stuck any more
          for (const o of mine) o.awaitsAgent = undefined
          this.save()
          void this.deliver(key)
          continue
        }
        this.giveBack(mine.filter((o) => now - o.at >= this.holdFor && !!o.cid && !queuedNews(o.cid)), now)
      } finally {
        this.lostReading.delete(key)
      }
    }
  }

  /** given back to the screen that sent them, with the words why: the chat shows each under its own words, with Retry.
   *  Never one being typed right now, so nothing that did go in says it didn't */
  private giveBack(items: OutItem[], now = Date.now()) {
    items = items.filter((o) => !this.putting.has(o.id))
    if (!items.length) return
    for (const o of items) this.failures = [...this.failures.filter((f) => now - f.at < 600_000), { key: o.key, cid: o.cid!, error: 'Waited too long for the agent. Retry sends it now.', at: now }]
    this.outbox = this.outbox.filter((o) => !items.includes(o))
    this.save()
    for (const key of new Set(items.map((o) => o.key))) this.emit('failed', key)
  }

  private onEvent(e: HerdrEvent) {
    const type = String(e.data?.type ?? e.event)
    if (type.includes('output_changed')) {
      const pane = String(e.data.pane_id ?? '')
      for (const [name, key] of this.byName) if (this.live.get(name)?.pane_id === pane) this.emit('output', key)
      return
    }
    // status and pane changes: read the authoritative list again
    this.refresh()
  }

  private changed(key: string, status: AgentStatus | 'gone') {
    this.emit('status', key, status)
    if (status !== 'gone' && status !== 'blocked') this.deliver(key)
    if (status !== 'gone') this.emit('logs', key)
  }

  /** Add a session id this chat positively owns. An older record keeps only the session it was known to run; its other
   *  linked logs stay unverified and are not treated as owned. */
  private ownSession(r: AgentRecord, id?: string): boolean {
    if (!id) return false
    if (!r.ownedSessions) r.ownedSessions = r.sessionId ? [r.sessionId] : []
    if (r.ownedSessions.includes(id)) return false
    r.ownedSessions.push(id)
    return true
  }

  /** an isolated Pi transcript in this run's captures, only when its own header names the session */
  private findIsolatedPiLogById(r: AgentRecord, id: string): string | undefined {
    const root = r.isolation?.captures
    if (!root || !id) return undefined
    const dir = join(root, '.pi/agent/sessions')
    if (!privateRuntimePath(root, dir)) return undefined
    try {
      const files = Array.from(new Bun.Glob('**/*.jsonl').scanSync({ cwd: dir, absolute: true, onlyFiles: true, throwErrorOnBrokenSymlink: false }))
        .filter((f) => privateRuntimePath(root, f) && f.endsWith(`${id}.jsonl`))
      for (const f of files) if (piLogHeader(f)?.id === id) return f
    } catch {}
    return undefined
  }

  /** the other chat that positively owns this session id, if one does */
  sessionOwner(id: string, key: string): string | undefined {
    return Object.entries(this.records).find(([k, o]) => k !== key && (o.sessionId === id || o.ownedSessions?.includes(id)))?.[0]
  }

  private sameCwd(a: string, b: string) {
    return a.replace(/[/\\]+$/, '') === b.replace(/[/\\]+$/, '')
  }

  /** Attach a Pi log only when its own header names the session this chat owns (or herdr says is its active session). */
  private attachPiLog(r: AgentRecord, file: string, id: string, activate: boolean): boolean {
    if (!file || !id) return false
    const h = piLogHeader(file)
    if (!h || h.id !== id) return false
    if (!r.isolation && h.cwd && !this.sameCwd(h.cwd, r.cwd)) return false
    // another chat's claim does not override this chat's own history or herdr's active-session evidence for it
    if (this.sessionOwner(id, r.key) && !activate && r.sessionId !== id && !r.ownedSessions?.includes(id)) return false
    const added = addLog(r, file)
    const owned = this.ownSession(r, id)
    const current = activate && r.sessionId !== id
    if (current) r.sessionId = id
    if (!added && !owned && !current) return false
    this.save()
    this.emit('logs', r.key)
    return true
  }

  private learnSession(key: string, a?: AgentInfo) {
    const r = this.records[key]
    const s = a?.agent_session
    if (!r || !s) return
    if (r.kind === 'pi') {
      if (s.kind === 'path') {
        const f = r.isolation ? this.isolatedPath(r, s.value) : mirrored(s.value)
        const h = f ? piLogHeader(f) : undefined
        if (h?.id) this.attachPiLog(r, f, h.id, true)
        return
      }
      if (s.kind === 'id') {
        const f = r.isolation ? this.findIsolatedPiLogById(r, s.value) : findPiLogById(r.cwd, s.value)
        if (f) this.attachPiLog(r, f, s.value, true)
        return
      }
    }
    if (s.kind === 'path' && addLog(r, r.isolation ? this.isolatedPath(r, s.value) : mirrored(s.value))) {
      this.save()
      this.emit('logs', key)
    } else if (s.kind === 'id' && r.kind === 'claude') {
      const p = r.isolation ? this.isolatedPath(r, join(homedir(), '.claude/projects', r.cwd.replace(/[^a-zA-Z0-9-]/g, '-'), `${s.value}.jsonl`)) : claudeLogPath(r.cwd, s.value)
      if (addLog(r, p)) {
        r.sessionId = s.value
        this.save()
        this.emit('logs', key)
      }
    }
  }

  /** the session a Claude Code's hooks say it is in now (a /clear, /resume or new one), followed: its transcript
   *  joins the chat's logs, and resuming it resumes that one */
  followSession(key: string) {
    const r = this.records[key]
    if (r?.kind !== 'claude' || !r.hooks) return
    const s = this.hooks.read(r.isolation ? privateRuntimePath(r.isolation.home, r.hooks) ?? '' : mirrored(r.hooks)).session
    // another machine's copy of its events may still be an earlier run's, until the new run's first event comes
    if (!s || s.id === r.sessionId || s.at < r.started - 5000) return
    const log = r.isolation ? this.isolatedPath(r, s.log ?? join(homedir(), '.claude/projects', r.cwd.replace(/[^a-zA-Z0-9-]/g, '-'), `${s.id}.jsonl`)) : s.log ? mirrored(s.log) : claudeLogPath(r.cwd, s.id)
    r.sessionId = s.id
    addLog(r, log)
    this.save()
    this.emit('logs', key)
  }

  /** after a command that may start another session (/new, /clear, /resume), for an agent whose hooks don't say so: its
   *  CLI's newest log changed since then, once it is one the chat doesn't read yet */
  follow(key: string, since: number, delays = [1500, 5000, 15000, 60000, 180000]) {
    const r = this.records[key]
    if (!r || (r.kind === 'claude' && r.hooks)) return
    const look = () => {
      if (r.kind === 'pi') {
        const now = this.records[key]
        if (!now) return
        // herdr's Pi integration reports the active session path/id: that is direct evidence of the session the command
        // opened. If its file is not written yet (a fresh /new writes it at the next message), wait for a later look.
        const active = this.info(key)?.agent_session
        if (active?.kind === 'path') {
          const f = now.isolation ? this.isolatedPath(now, active.value) : mirrored(active.value)
          const h = f ? piLogHeader(f) : undefined
          if (h?.id) this.attachPiLog(now, f, h.id, true)
          return
        }
        if (active?.kind === 'id') {
          const f = now.isolation ? this.findIsolatedPiLogById(now, active.value) : findPiLogById(now.cwd, active.value)
          if (f) this.attachPiLog(now, f, active.value, true)
          return
        }
        // without herdr naming it, only positive evidence can switch: an owned history session (/resume), or a transcript
        // that contains words Shepherdr itself sent to this chat after the command (/new or /resume once the next message
        // lands). Never pick an unknown Pi log by directory freshness or a helper fork by shared parentage.
        if (now.isolation) return
        const owned = (id: string) => id === now.sessionId || !!now.ownedSessions?.includes(id)
        const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
        const sent = new Set(this.typedSince(key, since - 50).map((o) => norm(o.text)).filter(Boolean))
        const spokeTo = (f: string) => sent.size > 0 && piUserTexts(f).some((e) => e.at >= since - 100 && sent.has(norm(e.text)))
        const candidates = findPiLogsSince(now.cwd, since - 1000)
          .map((f) => ({ f, h: piLogHeader(f) }))
          .filter((x): x is { f: string; h: NonNullable<ReturnType<typeof piLogHeader>> } => !!x.h && (!x.h.cwd || this.sameCwd(x.h.cwd, now.cwd)) && !this.sessionOwner(x.h.id, key))
        const ownedPick = candidates.find((x) => owned(x.h.id))
        if (ownedPick) { this.attachPiLog(now, ownedPick.f, ownedPick.h.id, true); return }
        // a message this chat sent may also have gone to a same-cwd helper: only follow the transcript when exactly one
        // candidate matches, otherwise leave ownership ambiguous instead of guessing by freshness
        const matched = candidates.filter((x) => spokeTo(x.f))
        if (matched.length === 1) this.attachPiLog(now, matched[0]!.f, matched[0]!.h.id, true)
        return
      }
      if (r.isolation) { this.discoverLog(key); return }
      const f = findLog(r.kind, r.cwd, since - 1000)
      if (!f || !addLog(r, f)) return
      // Claude Code resumes by the id in its name; Codex by its last log
      if (r.kind !== 'codex') r.sessionId = f.match(/([0-9a-f-]{36})\.jsonl$/)?.[1] ?? r.sessionId
      this.save()
      this.emit('logs', key)
    }
    // a menu it opened (Codex's /new asks where) may be answered a while later
    for (const ms of delays) setTimeout(look, ms)
  }

  private isolatedPath(r: AgentRecord, file: string) {
    if (!r.isolation) return file
    if (!r.isolation.captures) return ''
    const mapped = capturedTranscript(r.isolation.captures, r.kind, relative(homedir(), file))
    return privateRuntimePath(r.isolation.captures, mapped) ?? ''
  }

  /** find a log file this CLI started since the agent (re)started, when herdr didn't name one */
  discoverLog(key: string) {
    const r = this.records[key]
    if (!r) return
    const since = r.started - 5000
    if (r.isolation) {
      if (r.kind === 'pi') {
        const f = r.sessionId ? this.findIsolatedPiLogById(r, r.sessionId) : undefined
        if (f) this.attachPiLog(r, f, r.sessionId!, false)
        return
      }
      const dir = join(r.isolation.captures ?? r.isolation.home, r.kind === 'claude' ? '.claude/projects' : r.kind === 'codex' ? '.codex/sessions' : '.pi/agent/sessions')
      if (!r.isolation.captures || !privateRuntimePath(r.isolation.captures, dir)) return
      const files = Array.from(new Bun.Glob('**/*.jsonl').scanSync({ cwd: dir, absolute: true, onlyFiles: true, throwErrorOnBrokenSymlink: false })).filter((f) => privateRuntimePath(r.isolation!.captures!, f) && statSync(f).mtimeMs >= since).sort((a,b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
      const f = files.find((f) => !f.includes('/subagents/') && (r.kind === 'codex' ? mainCodexLog(f, r.cwd, true) : !r.sessionId || f.endsWith(`${r.sessionId}.jsonl`)))
      if (f && addLog(r, f)) { this.save(); this.emit('logs', key) }
      return
    }
    if (r.kind === 'pi') {
      // only the exact session this chat owns: another Pi in the same folder (a helper) is never the coordinator by freshness
      const id = r.sessionId
      const f = id ? findPiLogById(r.cwd, id) : undefined
      if (f) this.attachPiLog(r, f, id!, false)
      return
    }
    const f = r.kind === 'claude' ? (r.sessionId ? claudeLogPath(r.cwd, r.sessionId) : findClaudeLog(r.cwd, since)) : r.kind === 'codex' ? findCodexLog(r.cwd, since) : undefined
    if (f && addLog(r, f)) {
      this.save()
      this.emit('logs', key)
    }
  }

  /** an agent already running in herdr that Shepherdr should treat as this chat */
  adopt(key: string, a: AgentInfo, kind: string, workspace: string) {
    if (this.records[key]?.name === a.name) return
    // a run of its own, with the pane it is in: a wake's route gate is scoped to it, and a look never takes another pane's
    // agent of the same name for it
    this.records[key] = { key, name: a.name!, kind, cwd: a.cwd ?? '', workspace, logs: [], started: Date.now(), launch: launchOf({ kind }), launchId: randomUUID(), startedPane: a.pane_id }
    this.byName.set(a.name!, key)
    this.learnSession(key, a)
    this.save()
  }

  /* ---------- starting ---------- */

  /**
   * Start this chat's agent again on what spec says: `before` first (its turn stopped; what it returns is the first
   * message then, read once the turn is over), then its run ends and it starts, resuming its session on the same CLI.
   * Meanwhile anything that would start it waits for this instead, and what you send waits and goes in after the first
   * message. `before` throwing leaves it as it was.
   */
  restart(spec: Spec, before?: () => Promise<string | void>): Promise<AgentInfo | null> {
    const problem = chatProblem(spec.kind)
    if (problem) return Promise.reject(new Error(problem))
    const p0 = this.starting.get(spec.key)
    const p = (async () => {
      await p0?.catch(() => undefined)
      this.beginStop(spec.key)
      try {
        const first = await before?.()
        return await this.launch({ ...spec, ...(first ? { first } : {}) }, true)
      } finally {
        this.endStop(spec.key)
        this.deliver(spec.key)
      }
    })().finally(() => this.starting.delete(spec.key))
    this.starting.set(spec.key, p)
    return p
  }

  /** start (or resume) this chat's agent; resolves once herdr says it is ready for input */
  ensure(spec: Spec): Promise<AgentInfo | null> {
    const problem = chatProblem(spec.kind)
    if (problem) return Promise.reject(new Error(problem))
    if (this.stopping.has(spec.key) && !this.relaunching.has(spec.key)) return this.starting.get(spec.key) ?? Promise.reject(new Error('Coordinator transition in progress.'))
    this.launchAllowed?.(spec)
    const running = this.live.get(spec.name)
    if (running) {
      // gated before the bind below: a refresh meanwhile must not type words into a running agent whose route is not bound
      if (spec.gateRoute) this.holdForRoute(spec.key)
      return this.bindRoute({ ...this.records[spec.key], ...spec } as AgentRecord, running.pane_id).then(() => {
        if (spec.gateRoute && this.routed(spec.key)) this.releaseRouteHold(spec.key)
        return running
      })
    }
    const p0 = this.starting.get(spec.key)
    if (p0) return p0
    const p = this.launch(spec).finally(() => this.starting.delete(spec.key))
    this.starting.set(spec.key, p)
    return p
  }

  private async launch(input: Spec, restarting = false) {
    this.launchAllowed?.(input)
    let replacement: string | undefined
    if (restarting) {
      const previous = this.info(input.key)
      // Closing the last pane also closes its workspace, or herdr refuses when it is a parent worktree group.
      // Reserve the next pane first, in that same workspace: the group and every other pane stay put. Keep this
      // shell on any failure; closing it in cleanup could itself close the group after the old pane went away.
      if (previous) replacement = (await herdr.createTab(previous.workspace_id, input.tab ?? input.name, input.cwd, input.env ?? {})).root_pane.pane_id
      await this.finish(input.key, true)
    }
    // Isolation preparation replaces the old sandbox: do not tear it down until the old pane is closed. Its clean
    // shell setup below installs the prepared wrapper PATH even when the reserved tab predates that preparation.
    const prepared = await (this.prepare?.(input) ?? input)
    // preparation crosses awaits: whatever owned this launch may have stopped meanwhile
    this.launchAllowed?.(prepared)
    // gateRoute is for this launch only, never part of the record kept for the run
    const { first, pane: place, was, fresh, gateRoute, ...spec } = prepared
    // a new run, and its authority starts empty: the one before it (and any bind of it still in flight) grants nothing
    this.revokeRoute(spec.key)
    const old = this.records[spec.key]
    const resume = !fresh && old && old.kind === spec.kind && (old.sessionId || old.logs.length)
    const r: AgentRecord = old ?? { ...spec, logs: [], started: Date.now() }
    const changedPrompt = old?.system !== spec.system
    const from = old?.cwd
    r.isolation = spec.isolation
    if (fresh) { r.model = ''; r.effort = '' }
    Object.assign(r, { name: spec.name, kind: spec.kind, cwd: spec.cwd, workspace: spec.workspace, tab: spec.tab ?? r.tab, env: spec.env ?? r.env, access: spec.access ?? r.access, model: spec.model ?? r.model, effort: spec.effort ?? r.effort, system: spec.system ?? r.system, set: spec.set ?? r.set, finished: false })
    this.codexState.delete(spec.key)
    r.launchId = randomUUID()
    if (fresh) this.outbox = this.outbox.filter((item) => item.key !== spec.key || item.cid || !item.text.startsWith('<shepherdr>'))
    r.started = Date.now()
    // what this launch really passes (args), kept as it was: the screen says what it started on, not what the catalog
    // would pass today
    r.launch = launchOf(r)
    if (!resume) r.sessionId = r.kind === 'codex' ? undefined : randomUUID()
    if (r.kind === 'pi' && r.sessionId) this.ownSession(r, r.sessionId)
    // a run of its own: what its hooks record starts over
    if (r.hooks) this.hooks.forget(mirrored(r.hooks))
    r.hooks = undefined
    this.records[spec.key] = r
    this.byName.set(r.name, r.key)
    this.save()
    // the gate is armed before anything can list that CLI: a refresh during this launch must not type words into a run whose
    // route is not bound yet (the bind below lifts it as soon as it succeeds)
    if (gateRoute) this.holdForRoute(spec.key)
    task.mkdirSync(r.cwd, { recursive: true })
    // it starts in another folder now: its session goes with it, where --resume looks for it
    if (resume && !r.isolation && r.kind === 'claude' && r.sessionId && from !== r.cwd) {
      const id = r.sessionId
      const log = carryClaudeSession(id, r.cwd)
      if (log) r.logs = [...r.logs.filter((f) => !f.endsWith(`/${id}.jsonl`)), log]
    }
    const pane = replacement ?? (await this.spareFor(spec.key)) ?? (place && !r.isolation ? await place() : await this.paneFor(r, was))
    // recorded before the start: a lost answer, or a restart in the middle of a wake, still knows which pane this run is in
    r.startedPane = pane
    const args = this.args(r, !!resume)
    this.save()
    if (r.isolation) {
      try { await isolatedShell(pane, r.isolation.path) }
      catch (e) { r.finished = true; this.save(); if (!replacement) await herdr.closePane(pane).catch(() => undefined); throw e }
    }
    // a new pane needs a moment before its shell is at the prompt, and herdr only queues the launch over its socket:
    // startAgent waits for the prompt and for herdr to settle it (an isolation launch waits for its own shell below)
    try {
      await startAgent({ name: r.name, kind: r.kind, pane, args })
    } catch (e) {
      console.error(`shepherdr: could not start ${r.name}: ${(e as Error).message}`)
      // A start whose answer was lost may have been taken all the same (herdr queues a launch, and its pane can still show
      // the shell for a moment), so nothing here is closed or called finished on it: what that pane holds is the wake's own
      // look at the run, and a launch that really never happened leaves a free pane for the next start. Only a start herdr
      // itself refuses with no agent in the pane leaves words waiting, and they wait for the next run as they always did.
      this.save()
      throw e
    }
    await this.refresh()
    if (r.isolation) {
      // agent.start only enqueues a terminal command. Never report a successful mode
      // change until the selected adapter is really accepting chat input.
      try {
        await isolatedReady(r.kind, async () => { await this.refresh(); return this.live.get(r.name) })
      } catch (e) {
        r.finished = true
        this.save()
        if (!replacement) await herdr.closePane(pane).catch(() => undefined)
        throw e
      }
    }
    await this.bindRoute(r, pane)
    if (gateRoute && this.routed(r.key)) this.releaseRouteHold(r.key)
    // CLIs without an option for extra instructions get them first, hidden from the chat; what waited for a pane that
    // no longer held the agent goes in right after them, before what the launch itself tells it. All of it waits until
    // the CLI is ready, ahead of what you sent meanwhile (a restart)
    const instructions = r.kind !== 'claude' && r.kind !== 'pi' && (!resume || changedPrompt) && r.system ? hidden(r.system) : undefined
    const held = this.outbox.filter((o) => o.key === r.key && o.awaitsAgent)
    const opening = launchOpening(instructions, held, first)
    if (opening.length) {
      this.outbox = this.outbox.filter((o) => !held.includes(o))
      const at = this.outbox.findIndex((o) => o.key === r.key)
      this.outbox.splice(at < 0 ? this.outbox.length : at, 0, ...launchItems(opening, r.launchId!, r.key, first))
      this.save()
    }
    setTimeout(() => this.deliver(r.key), 1000)
    setTimeout(() => this.discoverLog(r.key), 3000)
    setTimeout(() => this.discoverLog(r.key), 15000)
    return this.live.get(r.name) ?? null
  }

  args(r: AgentRecord, resume: boolean): string[] {
    const a: string[] = []
    // a model is kept by its id, or by its name when picked in the chat's menu (Opus 5.5); an effort its model lacks
    // goes in as the nearest it has
    const model = modelArg(r.kind, r.model)
    const effort = effortFor(r.kind, r.effort, r.model)
    if (r.kind === 'claude') {
      if (resume && r.sessionId) a.push('--resume', r.sessionId)
      else if (r.sessionId) a.push('--session-id', r.sessionId)
      // its hooks tell Shepherdr what it does (readers/hooks.ts), from a settings file of its own: yours stay untouched
      if (!r.isolation) {
        const h = hookSettings(HOOKS_DIR, r.name)
        r.hooks = h.events
        a.push('--settings', h.settings)
      }
      if (r.isolation) a.push('--dangerously-skip-permissions')
      if (r.system) a.push('--append-system-prompt-file', this.promptFile(r))
      if (model) a.push('--model', model)
      if (effort) a.push('--effort', effort)
    } else if (r.kind === 'pi') {
      if (r.sessionId) a.push('--session-id', r.sessionId)
      if (r.system) a.push('--append-system-prompt', this.promptFile(r))
      if (model) a.push('--model', model)
      if (effort) a.push('--thinking', effort)
    } else if (r.kind === 'codex') {
      // Codex tools have their own environment policy. Set the owner explicitly even on resume;
      // do not depend on the pane's login shell or its stale inherited environment.
      const env = r.isolation ? { SHEPHERDR_CHAT: r.key, SHEPHERDR_COMMAND: '/run/shepherdr/bin/shepherdr', SHEPHERDR_URL: 'http://127.0.0.1:18765', PATH: '/run/shepherdr/bin:/usr/local/bin:/usr/bin:/bin' } : { ...r.env, ...agentEnv(r.key, ROOT) }
      a.push('-c', `shell_environment_policy.set={${Object.entries(env).map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(',')}}`)
      // its own last log: a task it took over keeps the logs of the agent before it too
      const id = resume ? r.logs.findLast((f) => (logKind(f) ?? 'codex') === 'codex')?.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/)?.[1] : undefined
      if (id) a.unshift('resume', id)
      if (r.access !== 'ask') a.push('--dangerously-bypass-approvals-and-sandbox')
      if (model) a.push('-m', model)
      if (effort) a.push('-c', `model_reasoning_effort="${effort}"`)
    }
    return a
  }

  /** instructions go in a file: long text with quotes and newlines can't travel as a shell argument */
  private promptFile(r: AgentRecord) {
    const f = r.isolation ? join(r.isolation.control, `${r.name}.prompt.md`) : promptPath(r.name)
    task.mkdirSync(dirname(f), { recursive: true })
    task.writeFileSync(f, r.system ?? '')
    return f
  }

  /** The files each CLI's pane proves it was started on, by flag: its hooks' settings and its instructions. One started
   *  with others (herdr restored an older command after it restarted) runs without them. Only a CLI that keeps its own
   *  command line readable is listed: checking one that writes it away says 'outdated settings' of every correct run, and
   *  restarting it never makes that true. */
  filesOf(r: AgentRecord): Record<string, string> {
    if (r.isolation) return {} // host paths differ from the namespace; the wrapper is verified before every launch
    if (r.kind === 'claude') return { '--settings': join(HOOKS_DIR, `${r.name}.settings.json`), ...(r.system ? { '--append-system-prompt-file': promptPath(r.name) } : {}) }
    // pi is deliberately not listed: it writes over its own argv as it starts, so a running one's /proc/<pid>/cmdline,
    // which herdr reports as the pane's argv, is `pi` alone whatever files it was given. Nothing in that proves a pi out
    // of date, so nothing is claimed of one; codex takes its environment as arguments and keeps its command line.
    return {}
  }

  /** what is wrong with this agent's run: gone from herdr, its CLI exited in its pane, or it runs on outdated files;
   *  nothing while it is fine, null when herdr can't say. One on outdated files is left alone while herdr sees it at
   *  work or asking (a turn is never cut for this); its hooks don't count, as what they last said may be from before */
  async wrong(key: string): Promise<Wrong | undefined | null> {
    const r = this.records[key]
    const a = this.info(key)
    if (!r) return undefined
    if (!a) return 'gone'
    const p = await herdr.processInfo(a.pane_id).catch(() => null)
    // herdr didn't say: neither well nor wrong
    if (!p) return null
    const w = paneWrong(r.kind, p, this.filesOf(r))
    return w === 'stale' && (a.agent_status === 'working' || a.agent_status === 'blocked') ? undefined : w
  }

  /** whether its hooks last said it was at work, even while it is gone: a turn its log shows over is over */
  wasWorking(key: string) {
    const r = this.records[key]
    const said = r?.hooks ? this.hooks.read(r.isolation ? privateRuntimePath(r.isolation.home, r.hooks) ?? '' : mirrored(r.hooks)).said : undefined
    return said?.state === 'working' && !this.endedSince?.(key, said.at)
  }

  /** being started or stopped right now */
  busy(key: string) {
    return this.starting.has(key) || this.stopping.has(key)
  }

  /** started again by `start` (that resumes its session), its pane closed first where it still holds it (its CLI
   *  exited, or runs on outdated files). Meanwhile what you send waits for the one it starts, as in a restart */
  async relaunch(key: string, close: boolean, start: () => Promise<unknown>) {
    // revoked before the stop begins: a bind of the run being replaced cannot grant authority afterwards
    this.revokeRoute(key)
    this.beginStop(key)
    this.relaunching.add(key)
    try {
      const a = close ? this.info(key) : undefined
      if (a) {
        await herdr.closePane(a.pane_id).catch(() => undefined)
        await this.refresh()
      }
      await start()
    } finally {
      this.endStop(key)
      this.relaunching.delete(key)
      this.deliver(key)
    }
  }

  /** the workspace labelled so, or the one still labelled `was` (never a repo's), renamed to it */
  async space(label: string, was?: string) {
    const list = await herdr.workspaces()
    const ws = list.find((w) => w.label === label)
    const old = !ws && was ? list.find((w) => w.label === was && !w.worktree) : undefined
    if (old) await herdr.renameWorkspace(old.workspace_id, label)
    return ws ?? old
  }

  private async paneFor(r: AgentRecord, was?: string): Promise<string> {
    const env = r.env ?? {}
    const ws = await this.space(r.workspace, was)
    if (!ws) return (await herdr.createWorkspace(r.workspace, r.cwd, env)).root_pane.pane_id
    return (await herdr.createTab(ws.workspace_id, r.tab ?? r.name, r.cwd, env)).root_pane.pane_id
  }

  /* ---------- sending ---------- */

  /** why what you send would wait now, or nothing: it goes in at once. Typed text could pick an option on a menu or
   *  permission prompt, so it waits for the prompt to go; a starting agent isn't taking input yet; a CLI command waits for
   *  the turn to end. Anything else goes in even mid-turn: the CLI takes it at its next step. */
  holdOf(key: string, item?: Pick<OutItem, 'idle'>): Hold | undefined {
    return this.heldBy(key, item) ?? (this.unready.has(key) ? 'start' : undefined)
  }

  /** the same, without an agent herdr refused as not ready yet: that one is simply tried again */
  private heldBy(key: string, item?: Pick<OutItem, 'idle'>): Hold | undefined {
    const st = this.status(key)
    // stopping for a restart: what you send goes to the agent it starts on
    if (st === 'gone' || this.records[key]?.finished || this.deliveryPaused.has(key) || this.stopping.has(key) || this.info(key)?.interactive_ready === false) return 'start'
    // a wake found this run up with its command route still unbound: what it runs cannot reach Shepherdr yet, so words wait
    // for that route. The hold belongs to the run the wake started: once its route is bound, or that run ended or was
    // replaced, it lifts (and words that keep waiting past holdFor are given back with Retry, never typed unrouted). It is
    // kept with the space as well, so a restart does not open the gate early
    const hold = this.routeHeld(key)
    if (hold) {
      const r = this.records[key]
      if (this.routed(key) || !r || r.finished || r.launchId !== hold.launchId) this.releaseRouteHold(key)
      else return 'route'
    }
    if (st === 'blocked' || this.menuUp?.(key)) return 'menu'
    if (item?.idle && st === 'working') return 'turn'
    return undefined
  }

  /** what you send: in at once, unless the agent is on a menu or still starting (see holdOf). Returns whether it waits.
   *  What a screen sent (with its id) waits only that long: when the agent can't take it or won't start, the screen hears
   *  so and offers Retry. */
  send(key: string, text: string, o: SendOpts = {}): Promise<Sent> {
    const cid = o.cid
    if (!cid) return this.sendNow(key, text, o)
    // the screen sends again what it heard no answer for, maybe while the first is still on its way: once is enough
    const on = this.inflight.get(cid)
    if (on) return on
    const p = this.sendNow(key, text, o).finally(() => this.inflight.delete(cid))
    this.inflight.set(cid, p)
    return p
  }

  private async sendNow(key: string, text: string, { reaction, ensure, cid, idle, command, generation }: SendOpts): Promise<Sent> {
    if (cid?.startsWith('requested-news:') && this.newsReceipts.includes(cid)) return { waiting: false, item: { id: cid, cid, key, text, at: Date.now() } }
    const again = cid && this.outbox.find((o) => o.cid === cid)
    if (again) return { waiting: true, waitsFor: this.whyWaits(key), item: again }
    const done = cid && (this.delivered.find((o) => o.cid === cid) ?? this.typed.find((o) => o.cid === cid))
    if (done) return { waiting: false, item: done }
    // sent again after it failed: it is on its way once more
    if (cid) this.failures = this.failures.filter((f) => f.cid !== cid)
    const item: OutItem = { generation, id: randomUUID(), key, text, reaction, at: Date.now(), ...(cid ? { cid } : {}), ...(idle ? { idle } : {}), ...(command ? { command } : {}) }
    if (item.launchId && item.launchId !== this.records[key]?.launchId || this.acceptInput && !this.acceptInput(item)) return { waiting: false, item }
    if (this.status(key) === 'gone' && ensure && cid && !forwardedNews(cid) && !this.deliveryPaused.has(key)) {
      try {
        await ensure()
      } catch (e) {
        throw new Error(`The agent didn't start: ${(e as Error).message}`)
      }
      if (this.status(key) === 'gone') throw new Error(this.reachable ? "The agent isn't running." : "Can't reach herdr.")
    }
    await this.beforeInput?.(key)
    if (item.launchId && item.launchId !== this.records[key]?.launchId || this.acceptInput && !this.acceptInput(item)) return { waiting: false, item }
    // what waits goes first, so nothing overtakes it
    let hold: Hold | undefined
    if (!this.holdOf(key, item) && !this.outbox.some((o) => o.key === key)) {
      try {
        await this.put(key, item)
        this.unready.delete(key)
        this.went(item)
        this.emit('sent', item)
        return { waiting: false, item }
      } catch (e) {
        if (e instanceof NotWanted) return { waiting: false, item }
        // a menu came up just now, or the agent just started and herdr doesn't take input for it yet: it waits
        hold = holdFrom(e)
        // another program in the pane is the human's own: what was meant for the agent is refused, never queued for it
        if (e instanceof PaneMissing && (e.state === 'other' || e.state === 'unknown')) throw e
        // a pane that lost its agent holds what you sent: no 'not ready yet' deadline, but it stops standing in the way
        // after holdFor (see stuck)
        if (e instanceof PaneMissing) item.awaitsAgent = true
        else if (hold === 'start' && !this.unready.has(key)) this.unready.set(key, Date.now())
        if (cid && !forwardedNews(cid) && !hold) throw new Error(`The agent didn't take it: ${(e as Error).message}`)
        /* falls through: it waits */
      }
    }
    this.outbox.push(item)
    this.save()
    const st = this.status(key)
    if (st === 'gone' && ensure) ensure().then(() => this.deliver(key)).catch(() => undefined)
    else this.deliver(key)
    return { waiting: true, waitsFor: hold ?? this.whyWaits(key), item }
  }

  /** how long herdr may keep refusing a message because it hasn't counted the agent ready yet (launch pending) before
   *  the words go in as typed input: longer than a CLI takes to start, so a starting CLI is never typed onto its
   *  welcome screen. Past that herdr has refused for a full minute while its own status says the agent is idle */
  paneFallbackFor = 60_000
  /** when herdr first refused each waiting item as not ready: in memory only, so a restart tries again from the start */
  private refused = new WeakMap<OutItem, number>()

  /**
   * The pane to type these words into, when herdr is only refusing them because it hasn't counted the agent ready yet and
   * the pane it names holds that agent: the same look decides the pane and its agent, and the agent must still be in
   * that pane afterwards. Nothing into another program, and nothing into an agent whose own log shows a turn open.
   */
  private async readyPane(key: string, item: OutItem, e: unknown): Promise<string | undefined> {
    // a pane that no longer holds the agent is a different case: it waits for the agent that starts next
    if (e instanceof PaneMissing || holdFrom(e) !== 'start') return undefined
    const since = this.refused.get(item) ?? Date.now()
    this.refused.set(item, since)
    if (Date.now() - since < this.paneFallbackFor) return undefined
    // herdr calls an agent working while only its background work runs, and for as long as it runs where the CLI reports
    // no state at all: its log settles which it is, and one whose turn is still open is left to it
    const takesTyping = (s?: AgentStatus) => ['idle', 'done'].includes(s ?? '') || (s === 'working' && this.turnOver?.(key) === true)
    const a = this.info(key)
    if (!a || !takesTyping(a.agent_status)) return undefined
    const info = await this.panes.info(a.pane_id).catch(() => null)
    // looked at across an await: it must still be that agent in that pane, and this one must hold it
    const now = this.info(key)
    if (!info || now?.pane_id !== a.pane_id || !takesTyping(now.agent_status)) return undefined
    return paneState(this.records[key]?.kind ?? now.agent ?? '', info) === 'agent' ? a.pane_id : undefined
  }

  /**
   * herdr read "launch pending" as "starting" and refused the words with agent_not_ready although the pane holds the
   * agent and it takes typed input: rather than hold a brief (or a go) for as long as that lasts, they go in as the
   * terminal takes them. herdr acknowledges admission, not execution: an answer lost after it may have taken the words
   * is never typed again (saying them twice is worse), while a request that never reached a pane leaves them waiting.
   */
  private async typeIntoPane(key: string, pane: string, item: OutItem) {
    console.error(`shepherdr: herdr won't prompt ${this.records[key].name} yet: typing into its pane`)
    try {
      await this.panes.run(pane, item.text)
    } catch (e) {
      if (neverTyped(e)) throw e
      console.error(`shepherdr: ${this.records[key].name}'s pane didn't answer: ${(e as Error).message}`)
    }
  }

  /** one thing into the CLI. A slash command is checked: a CLI may take its Enter for a pick in the list of commands
   *  it shows as you type, so while it still sits in the input, Enter goes again; one that never runs is wiped from
   *  the input and fails, so the chat says so instead of waiting on it. Nothing goes into a pane that isn't the agent. */
  private async put(key: string, item: OutItem) {
    await this.requireAgent(key)
    // a news line may not be said any more by the time the pane answered (news forwarding turned off meanwhile), and a
    // guest message may no longer be allowed: the earlier check looked at an older setting or link, nothing is typed yet
    if (this.acceptInput && !this.acceptInput(item)) throw new NotWanted()
    try {
      await this.panes.prompt(this.records[key].name, item.text)
    } catch (e) {
      const pane = await this.readyPane(key, item, e)
      if (!pane) throw e
      // a news line or guest message may not be allowed by the time that pane was looked at too: nothing typed yet
      if (this.acceptInput && !this.acceptInput(item)) throw new NotWanted()
      await this.typeIntoPane(key, pane, item)
    }
    const pane = item.command && this.info(key)?.pane_id
    if (!pane) return
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
    const read = async () => leftAtPrompt(await herdr.read(pane, 'text', 30).catch(() => ''), item.text)
    // twice, a moment apart: a screen not yet redrawn must not get an Enter that picks from the menu it opened
    const left = async () => (await read()) && (await sleep(this.commandMs / 2), await read())
    // the pane is looked at again before every key: it may have lost the CLI while the command sat in its input
    const stillAgent = async () => (await this.paneOf(key))?.state === 'agent'
    for (let i = 0; i < 3; i++) {
      await sleep(this.commandMs)
      if (!(await left())) return
      if (i < 2) {
        if (!(await stillAgent())) return
        await this.panes.keys(pane, ['enter'])
      }
    }
    if (await stillAgent()) await this.panes.keys(pane, Array(item.text.length + 2).fill('backspace')).catch(() => undefined)
    throw new Error(`${item.text.trim().split(/\s/)[0]} didn't run in the terminal.`)
  }

  /** how long a CLI has to run a slash command before its input is looked at */
  commandMs = 800

  /** why what waits for this agent waits: the first in line holds the rest */
  private whyWaits(key: string) {
    const first = this.outbox.find((o) => o.key === key)
    return first ? this.holdOf(key, first) : undefined
  }

  /**
   * Hand over what waited, oldest first, while the agent can take it. A call made while one is already typing waits for
   * that one rather than answering as though the words were through: nobody in Shepherdr awaits it, so this only makes
   * an awaited delivery mean what it says.
   */
  deliver(key: string): Promise<void> {
    const on = this.delivering.get(key)
    if (on) return on
    const p = this.drain(key).finally(() => {
      if (this.delivering.get(key) === p) this.delivering.delete(key)
    })
    this.delivering.set(key, p)
    return p
  }

  private async drain(key: string) {
    let next: OutItem | undefined
    try {
      for (;;) {
        next = this.firstInLine(key)
        if (!next) return void this.unready.delete(key)
        if (next.launchId && next.launchId !== this.records[key]?.launchId || this.acceptInput && !this.acceptInput(next)) { this.outbox = this.outbox.filter((o) => o !== next); this.save(); continue }
        if (next.cid?.startsWith('requested-news:') && this.newsReceipts.includes(next.cid)) {
          this.outbox = this.outbox.filter((o) => o !== next)
          this.save()
          continue
        }
        await this.beforeInput?.(key)
        if (next.launchId && next.launchId !== this.records[key]?.launchId || this.acceptInput && !this.acceptInput(next)) { this.outbox = this.outbox.filter((o) => o !== next); this.save(); continue }
        if (this.heldBy(key, next)) return
        // the sweep gave it back while the agent's menu was read: it is not ours to type any more
        if (!this.outbox.includes(next)) continue
        this.putting.add(next.id)
        try {
          await this.put(key, next)
        } catch (e) {
          if (e instanceof NotWanted) {
            this.outbox = this.outbox.filter((o) => o !== next)
            this.save()
            continue
          }
          throw e
        } finally {
          this.putting.delete(next.id)
        }
        this.unready.delete(key)
        this.went(next)
        this.outbox = this.outbox.filter((o) => o !== next)
        this.save()
        this.emit('sent', next)
        // give the CLI a moment to take it before the next item
        await new Promise((r) => setTimeout(r, 1500))
        await this.refresh()
      }
    } catch (e) {
      // a menu came up just now: it goes in once the menu is gone
      const hold = holdFrom(e)
      if (hold === 'menu') return
      // its pane doesn't hold the agent: it waits for one that does (a task's until its task is restarted or told to
      // go), and stops standing in the way of what is behind it after holdFor
      if (e instanceof PaneMissing) {
        if (waitsForAgent(e)) {
          if (next && !next.awaitsAgent) {
            next.awaitsAgent = true
            this.save()
          }
          return
        }
        return this.fail(key, `The agent didn't take it: ${e.message}`, true)
      }
      // just started, not herdr's named agent yet: tried again on the next refresh, for a while
      if (hold === 'start') {
        const since = this.unready.get(key) ?? Date.now()
        this.unready.set(key, since)
        if (Date.now() - since < this.unreadyFor) return
        this.unready.delete(key)
      }
      // tried again on the next status change; what a screen sent fails now, so it doesn't wait on an agent that can't
      // take it
      this.fail(key, `The agent didn't take it: ${(e as Error).message}`)
    }
  }

  /** what a screen sent that couldn't go in, in the last ten minutes */
  failedLately(key: string) {
    const now = Date.now()
    return this.failures.filter((f) => f.key === key && now - f.at < 600_000).map(({ cid, error }) => ({ cid, error }))
  }

  waiting(key: string) {
    return this.outbox.filter((o) => o.key === key)
  }

  /** words that never went in and are wanted no more (a last note asked of an agent that is going): taken out of its
   *  outbox, so the agent after it isn't told them */
  drop(key: string, id: string) {
    const i = this.outbox.findIndex((o) => o.key === key && o.id === id)
    if (i < 0) return false
    this.outbox.splice(i, 1)
    this.save()
    return true
  }

  /** words wanted no more whichever they are (see drop), never one being typed into its pane right now: nothing that did
   *  go in is claimed not to have */
  dropWhere(want: (o: OutItem) => boolean) {
    const gone = this.outbox.filter((o) => !this.putting.has(o.id) && want(o))
    if (!gone.length) return
    this.outbox = this.outbox.filter((o) => !gone.includes(o))
    this.save()
  }

  /** what went in with a screen's id in the last ten minutes, oldest first; at is when it went in */
  sentLately(key: string) {
    const now = Date.now()
    return this.delivered.filter((o) => o.key === key && now - o.at < 600_000)
  }

  /** what went in since this time (the last ten minutes at most) */
  typedSince(key: string, at: number) {
    return this.typed.filter((o) => o.key === key && o.at > at)
  }

  private went(item: OutItem) {
    const now = Date.now()
    this.typed = [...this.typed.filter((o) => now - o.at < 600_000), { ...item, at: now }].slice(-200)
    writeJson('typed.json', this.typed)
    if (!item.cid) return
    if (item.cid.startsWith('requested-news:') && !this.newsReceipts.includes(item.cid)) {
      this.newsReceipts.push(item.cid)
      writeJson('requested-news-receipts.json', this.newsReceipts)
    }
    this.delivered = [...this.delivered.filter((o) => now - o.at < 600_000), { ...item, at: now }].slice(-200)
  }

  /** what its pane holds now, by the agent answer being checked (paneOf, sleepResumed) */
  private async paneStateOf(key: string, agent: AgentInfo): Promise<PaneLook> {
    const info = await this.panes.info(agent.pane_id).catch(() => null)
    // herdr answering means the pane is no longer there (its agent went with it); out of reach, it said nothing at all
    if (!info) return { pane_id: agent.pane_id, state: this.reachable && Date.now() - this.lastReach < 10_000 ? 'gone' : 'unknown' }
    return { pane_id: agent.pane_id, state: paneState(this.records[key]?.kind ?? agent.agent ?? '', info), program: paneProgram(info) }
  }

  /** what its pane holds right now: the chat's CLI, a shell, another program, or nothing (gone, or what herdr didn't
   *  say). Nothing when herdr has no agent for this chat at all. */
  async paneOf(key: string): Promise<PaneLook | undefined> {
    const a = this.info(key)
    return a ? this.paneStateOf(key, a) : undefined
  }

  /** its pane, checked as the last thing before anything is typed into it: nothing goes into a pane that doesn't hold
   *  the agent. Throws PaneMissing (the words say why), and asks the source to start the agent again. */
  private async requireAgent(key: string): Promise<string> {
    const pane = await this.paneOf(key)
    if (pane?.state === 'agent') return pane.pane_id
    const state = pane?.state ?? 'gone'
    // the words were meant for an agent: the source starts it again (a few tries at most) and says so in the chat
    this.missing?.(key, state, pane?.program)
    throw new PaneMissing(state, missingWords(key, state, pane?.program))
  }

  /** a keypress meant for the CLI on its screen (a menu, a permission, a question). A key means nothing to another
   *  program or to the agent that starts next, so it is refused, with the words why, rather than held. */
  async keys(key: string, keys: string[]) {
    const pane_id = await this.requireAgent(key)
    await this.panes.keys(pane_id, keys)
  }

  /** Words meant for the agent, typed into its pane only while the pane holds it. `when` says what happens when it
   *  doesn't: 'hold' keeps them in its outbox, so the next agent gets them once it is back; 'refuse' throws PaneMissing
   *  with the words why. Nothing is ever typed into a pane that isn't the agent. */
  async text(key: string, text: string, when: MissingWords): Promise<'typed' | 'held'> {
    const pane = await this.paneOf(key)
    if (pane?.state === 'agent') {
      await this.panes.text(pane.pane_id, text)
      return 'typed'
    }
    const state = pane?.state ?? 'gone'
    this.missing?.(key, state, pane?.program)
    // words wait for the agent that starts next; another program in the pane is the human's own, and is left alone
    if (when === 'hold' && (state === 'shell' || state === 'gone')) {
      this.hold(key, text)
      return 'held'
    }
    throw new PaneMissing(state, missingWords(key, state, pane?.program))
  }

  /** what the app's own terminal panel types: a human drives the pane by hand and sees what it holds, so this one is
   *  blind on purpose. Never for words meant for an agent (text, keys above). */
  async typeKeys(key: string, keys: string[]) {
    const a = this.info(key)
    if (a) await this.panes.keys(a.pane_id, keys)
  }

  async typeText(key: string, text: string) {
    const a = this.info(key)
    if (a) await this.panes.text(a.pane_id, text)
  }

  /** words held for its next run: in its outbox as a message of its own, with no launch to belong to, so any agent it
   *  starts next gets them (with a first message, if the launch brings one) */
  private hold(key: string, text: string) {
    this.outbox.push({ id: randomUUID(), key, text, at: Date.now(), awaitsAgent: true })
    this.save()
  }

  /** its terminal's recent lines and the pane's size, so a screen draws them at its real width; the size is read again
   *  at most every few seconds, not on every change on the screen */
  async screen(key: string): Promise<TermScreen> {
    const a = this.info(key)
    if (!a) return { ansi: '' }
    const known = this.sizes.get(a.pane_id)
    const fresh = known && Date.now() - known.at < 3000
    const [ansi, size] = await Promise.all([herdr.read(a.pane_id, 'ansi', 300), fresh ? known.size : herdr.size(a.pane_id).catch(() => null)])
    if (!fresh) this.sizes.set(a.pane_id, { at: Date.now(), size })
    return { ansi, ...size }
  }

  /** its terminal's last lines as plain text */
  async screenText(key: string): Promise<string> {
    const a = this.info(key)
    return a ? herdr.read(a.pane_id, 'text', 60) : ''
  }

  watchTerminals(keys: string[]) {
    const panes = new Set(keys.map((k) => this.info(k)?.pane_id).filter(Boolean) as string[])
    const changed = panes.size !== this.watchedPanes.size || [...panes].some((p) => !this.watchedPanes.has(p))
    this.watchedPanes = panes
    for (const p of this.sizes.keys()) if (!panes.has(p)) this.sizes.delete(p)
    if (changed) this.refresh()
  }

  /** end a task agent's run: its pane closes; its chat stays and writing to it resumes it */
  async finish(key: string, strict = false) {
    const r = this.records[key]
    const a = this.info(key)
    // A restart's refused close did not finish the run. Keep its record and routing as they were, rather than
    // stranding messages behind finished:true until some later refresh happens to repair it.
    if (strict && a) await herdr.closePane(a.pane_id)
    this.revokeRoute(key)
    if (r) r.finished = true
    this.save()
    if (!a) return
    if (!strict) await herdr.closePane(a.pane_id).catch(() => undefined)
    // gone from what herdr runs at once: starting it again (a backup agent taking over) starts a new one
    await this.refresh()
  }

  /**
   * The wake's readiness contract for one session: a present, ready, routed process in its own pane, and never a run that
   * replaced it. `agent`: herdr's own answer to decide on, when the caller just asked it (waitSleepResumed). What it
   * returns keeps a run herdr verifies (ready, or running with its route still to bind) apart from one that is absent or
   * over, so a caller never has to treat "not ready yet" as "failed".
   */
  async resumeState(key: string, agent = this.info(key)): Promise<ResumeLook> {
    if (!agent) return { state: 'absent', unmet: ['herdr does not list it'] }
    const r = this.records[key]
    // A pane read that failed is not evidence that the pane is gone: herdr's own answer for this agent is what says the
    // run is there, and its pane is read for what it now holds (the CLI, a shell after it ended, another program).
    const info = await this.panes.info(agent.pane_id).catch(() => undefined)
    const state = info ? paneState(r?.kind ?? agent.agent ?? '', info) : undefined
    const registered = this.status(key) !== 'gone'
    const ended = !!r?.finished
    // herdr took a launch it has not settled yet: its pane may still show the shell the CLI is about to replace, which is a
    // starting run, never one that is gone
    const pending = agent.launch_pending === true
    // the run this chat launched lives in that pane: an agent of the same name in another pane is not it (an adopted agent
    // has no pane recorded, and then herdr's own answer for the name is all there is to go on)
    const elsewhere = r?.startedPane !== undefined && agent.pane_id !== r.startedPane
    const unmet: string[] = []
    if (!registered) unmet.push('herdr does not list it')
    if (ended) unmet.push('its run ended')
    else if (elsewhere) unmet.push('the agent herdr names is not in the pane it was started in')
    else if (pending) unmet.push('its CLI is still starting')
    else if (state === 'shell' || state === 'other') unmet.push('its pane no longer holds it')
    else if (state === undefined) unmet.push('its pane could not be read')
    if (agent.interactive_ready === false) unmet.push('it is not taking input yet')
    if (!this.routed(key)) unmet.push('its command route is not bound')
    // a run herdr answers for, in the pane it was started in, whose pane does not hold its CLI and has no launch on its way,
    // is gone: nothing later makes it ready. A launch herdr still calls pending is running, however its pane looks
    const running = registered && !ended && !elsewhere && (pending || (state !== 'shell' && state !== 'other'))
    return { state: !running ? 'absent' : unmet.length === 0 ? 'ready' : 'running', unmet }
  }

  /** A present but unready, unrouted or replaced process is not a completed resume, even after a server reboot. */
  async sleepResumed(key: string, agent = this.info(key)) {
    return (await this.resumeState(key, agent)).state === 'ready'
  }

  /**
   * Wait for a wake's session to be ready by the same contract (resumeState), looking again at that session and pane with
   * backoff: herdr lists a starting CLI before it can take input, and its first look is not a failure. Nothing is started
   * again, so a slow start never becomes a second process on the session it kept. Each look asks herdr for this one agent
   * and decides on that answer (never on another look's cached listing). A look that finds the run up but unroutable asks
   * for that one route itself (bindRouteNow: the same bind the timer repairs with, without waiting out its 30 s throttle),
   * so a route that was not bound yet is repaired here rather than turning a live session into a failed wake. A look whose
   * question herdr did not answer is taken again rather than believed; a run that ended is definitive and answers at once.
   * No new wait starts once resumeWithin has passed, so the waits add up to about half a minute, and the answer then says
   * what was found: `ready`, `running` (awake, something still missing), `absent` or `unknown` (herdr never answered). A
   * wait or look already under way can end after the budget.
   */
  async waitSleepResumed(key: string): Promise<ResumeLook> {
    const since = this.resumeClock()
    // nothing has answered yet: unknown, not absent
    let look: ResumeLook = { state: 'unknown', unmet: [HERDR_SILENT] }
    // whether the last look answered about this run at all, so a silence never passes an old sighting off as the current run
    let current = false
    for (let n = 0; ; n++) {
      const asked = await this.agentNow(key)
      current = false
      if (asked.agent) {
        current = true
        // a look that threw could not tell: that is not a ready session, and not a reason to give it up either
        look = await this.resumeState(key, asked.agent).catch(() => ({ state: 'unknown' as const, unmet: ['its pane could not be read'] }))
        if (look.state === 'ready') return look
        // confirmed running without its route: bind that one route now and decide on a fresh look, never on the bind's word
        if (look.state === 'running' && !this.routed(key)) {
          await this.bindRouteNow(key)
          look = await this.resumeState(key, asked.agent).catch(() => look)
          if (look.state === 'ready') return look
        }
      } else if (asked.answered) {
        current = true
        // herdr answered, and nothing of that name runs now
        look = { state: 'absent', unmet: ['herdr does not list it'] }
      }
      // its run ended (the CLI exited, a stop finished it): no later look can make this session ready
      if (this.records[key]?.finished) return { state: 'absent', unmet: ['its run ended'] }
      const wait = this.resumeWaits[n]
      if (wait === undefined || this.resumeClock() - since >= this.resumeWithin) {
        if (current || look.state === 'unknown') return look
        // the last look could not answer, so nothing here was verified of the run that is there now: what an earlier look
        // saw is said for context only, and the answer is unknown (kept asleep, nothing closed, retried by a Wake)
        return { state: 'unknown', unmet: [HERDR_SILENT, ...look.unmet.filter((w) => w !== HERDR_SILENT)] }
      }
      await this.resumeWait(wait)
    }
  }

  /**
   * A start that threw, looked at once: did its CLI come up anyway (a start over a socket that broke, a route bind that
   * timed out)? Never waits, starts, closes or renames anything: herdr's own answer for this one agent, now.
   */
  async resumeNow(key: string): Promise<ResumeLook> {
    const asked = await this.agentNow(key)
    if (asked.agent) return this.resumeState(key, asked.agent).catch(() => ({ state: 'unknown' as const, unmet: ['its pane could not be read'] }))
    // a launch that failed for its own reasons, with herdr answering that nothing runs: absent, and only then a failure
    if (asked.answered) return { state: 'absent', unmet: [this.records[key]?.finished ? 'its run ended' : 'herdr does not list it'] }
    return { state: 'unknown', unmet: [HERDR_SILENT] }
  }

  /**
   * Ask herdr for one agent's route again, outside the timer's 30 s throttle (a wake's own look): the same bind the timer
   * repairs routes with, so a route that was not bound yet is repaired while the wake waits for that same run. Never a
   * start, a close or a rename, and its own failure never fails the wake.
   */
  async bindRouteNow(key: string): Promise<boolean> {
    const r = this.records[key]
    const a = this.info(key)
    if (!r || !a || r.finished || this.stopping.has(key)) return false
    try {
      await this.bindRoute(r, a.pane_id)
      return this.routed(key)
    } catch {
      // herdr out of reach, a pane read that timed out, a bind that was refused: the next look asks again
      return false
    }
  }

  /**
   * Words meant for this chat wait until its command route is bound (a wake found the run up without it: what it runs
   * cannot reach Shepherdr before then, so typing into it would only split the conversation). The hold is for the run that
   * wake started: a later run, or one whose route is bound, is not held by it, and a screen's words that keep waiting past
   * holdFor are given back with Retry rather than typed into an agent whose calls go nowhere. Kept with the space too, so a
   * restart cannot open the gate before that route is bound.
   */
  holdForRoute(key: string) {
    // scoped to the run the chat has now (the launch has made it by the time a wake arms this), never to one about to be
    // replaced: a route the previous run still has must not lift the gate on the run that is starting
    const launchId = this.records[key]?.launchId
    if (launchId === undefined) return
    this.routeHold.set(key, { launchId })
    this.routeHoldStore?.set(key, launchId)
  }

  /** the hold kept for this chat, from this run of Shepherdr or from the space it was kept with */
  private routeHeld(key: string): { launchId: string } | undefined {
    const on = this.routeHold.get(key) as { launchId: string } | undefined
    if (on) return on
    const kept = this.routeHoldStore?.get(key)
    if (!kept) return undefined
    const hold = { launchId: kept }
    this.routeHold.set(key, hold)
    return hold
  }

  /** its words need no route gate any more (the wake verified the route, or the run it was for is gone) */
  releaseRouteHold(key: string) {
    this.routeHold.delete(key)
    if (this.routeHoldStore?.get(key) !== undefined) this.routeHoldStore.set(key, undefined)
  }

  /** herdr's answer for this one agent now, for the look that decides on it: the timer's listing may be older. `answered`
   *  says herdr replied at all, so a run it does not list is never confused with a herdr that did not answer. */
  private async agentNow(key: string): Promise<{ agent?: AgentInfo; answered: boolean }> {
    const name = this.records[key]?.name
    if (!name) return { answered: true }
    try {
      const agent = await herdr.agent(name)
      this.reachable = true
      this.lastReach = Date.now()
      if (!agent) return { answered: true }
      this.live.set(name, agent)
      return { agent, answered: true }
    } catch (e) {
      // herdr answered that no agent of that name runs; anything else (its socket, a timeout) said nothing about this run
      return { answered: (e as HerdrError).code === 'agent_not_found' }
    }
  }

  /**
   * Stop this chat's coordinator for sleep: its own pane alone, its session, chat and record kept, and never a workspace,
   * a worktree group or another pane. Herdr refuses to close the last pane of a workspace that holds a linked worktree
   * group: a plain shell tab is reserved in that same workspace first (as a restart does), so only the agent's pane goes.
   * What you send waits for the agent that starts next. Throws with herdr's words when it couldn't be stopped, having
   * changed nothing.
   */
  async sleepStop(key: string, groupBusy?: () => string | undefined | Promise<string | undefined>): Promise<void> {
    if (this.busy(key)) throw new Error(`${key} is changing: try again in a moment.`)
    const a = this.info(key)
    const safe = async () => {
      const busy = await groupBusy?.()
      if (busy) throw new Error(busy)
      const pane = a && await this.panes.info(a.pane_id)
      const current = this.info(key)
      if (a && (!current || current.pane_id !== a.pane_id)) throw new Error(`${key}'s pane changed: try again.`)
      if (pane && paneState(this.records[key]?.kind ?? a!.agent ?? '', pane) !== 'agent') throw new Error(`${key}'s pane no longer holds its agent; it was left alone.`)
      if (a && (!['idle', 'done'].includes(this.status(key)) || !['idle', 'done'].includes(current?.agent_status ?? '') || this.menuUp?.(key) || this.stillRuns(key) || this.waiting(key).length))
        throw new Error(`${key} is no longer safely idle.`)
    }
    this.beginStop(key)
    // revoked as the stop begins: a bind of the run being stopped cannot grant authority while it closes
    this.revokeRoute(key)
    try {
      if (a) {
        const pane = a.pane_id
        try {
          await safe()
          await herdr.closePane(pane)
        } catch (e) {
          const code = (e as HerdrError).code
          // already gone: nothing left to stop
          if (code === 'pane_not_found' || code === 'stale_pane_target') {
            /* it went by itself */
          } else if (code === 'confirmation_required') {
            const r = this.records[key]
            // a tab already reserved for it (a sleep that failed after reserving one) counts: no second empty tab
            let spare = this.spares.get(key)
            if (spare) await this.panes.info(spare).catch(() => ((spare = undefined), undefined))
            spare ??= (await herdr.createTab(a.workspace_id, r?.tab ?? r?.name ?? key, r?.cwd ?? a.cwd ?? '', r?.env ?? {})).root_pane.pane_id
            this.spares.set(key, spare)
            // Reserving a shell crossed awaits: recheck both the agent and the whole group before closing.
            await safe()
            // the group and its other panes stay: only the agent's own pane goes
            await herdr.closePane(pane)
          } else throw e
        }
      }
      this.revokeRoute(key)
      await this.refresh()
    } finally {
      this.endStop(key)
    }
  }

  /** the pane a launch starts in: the one a sleep reserved (still there, still a shell), else the usual one */
  private async spareFor(key: string): Promise<string | undefined> {
    const pane = this.spares.get(key)
    if (!pane) return undefined
    this.spares.delete(key)
    try {
      await this.panes.info(pane)
      return pane
    } catch {
      return undefined
    }
  }

  /** a deleted task's agent, forgotten: its record (so its chat no longer reads its CLI's log) and what waited for it */
  forget(key: string) {
    this.revokeRoute(key)
    const r = this.records[key]
    if (r && this.byName.get(r.name) === key) this.byName.delete(r.name)
    delete this.records[key]
    this.outbox = this.outbox.filter((o) => o.key !== key)
    this.failures = this.failures.filter((f) => f.key !== key)
    this.stranded.delete(key)
    this.save()
  }

  /** a turn under way ended cleanly before its run ends (a restart): interrupted, then a few seconds for the CLI to
   *  stop and write what it had; still at work after that, it throws and is left as it is */
  async stopTurn(key: string, ms = 15_000) {
    if (this.status(key) !== 'working') return
    await this.interrupt(key)
    for (const end = Date.now() + ms; this.status(key) === 'working'; ) {
      if (Date.now() > end) throw new Error('It is still working after an interrupt: try again in a moment.')
      await new Promise((r) => setTimeout(r, 500))
      await this.refresh()
    }
    // what it wrote last reaches its log
    await new Promise((r) => setTimeout(r, 500))
  }

  async interrupt(key: string) {
    const a = this.info(key)
    if (a) await herdr.sendKeys(this.records[key].name, ['esc']).catch(() => undefined)
  }
}
