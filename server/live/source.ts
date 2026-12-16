import { taskIdsSection } from './task-ids.ts'
import { coordinatorRequestIds } from '../../shared/attention.ts'
// The live source: herdr is the truth for agents and their states; the CLIs' own logs are the chats; Shepherdr keeps
// only what herdr can't tell it (spaces, tasks, modes, cards, settings). Assembled from the base plugins' parts.
import { execSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { BODY_MAX, clip, dismissedLabel, lastReply, openCards, taskAlert, TITLE_MAX } from '../../shared/alerts.ts'
import { deleteSection, moveSpace, newSection, PINNED, renameSection, sectionProblem, sortPlaces } from '../../shared/order.ts'
import { asEmoji, doneNewestFirst, modeCard, NAME_MAX, nameProblem, QUESTION_DISMISSED, slugify, STATUS_MAX, type Action, type ActivityAnswer, type ActivityAsk, type AddSpace, type Alert, type Artifact, type CardAsk, type Chat, type ChatHistoryPage, type ChatModel, type RestartInfo, type Question, type Folders, type Machine, type Place, type PortServer, type Section, type Snapshot, type SpaceFilesAsk, type Task, type TaskStatus, type UpdateCard, type WorktreeAsk } from '../../shared/types.ts'
import { Emitter, type Overview, type Source, type SourceEvents } from '../source.ts'
import { HOME, readJson, writeJson } from '../store.ts'
import { ROOT } from '../root.ts'
import { wrapPage } from '../frame.ts'
import { PilotRuns, pilotCommand, type PilotRun } from './autopilot.ts'
import { PilotUsage } from './autopilot-usage.ts'
import { killSandbox, prepareSandbox, sandboxAvailable, type SandboxLaunch } from './autopilot-sandbox.ts'
import { Agents, hidden, queuedNews, type Spec } from './agents.ts'
import { resumeWords } from './resume.ts'
import { herdr } from './herdr.ts'
import { followCommand, isCommand } from './commands.ts'
import { effortsOf, findModel, knowsModels, modelsOf, modelsOnceKnown, modelsPending, nearest } from './models.ts'
import { askQuestions, HELP, one, parseArgs, summaryOpts, type Parsed } from './args.ts'
import { Automations, type Automation, type Template } from './automations.ts'
import { Heartbeats, heartbeatFile } from './heartbeat.ts'
import { eventRules, eventsText, eventWords, matches, nextWords, runWords, timeRule, timeWords, triggerWords, type Happened, type TriggerEvent } from './trigger.ts'
import { Browsers, isSpaceSession, spaceEnv, spaceSession, type BrowserBridge, type BrowserClient } from './browser.ts'
import { excerpt, line, tag } from './chatlines.ts'
import { Chats, menuId, menuKeys, rememberReply } from './chats.ts'
import { age, checkTitle, ended, Engine, fitStatus, type TaskRec } from './engine/engine.ts'
import { listFolders, makeRepo, resolveInHome } from './folders.ts'
import { sh, validateBase } from './engine/git.ts'
import * as G from './engine/git.ts'
import { Artifacts, browserChecker, type ArtifactRec, type Checker } from './artifacts.ts'
import { Machines } from './machines.ts'
import { agentEnv, BOX, boxHome, run as onBox } from './box.ts'
import { fileType } from '../../shared/files.ts'
import { Mirror } from './mirror.ts'
import { claudeProjectDir, piSessionDir } from './readers/find.ts'
import { boxDir } from './mfs.ts'
import * as task from './mfs.ts'
import { asMode, HOME_KEY, HOME_SPACE, HOST, NAME, placeId, Places, type Space } from './places.ts'
import { privatePrompt, coordinatorPrompt, movedLine, moveNoteAsk, relaunchedLine, restartLine, resumedLine, settingsBlock, switchNoteAsk, switchNoteIn } from './prompts.ts'
import { fitHarness, harnessProblem, harnessWords, recentChat, restartHint, restartInfo, taskAgentChoices, type Harness } from './restart.ts'
import { modelChoices, modelCommand, namesModel, runtimeModel, runtimeToken } from './model-switch.ts'
import { cap, HANDOFF_CAPS, redact } from './handoff.ts'
import { Revivals, type Wrong } from './revive.ts'
import { Sleep } from './sleep.ts'
import { Exchange } from './exchange/exchange.ts'
import { stateLine } from './exchange/thread.ts'
import { missingWords, type PaneState } from './pane.ts'
import { carryOn, Retries, type Retry } from './retry.ts'
import { CATALOG, CLI_NAME, CLIS, kindOf, refuse, setForTask, repositorySection, Settings, type Level } from './settings.ts'
import { startVoice } from './voice.ts'
import { SECRET_NAME, secretPages, Vault } from './secrets.ts'
import { diffFiles, diffPatch, listFiles, pullRequest, readFile, spaceTree } from './worktree.ts'
import { parseRemotePorts, portsFrom, readPorts, REMOTE_PROC } from './ports.ts'
import { RequestedNewsMailbox } from './requested-news.ts'
import { Unread } from './unread.ts'
import { Monitor, meters, procLines, summary, topProcs, type HealthEvent, type Kind } from './health.ts'
import { has, PLUGIN_KEY, pluginSection, setPluginOn } from '../plugins.ts'
import { TOOK_OVER, type TookOver } from '../../scripts/take-over.ts'
import { web, webLine, type WebConfig } from '../web.ts'
import { GuestServer } from '../guest.ts'
import { sharePage, Shares, setupProblem, type GuestStatus, type ShareAction } from '../shares.ts'

function userName(): string {
  const set = readJson<{ user?: string }>('config.json', {}).user
  if (set) return set
  try {
    const n = execSync('git config --global user.name', { encoding: 'utf8' }).trim().split(/\s+/)[0]
    if (n) return n
  } catch {
    /* no git name */
  }
  const u = process.env.USER ?? 'You'
  return u[0].toUpperCase() + u.slice(1)
}

/** a path as the chat shows it: under this machine's home, ~/… */
const tilde = (p: string) => (p.startsWith(boxHome()) ? `~${p.slice(boxHome().length)}` : p)

export class LiveSource extends Emitter<SourceEvents> implements Source {
  readonly kind = 'live' as const
  user = userName()
  settings = new Settings()
  places = new Places()
  agents = new Agents()
  chats = new Chats(this.agents, (k) => this.chatName(k), () => this.user)
  engine = new Engine(this.agents, this.chats, this.places, this.settings)
  automations = new Automations()
  heartbeats = new Heartbeats()
  pilots = new PilotRuns()
  private pilotUsage = new PilotUsage()
  pilotRuntime = { available: sandboxAvailable, prepare: prepareSandbox }
  private pilotSandboxes = new Map<string, SandboxLaunch>()
  artifacts = new Artifacts()
  /** agents' secrets: one file on the main machine, which a worker for another machine reads there */
  vault = new Vault(process.env.SHEPHERDR_MAIN_HOME || HOME)
  /** opens an artifact at phone width before anyone sees it (a test puts its own here) */
  checker: Checker = browserChecker(
    // on this machine, whichever machine the artifact came from
    (args) => sh(['agent-browser', ...args], HOME, { timeoutMs: 45_000, here: true }),
    (html, data) => wrapPage(html, { check: true, phone: true, data }),
  )
  /** turns the model's provider cut off: waited out and tried again, then a task's backup agent or the human (retry.ts) */
  retries = new Retries({
    mayNudge: (key) => {
      const t = key.endsWith('/Agent') ? this.engine.task(key.split('/')[0]) : undefined
      return !t || this.sleep.mayStartTask(t.project, key)
    },
    nudge: (key, text) => {
      // a task stopped, paused or finished meanwhile is left as it is
      if (key.includes('/') && !this.engine.mayRetry(key)) return this.retries.clear(key)
      // a sleeping coordinator, or one whose space opted into sleeping and isn't running: no retry starts it (sleep.ts)
      if (!key.includes('/') && !this.sleep.mayTake(key)) return this.retries.clear(key)
      this.agents.send(key, text, { ensure: key.includes('/') ? () => this.resumeTaskAgent(key) : () => this.startCoordinator(key) }).catch(() => undefined)
    },
    over: (key, r) => this.cannotGoOn(key, r),
    changed: (key) => {
      if (key.includes('/')) this.engine.retried(key)
      this.emit('snapshot')
    },
  })
  /** this machine's load, memory, disks and herdr, sampled every 30 seconds; its coordinator hears when one is past
   *  its limit (Settings → the machine). Tests never measure the machine they run on: they tick it themselves */
  health = new Monitor(
    () => this.settings.machine(),
    () => this.agents.reachable,
    (e) => void this.onHealth(e).catch(() => undefined),
    undefined,
    { read: () => readJson('health.json', {}), write: (w) => writeJson('health.json', w) },
  )
  /** when each chat last had something new, and how far you have read each (on the main machine) */
  unread = new Unread()
  /** when this server started: only what comes after it buzzes as a new message */
  private born = Date.now()
  private requestedNews = new RequestedNewsMailbox(process.env.SHEPHERDR_MAIN_HOME ?? HOME)
  private drainingNews = false
  private watched: string[] = []
  /** the task whose card went up last, for its news that follows at once */
  private carded?: string
  private terms: string[] = []
  private timers: ReturnType<typeof setInterval>[] = []
  private replyFns = new Map<string, Set<(t: string) => void>>()
  private lastAgentMsg = new Map<string, string>()
  /** coordinators being started again in their own folder (reseat) */
  private reseating = new Set<string>()
  /** coordinators whose space is moving folders: nothing else may start or stop them meanwhile */
  private moving = new Set<string>()
  /** coordinators being handed over, from the note they are asked for until their replacement starts: one at a time, so
   *  a restart retried during the wait, or a folder move during it, never leaves two of them */
  private handingOver = new Map<string, 'switch' | 'move'>()
  /** how long a leaving coordinator is given for its note at a folder move: then the move goes on, note or not */
  moveWait = 90_000
  /** how long a leaving coordinator is given for its note at a CLI switch: then the switch goes on, chat alone */
  switchWait = 30_000
  /** how long a CLI has to report an in-place model change before it counts as not applied, and how often it is asked:
   *  longer than pi's own 15-second catalogue refresh, so a slow refresh is never reported as a failure and then applied */
  modelWait = 20_000
  modelPoll = 250
  /** chats whose model is changing right now: one change at a time, so two cannot apply to different runtimes */
  private switching = new Set<string>()
  /** agents that stopped or run on outdated files, started again by Shepherdr (revive.ts) */
  revivals = new Revivals()
  private reviving = new Set<string>()
  /** a human's words on their way to a coordinator, by place: Sleep waits for them, and never cuts their answer */
  private arriving = new Map<string, number>()
  /** when a human's words last went in to a coordinator, by place: its answer has a moment to start before it can sleep */
  private arrived = new Map<string, number>()
  /** how long that moment is: herdr sees a turn start within two seconds; this only bridges that */
  answerGrace = 15_000
  /** coordinators that sleep: by hand in their space menu, or after their space's own timeout (sleep.ts) */
  sleep = new Sleep({
    places: () => this.places.shown().map((p) => p.id),
    ready: () => this.agents.reachable && Date.now() - this.agents.lastReach < 10_000,
    refused: (id) => this.sleepRefusal(id),
    busy: (id) => this.sleepBusy(id),
    recheck: (id) => this.sleepRecheck(id),
    tasks: {
      candidates: (id) => this.engine.sleepCandidates(id),
      owned: (id) => this.places.sleepingTasks(id),
      save: (id, keys) => this.places.setSleepingTasks(id, keys),
      running: (key) => !!this.agents.info(key),
      resumed: (key) => this.agents.sleepResumed(key),
      stop: (key) => this.stopForSleep(this.engine.task(key.split('/')[0])!.project, key),
      resume: (key) => this.engine.resumeSleeping(key),
    },
    // a space's own timeout, and never for a home space or one on Autopilot: Autopilot keeps its own heartbeat and
    // revival, as it always did
    timeout: (id) => (this.places.space(id) && this.places.mode(id) !== 'autopilot' ? this.settings.sleepAfter(this.levelOf(id)) : null),
    asleep: (id) => this.places.asleep(id),
    setAsleep: (id, on) => this.places.setAsleep(id, on),
    running: (id) => !!this.agents.info(id),
    unsure: (id) => this.places.unsure(id),
    setUnsure: (id, on) => this.places.setUnsure(id, on),
    resumed: (id) => this.agents.sleepResumed(id),
    stop: (id) => this.stopForSleep(id, id),
    start: async (id) => {
      // a wake whose last start herdr never verified may have that CLI up already: look once before starting a second process
      // on the same session, and start nothing at all while herdr still cannot say
      let up = false
      if (this.places.unsure(id)) {
        const before = await this.agents.resumeNow(id)
        if (before.state === 'ready') {
          // it was up and routable all along: nothing to start, and nothing left to keep from its chat
          this.agents.releaseRouteHold(id)
          return before
        }
        if (before.state === 'unknown') return before
        // running but not routable yet: the bounded looks below are what repair that, on the run that is already up
        up = before.state === 'running'
      }
      if (!up) {
        try {
          await this.coordinator(id, { wake: true })
        } catch (e) {
          // A launch can fail after its CLI is up (a start over a socket that broke, a route bind that timed out): one look at
          // what herdr answers for now decides. A run that is up is then looked at with the same bounded check as any other
          // start — route repair and all — rather than called a failed one, and never closed for it.
          const now = await this.agents.resumeNow(id)
          // a start herdr never answered about is not a verified failure: the line says what was not confirmed, in fixed
          // words, rather than the launch's own message (which may carry a path)
          if (now.state === 'unknown') throw new Error(`herdr did not answer about its coordinator (${resumeWords(now.unmet)}); its session is kept for another Wake.`)
          if (now.state === 'absent') throw e
        }
      }
      // herdr lists a starting Pi before it takes input, and its route binds when that CLI is up: keep looking at that same
      // session (never starting it twice) until it is ready, or until herdr verifies it is up and something else is missing.
      // Gated here too, scoped to the run that is up now: the launch armed it, and a run that was already up is gated here.
      this.agents.holdForRoute(id)
      const resume = await this.agents.waitSleepResumed(id)
      if (resume.state === 'ready') {
        // the route holds: the gate has nothing left to keep from its chat
        this.agents.releaseRouteHold(id)
        return resume
      }
      if (resume.state === 'running') return resume
      // absent, or herdr never answered: the sleep keeps it asleep with its session, and the watchdog stops nothing
      return resume
    },
    post: (id, text) => this.sleepSaid(id, text),
    changed: (id) => {
      if (!this.sleep.isAsleep(id)) {
        this.engine.resumeQueue(id)
        this.engine.release(undefined, id)
        for (const t of this.engine.tasks.filter(t => t.project === id)) {
          const key = `${t.id}/Agent`, retry = this.retries.get(key)
          if (retry?.over) this.cannotGoOn(key, retry)
          else this.retries.recheck(key)
        }
      }
      this.emit('snapshot')
      this.emit('chat', id)
      // awake again: what an exchange queued for it goes in, without being woken for it (it is running now)
      if (!this.sleep.isAsleep(id)) this.exchange.pump()
    },
  })
  /**
   * Exchanges between two spaces' regular coordinators, on this machine or another: a bounded thread whose numbering
   * one side keeps, delivered only to a coordinator that is awake and ready, never one that is started, woken or
   * interrupted for it (exchange/). Its files sit in the main machine's folder, which every machine's worker shares.
   */
  exchange = new Exchange({
    machine: HOST,
    shared: process.env.SHEPHERDR_MAIN_HOME || HOME,
    spaces: () =>
      this.places.shown().map((p) => ({
        place: p.id,
        space: p.space?.name ?? HOME_KEY,
        machine: HOST,
        label: p.name,
        mode: this.places.mode(p.id),
        asleep: this.places.asleep(p.id),
        home: !p.space,
      })),
    // a machine's name as the human reads it: this one's, or the one the sidebar shows for it
    machineName: (m) => (m === HOST ? NAME : this.places.given()[placeId.machine(m)] ?? m),
    // its coordinator is there, awake, reachable and between turns: the exchange never starts, wakes or interrupts one
    ready: (id) => {
      if (this.places.mode(id) !== 'regular' || !this.sleep.mayTake(id) || !this.agents.reachable || !this.agents.info(id)) return false
      return ['idle', 'done'].includes(this.agents.status(id))
    },
    waiting: (id) => {
      if (!this.places.find(id)) return 'Its space is not here any more.'
      if (this.places.mode(id) !== 'regular') return 'Its coordinator is on Autopilot.'
      if (this.sleep.isAsleep(id)) return 'Its coordinator is asleep.'
      if (!this.agents.reachable) return "Its machine's herdr isn't answering."
      if (!this.agents.info(id)) return this.sleep.mayStartOnItsOwn(id) ? "Its coordinator isn't running." : 'Only you can start its coordinator.'
      return ['idle', 'done'].includes(this.agents.status(id)) ? undefined : 'Its coordinator is busy.'
    },
    label: (id) => this.places.nameOf(id),
    post: (place, what) => {
      this.chats.post(place, what)
      this.emit('chat', place)
    },
    // the same idempotent send every other line uses, and never an ensure: nothing is started for an exchange
    deliver: (place, text, cid) => this.agents.send(place, text, { cid }),
    cancel: (want) => this.agents.dropWhere((o) => !!o.cid && want(o.cid)),
    now: () => Date.now(),
  })
  /** when each chat last said that its agent wasn't in its terminal, so one line says it, not one a message */
  private missingAt = new Map<string, number>()
  /** when a busy machine last had its finished tasks' browsers closed */
  private sweptAt = 0
  devices: () => string[] = () => []
  pushWarnings: () => string[] = () => []
  /** the guest listener's state, for the owner's share sheet: on, or why not */
  guestStatus(): GuestStatus {
    return this.guests.status
  }

  /** start the separate guest listener (off when Settings → Guest links is unset); never part of the private app */
  startGuest() {
    this.guests.start()
  }

  /** the proxy whose forwarded headers are believed here, and the address links use (Settings → Web) */
  web(): WebConfig {
    return this.settings.web()
  }
  /** guest task links: their credentials, guests, queue and delivery, and the separate listener (off by default) */
  shares: Shares
  guests: GuestServer
  /** the main machine runs every other machine saved in herdr, each from a worker of its own (machines.ts); a worker
   *  is one of those (box.ts) */
  peers: Machines | null = BOX ? null : new Machines(process.env.NODE_ENV === 'test' ? null : undefined)
  /** a worker's copy of its machine's agent logs, as they grow */
  mirror = BOX ? new Mirror(BOX) : null
  /** each task's shared browser, and each space's */
  browsers = has('browser')
    ? new Browsers({
        host: NAME,
        user: () => this.user,
        // whose browser a session is: a task's agent, or the space's own regular coordinator (Autopilot gets no browser
        // of its space's, so a space on Autopilot keeps the browser it had: nobody drives it)
        owner: (session) => {
          if (!isSpaceSession(session)) return 'agent'
          const p = this.places.shown().find((x) => spaceSession(x.id) === session)
          return p && this.places.mode(p.id) !== 'autopilot' ? 'coordinator' : 'none'
        },
        working: (session) => {
          const chat = this.browserChat(session)
          return !!chat && this.agents.status(chat) === 'working'
        },
        tell: (session, text) => {
          const chat = this.browserChat(session)
          if (!chat) return
          // never awakened for it: a space's coordinator that is not running hears it from its own command path when it
          // next uses the browser (the marker on disk), and its instructions say the rest
          if (!chat.includes('/') && !this.agents.info(chat)) return
          void this.agents.send(chat, hidden(text, 'browser')).catch(() => undefined)
        },
        idleClose: (session) => {
          // a space's browser runs on the machine that runs the space, and idles by that space's setting
          if (isSpaceSession(session)) {
            const p = this.places.shown().find((x) => spaceSession(x.id) === session)
            return this.settings.idleClose(p ? this.levelOf(p.id) : 'machine')
          }
          const t = this.engine.task(session)
          return this.settings.idleClose(t ? this.levelOf(t.project) : 'machine')
        },
      })
    : null

  /** the chat a browser session answers to: its task's agent, or the space's coordinator while it has a regular one;
   *  nothing for a space with no regular coordinator driver (a notice never goes to another chat's agent) */
  browserChat(session: string): string | undefined {
    if (!isSpaceSession(session)) return `${session}/Agent`
    const p = this.places.shown().find((x) => spaceSession(x.id) === session)
    return p && this.places.mode(p.id) !== 'autopilot' ? p.id : undefined
  }

  constructor() {
    super()
    // the gate a wake shuts on a chat whose route it could not bind, kept with the space: a restart must not open it early
    this.agents.routeHoldStore = {
      get: (key) => this.places.routeHold(key),
      set: (key, launchId) => this.places.setRouteHold(key, launchId),
    }
    this.shares = new Shares(
      {
        page: sharePage(
          (key) => this.chats.chat(key),
          (key, before) => this.history(key, before),
        ),
        task: (id) => {
          const t = this.engine.task(id)
          return t ? { title: `${t.id} · ${t.title}`, place: t.project, finished: ended(t), stopped: !!(t.stopped || t.archived) } : undefined
        },
        // the owner approved it: the task's own agent hears the exact words once, through the existing idempotent send
        // seam, and nothing starts an agent that is not running
        deliver: async (id, text, cid) => {
          const t = this.engine.task(id)
          if (!t) throw new Error('The task is gone.')
          if (ended(t)) throw new Error('The task is finished.')
          if (t.stopped || t.archived) throw new Error('The task is stopped.')
          const r = await this.agents.send(`${t.id}/Agent`, text, { cid })
          return { waiting: r.waiting }
        },
        cancel: (id, share, message) => this.agents.dropWhere((o) => o.key === `${id}/Agent` && (message ? o.cid === `guest:${share}:${message}` : !!o.cid?.startsWith(`guest:${share}:`))),
        // an explicitly set web address is a suggestion for the owner's setup form only, never a request's headers
        webBase: () => this.settings.web().publicUrl,
      },
      () => this.settings.guest(),
      () => this.emit('snapshot'),
    )
    this.guests = new GuestServer(this.shares, () => this.settings.guest(), () => this.settings.guest().publicUrl.startsWith('https://'))
    this.timers.push(setInterval(() => void this.drainRequestedNews(), 1000))
    // exchanges: what waits for a coordinator that became ready goes in, and what the other machine says arrives
    this.timers.push(setInterval(() => this.exchange.pump(), 1000))
    this.configureAutopilot()
    this.agents.secretScope = (chat) => {
      const space = /^[^/]+\/(Agent|Reviewer)$/.test(chat) ? this.engine.task(chat.split('/')[0])?.project : this.places.find(chat)?.id === chat ? chat : undefined
      return space ? [space, placeId.machine(), 'all'] : undefined
    }
    mkdirSync(HOME, { recursive: true })
    // what the Watcher kept, from before agents reported their own progress
    for (const f of ['watcher.json', 'watcher-call.json']) rmSync(join(HOME, f), { force: true })
    if (this.mirror) {
      this.followLogs()
      this.mirror.start()
      this.timers.push(setInterval(() => this.followLogs(), 5000))
      // the Everywhere defaults: the main machine's, read from its settings as they change
      this.adoptEverywhere()
      this.timers.push(setInterval(() => this.adoptEverywhere(), 3000))
    }
    this.peers?.on('snapshot', () => {
      // another machine's task may be what a queued task here waits for
      this.engine.recheck()
      this.emit('snapshot')
    })
    this.engine.peerTask = this.peers ? (machine, id) => this.peerTask(machine, id) : undefined
    // held tasks start once this machine has room: by its load (once measured) and herdr answering
    this.engine.machine = () => (has('health') && this.health.last ? { busy: this.health.busy(), herdr: this.agents.reachable } : undefined)
    this.peers?.on('chat', (key) => this.emit('chat', key))
    this.peers?.on('terminal', (key, screen) => this.emit('terminal', key, screen))
    this.peers?.on('alert', (a) => this.emit('alert', this.renamed(a)))
    this.peers?.on('news', (machine, n) => this.peerNews(machine, n))
    this.chats.onPost = (key) => this.fresh(key)
    this.chats.onRead = (key) => {
      this.emit('chat', key)
      this.fresh(key)
      this.checkCut(key)
    }
    this.agents.on('routed', (key) => this.engine.routeRecovered(key))
    this.agents.on('status', (key, st) => {
      if (key === '*') return this.emit('snapshot')
      // a finished or stopped task delivers no guest message that was still waiting: drop it from its outbox and say so
      if (key.endsWith('/Agent')) {
        const t = this.engine.task(key.slice(0, -'/Agent'.length))
        if (t && (ended(t) || t.stopped || t.archived)) {
          this.agents.dropWhere((o) => o.key === key && !!o.cid?.startsWith('guest:'))
          this.shares.taskEnded(t.id)
        }
      }
      // a coordinator that did anything (a turn, a prompt, a stop) is not idle since before it: its timeout counts from now
      if (!key.includes('/')) this.sleep.reset(key)
      this.revivals.status(key, st)
      this.engine.agentStatus(key)
      this.fresh(key)
      // its turn ended: maybe its provider cut it off (its log may say so a moment later)
      if (st !== 'working' && st !== 'blocked') {
        this.checkCut(key)
        setTimeout(() => this.checkCut(key), 2000)
        this.reseat(key)
      }
      this.emit('snapshot')
      this.chats.readMenu(key).then(() => this.emit('chat', key)).catch(() => {})
    })
    this.agents.on('logs', (key) => this.watched.includes(key) && this.emit('chat', key))
    this.agents.on('sent', (item) => {
      // words went in: its idle count starts again, even if its turn starts and ends between two looks
      if (!item.key.includes('/')) this.sleep.reset(item.key)
      if (item.command) void followCommand(this.agents, this.chats, item, (key) => this.emit('chat', key))
      // a guest message the agent really took is recorded as delivered, so a restart never sends it again
      if (item.cid?.startsWith('guest:')) this.shares.delivered(item.cid)
      // an exchange's message is delivered only once its coordinator's pane really took it
      if (item.cid?.startsWith('exchange:')) this.exchange.sent(item.cid)
      // anything else that goes in wakes it: the count of tries starts again
      if (item.text !== carryOn(this.retries.get(item.key)?.reason ?? '')) this.retries.clear(item.key)
      this.engine.sent(item.key)
      this.emit('chat', item.key)
    })
    this.agents.on('failed', (key) => this.emit('chat', key))
    this.agents.on('output', (key) => {
      if (this.terms.includes(key)) this.agents.screen(key).then((s) => this.emit('terminal', key, s))
    })
    this.engine.on('changed', () => this.emit('snapshot'))
    this.engine.retry = (key) => this.retries.get(key)
    this.artifacts.migratePages(
      (chat) => (chat.includes('/') ? (this.engine.task(chat.split('/')[0])?.project ?? placeId.home()) : chat),
      (chat, id) => this.chats.repostPage(chat, id),
    )
    // a turn cut short (Esc, a prompt turned down) runs no hook: its log says it is over
    this.agents.endedSince = (key, at) => this.chats.endedSince(key, at)
    this.agents.beforeInput = async (key) => { if (!['working', 'gone'].includes(this.agents.status(key)) && await this.chats.readMenu(key, true)) this.emit('chat', key) }
    this.agents.menuUp = (key) => this.menuAnswers.has(key) || !!this.chats.menu(key)
    this.agents.turnOver = (key) => this.chats.turnOver(key)
    // a message met a pane that no longer holds its agent: nothing was typed (agents.ts); the chat says so once, and
    // the agent it was for is started again, a few tries at most
    this.agents.missing = (key, state, program) => this.missingAgent(key, state, program)
    this.engine.on('card', (t, status, sub) => this.onCard(t, status, sub))
    // a task's question shows on its needs-you card in its space's chat too: the card follows it
    this.on('chat', (key) => {
      const t = key.endsWith('/Agent') ? this.engine.task(key.slice(0, -'/Agent'.length)) : undefined
      if (!t) return
      if (this.watched.includes(t.project)) this.emit('chat', t.project)
      // no one looks at it now: its card still keeps what it asks, to show how it was answered
      else if (this.engine.statusOf(t) === 'need') this.withAsks(this.chats.chat(t.project))
    })
    this.engine.on('news', (project, text, kind, about, card) => this.news(project, text, kind, about, card))
    this.engine.on('gone', (t, forget) => {
      // stopped, closed or deleted: no try is due any more
      this.retries.clear(`${t.id}/Agent`)
      void this.browsers?.close(t.id, forget).catch(() => undefined)
    })
    if (this.browsers && process.env.NODE_ENV !== 'test') {
      // browsers left from before a restart, or opened again after their task ended (tests never sweep this machine's)
      const sweep = () => void this.sweepBrowsers().catch(() => undefined)
      this.timers.push(setTimeout(sweep, 20_000) as unknown as ReturnType<typeof setInterval>, setInterval(sweep, 600_000))
      // browsers left idle (Settings, browser.idleClose): looked for once a minute
      this.timers.push(setInterval(() => void this.browsers?.closeIdle().catch(() => undefined), 60_000))
    }
    this.agents.start()
    // an approval saved just before a restart goes once, unless its link or task ended meanwhile
    void this.shares.resume()
    // the space the machine's and All machines' coordinators shared is the home space's now; their agents close
    void this.agents.space(HOME_SPACE.label, HOME_SPACE.was).catch(() => undefined)
    if (this.places.retired.length) this.retire(this.places.retired)
    this.sayTookOver()
    // watched chats: read new log lines once a second; schedules once a minute
    this.timers.push(setInterval(() => this.pollChats(), 1000))
    // a reply in a turn that goes on (or one only background work follows) changes no status: looked for here
    this.timers.push(setInterval(() => Object.keys(this.agents.records).forEach((k) => this.agents.status(k) !== 'gone' && this.fresh(k)), 5000))
    this.timers.push(setInterval(() => this.runSchedules(), 60_000))
    // heartbeats: looked for twice a minute, so a busy coordinator gets its own soon after its turn ends
    this.timers.push(setInterval(() => this.heartbeat(), 30_000))
    this.timers.push(setInterval(() => this.emit('snapshot'), 30_000))
    if (process.env.NODE_ENV !== 'test') this.timers.push(setInterval(() => this.healthTick(), 5000))
    if (process.env.NODE_ENV !== 'test') this.timers.push(setInterval(() => void this.revive().catch(() => undefined), 15_000))
    // a coordinator whose space opted into sleeping, or one you put to sleep: looked at twice a minute
    if (process.env.NODE_ENV !== 'test') this.timers.push(setInterval(() => void this.sleep.tick().catch(() => undefined), 30_000))
  }

  /** once, after Shepherdr replaced herdr-projects here (scripts/take-over.ts): what it did, in the home space's chat */
  private sayTookOver() {
    const rec = readJson<TookOver | null>(TOOK_OVER, null)
    if (!rec || rec.said) return
    this.chats.post(placeId.home(), { id: `took-over:${rec.at}`, text: rec.text })
    writeJson(TOOK_OVER, { ...rec, said: true })
  }

  /** the agents of the machine's and All machines' coordinators, closed once herdr shows them (their chats live on in
   *  the home space): looked for a few minutes after the start that moved them */
  private retire(names: string[], tries = 60) {
    const left = names.filter((n) => {
      const a = this.agents.live.get(n)
      if (a) void herdr.closePane(a.pane_id).catch(() => undefined)
      return !a
    })
    if (left.length && tries > 0) this.timers.push(setTimeout(() => this.retire(left, tries - 1), 5000) as unknown as ReturnType<typeof setInterval>)
  }

  /** the shared browsers whose task stopped, is done or gone, or whose space is gone: closed (and a done or gone one's
   *  profile removed). Says which sessions they were */
  async sweepBrowsers(): Promise<string[]> {
    if (!this.browsers) return []
    const task = (id: string) => this.engine.tasks.find((t) => t.id === id)
    const space = (id: string) => this.places.shown().some((p) => spaceSession(p.id) === id)
    return this.browsers.sweep(
      (id) => (isSpaceSession(id) ? space(id) : !!task(id) && !ended(task(id)!) && !task(id)!.stopped && !task(id)!.archived),
      (id) => (isSpaceSession(id) ? !space(id) : !task(id) || ended(task(id)!)),
    )
  }

  /** a look at this machine: limits judged, held tasks started where there is room, the screen told of new numbers */
  healthTick(now = Date.now()) {
    const at = this.health.last?.at
    this.health.tick(now)
    // too busy to start held tasks: browsers finished tasks left open go first (at most once a minute)
    if (this.health.last?.at !== at && this.health.busy() && now - this.sweptAt > 60_000) {
      this.sweptAt = now
      void this.sweepBrowsers().catch(() => undefined)
    }
    this.engine.release(now)
    if (this.health.last?.at !== at) this.emit('snapshot')
  }

  /** what a worker's mirror follows on its machine: the hooks, Claude Code's session files, and each agent's logs and
   *  the folders its CLI writes new ones in */
  private followLogs() {
    const b = BOX!
    const day = (t: number) => {
      const d = new Date(t)
      return `${b.home}/.codex/sessions/${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`
    }
    const dirs = [join(boxDir(), 'hooks'), `${b.home}/.claude/sessions`, day(Date.now()), day(Date.now() - 86_400_000)]
    const files: string[] = []
    for (const r of Object.values(this.agents.records)) {
      if (r.kind === 'claude') dirs.push(task.unmirrored(claudeProjectDir(r.cwd)))
      if (r.kind === 'pi') dirs.push(task.unmirrored(piSessionDir(r.cwd)))
      files.push(...r.logs.map(task.unmirrored))
    }
    this.mirror!.follow(dirs, files)
  }

  /** before it stops: the merges on their way finish (engine.drain) */
  drain() {
    return this.engine.drain()
  }

  stop() {
    this.guests?.stop()
    for (const box of this.pilotSandboxes.values()) void box.close()
    this.peers?.stop()
    this.mirror?.stop()
    this.timers.forEach(clearInterval)
    this.agents.stop()
    this.engine.stop()
    this.retries.stop()
  }

  /* ---------- unread ---------- */

  /** a coordinator's chat may have something new: it shows unread, and a new message buzzes where its place's Notify is
   *  All (app.ts asks shared/alerts.ts notifies); a card about a task does not, the task's own alert says it. A task's
   *  chat counts for nothing here: its row shows its status, and its alerts follow no Notify */
  private fresh(key: string) {
    if (key.includes('/')) return
    const n = this.chats.newest(key)
    if (!n || !this.unread.saw(key, n.at)) return
    this.emit('snapshot')
    // what the first look after a restart finds came before
    if (n.at < this.born || n.card) return
    this.alert({ id: randomUUID(), from: 'Shepherdr', title: clip(this.chatName(key), TITLE_MAX), body: clip(n.text || 'New message', BODY_MAX), go: { place: key }, message: true })
  }

  /* ---------- names ---------- */

  chatName(key: string) {
    if (key.includes('/')) {
      const [id, role] = key.split('/')
      return `${id} ${role.toLowerCase()}`
    }
    return this.placeList().find((p) => p.chat === key)?.name ?? key
  }

  /** another machine's alert about its coordinator says the name the human gave the place: that machine knows only its own */
  private renamed(a: Alert): Alert {
    const name = !a.go.task && this.places.names[a.go.place]
    const was = name && this.peers?.owner(a.go.place)?.snap?.places.find((p) => p.id === a.go.place)?.name
    return was && a.title.startsWith(was) ? { ...a, title: clip(name + a.title.slice(was.length), TITLE_MAX) } : a
  }

  private placeList(): Place[] {
    return this.listed().places
  }

  /** every space and every machine, as the sidebar shows them: this machine's, then the others' as they last showed
   *  themselves (just after a start, while they connect, as before it), the names the human gave them, in their order */
  private listed(): { places: Place[]; machines: Machine[]; sections: Section[] } {
    const ts = this.engine.tasks
    const status = (ids: string[], coord: string[]): Place['status'] => {
      const mine = ts.filter((t) => ids.includes(t.project) && !t.archived).map((t) => this.engine.statusOf(t))
      if (mine.includes('need') || ids.some((id) => this.asks()[id])) return 'need'
      if (mine.includes('ready')) return 'ready'
      if (mine.includes('work') || mine.includes('merging') || coord.some((k) => this.agents.status(k) === 'working')) return 'work'
      return 'idle'
    }
    const peers = this.peers?.list() ?? []
    const up = this.agents.reachable
    const machines: Machine[] = [{ id: placeId.machine(), machine: HOST, name: NAME, status: up ? 'idle' : 'off', unreachableSince: up ? undefined : clock(this.agents.lastReach), health: this.healthView(), herdrDown: up ? undefined : clock(this.agents.lastReach) }]
    const places: Place[] = this.places.shown().map(({ id, name, space }) => ({
      id,
      name,
      machine: HOST,
      ...(space ? {} : { home: true }),
      // what its lists show: a home space its machine's, the main machine's every machine's
      level: space ? 2 : peers.length ? 0 : 1,
      status: space ? status([id], [id]) : status(this.places.spaces.map((p) => placeId.space(p.name)), [id]),
      mode: this.places.mode(id),
      // its coordinator sleeps: stopped, its chat and history kept, until you write to it or choose Wake
      ...(this.sleep.isAsleep(id) ? { asleep: true } : {}),
      chat: id,
      ...(space ? { githubRemote: !!space.github } : {}),
      // herdr gone: this machine's chats say so plainly
      ...(up ? {} : { herdrDown: clock(this.agents.lastReach) }),
    }))
    for (const l of peers) {
      const m = l.snap?.machines?.find((x) => x.machine === l.rec.machine) ?? { id: placeId.machine(l.rec.machine), machine: l.rec.machine, name: l.rec.machine, status: 'idle' as const }
      const away = !l.reachable ? (l.connecting ? { connecting: true } : { status: 'off' as const, unreachableSince: clock(l.down ?? l.rec.lastSeen) }) : {}
      machines.push({ ...m, ...away })
      // a machine never reached yet still has its home space, to come back to
      const theirs = l.snap?.places ?? [{ id: placeId.home(l.rec.machine), name: 'home', machine: l.rec.machine, home: true, level: 1 as const, status: 'off' as const, mode: 'regular' as const, chat: placeId.home(l.rec.machine) }]
      for (const p of theirs) places.push({ ...p, mode: asMode(p.mode) ?? 'regular', ...(p.home ? { level: 1 as const } : {}), ...away })
    }
    // the names the human gave them: a space's by the space rules (another on its machine with it keeps its own)
    for (const m of machines) {
      if (this.places.names[m.id]) m.name = this.places.names[m.id]
      if (this.places.emojis[m.id]) m.emoji = this.places.emojis[m.id]
      else delete m.emoji
    }
    for (const p of places) {
      const want = this.places.names[p.id] && slugify(this.places.names[p.id])
      if (want && !places.some((x) => x !== p && x.machine === p.machine && x.name === want)) p.name = want
    }
    return sortPlaces(places, machines, this.places.order, this.places.sections)
  }

  /** another machine's task, as it last showed itself, for a task queued after it */
  private peerTask(machine: string, id: string) {
    const l = this.peers?.list().find((x) => x.rec.machine.toLowerCase() === machine.toLowerCase())
    if (!l) return 'unknown' as const
    if (!l.reachable) return 'away' as const
    return l.snap?.tasks.find((t) => t.id.toUpperCase() === id.toUpperCase() && t.place.startsWith(`p:${l.rec.machine}:`))
  }

  /** open coordinator questions by place: a choice card not answered yet, or the CLI's own menu (a permission) it waits on */
  asks(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const p of [placeId.home(), ...this.places.spaces.map((x) => placeId.space(x.name))]) {
      const open = this.chats.log(p).posted.find((x) => x.question && x.question.id.startsWith('ask:') && x.question.sent === undefined && this.chats.log(p).answers[x.question.id] === undefined)
      if (open) out[p] = open.question!.id
      else if (this.agents.status(p) === 'blocked') out[p] = 'blocked'
    }
    return out
  }

  /** Read original chats only: forwarded cards must never multiply requests. */
  private attentionRequests(): Record<string, string[]> {
    const out: Record<string, string[]> = {}
    for (const p of [placeId.home(), ...this.places.spaces.map((x) => placeId.space(x.name))]) {
      const log = this.chats.log(p)
      out[p] = coordinatorRequestIds(log.posted, log.answers, openCards(this.chats.chat(p)).map((m) => m.question.id), this.agents.status(p) === 'blocked')
    }
    for (const t of this.engine.tasks.filter((t) => !t.archived && this.engine.statusOf(t) === 'need')) {
      const key = `${t.id}/Agent`
      const ids = openCards(this.chats.chat(key)).map((m) => m.question.id)
      // Plain questions and permission menus without a card still require one response.
      out[key] = ids.length ? ids : ['attention']
    }
    return out
  }

  /** the Everywhere defaults, for the other machines (they keep a copy) */
  everywhere() {
    return this.settings.everywhere()
  }

  /* ---------- reading ---------- */

  snapshot(): Snapshot {
    const { places, machines, sections } = this.listed()
    const peers = this.peers?.list() ?? []
    const automations: Snapshot['automations'] = Object.fromEntries(places.map((p) => [p.id, this.automations.view(p.id, this.settings.zone())]))
    const asks = this.asks()
    const attentionRequests = this.attentionRequests()
    for (const l of peers) {
      Object.assign(automations, l.snap?.automations ?? {})
      Object.assign(asks, l.snap?.asks ?? {})
      Object.assign(attentionRequests, l.snap?.attentionRequests ?? {})
    }
    return this.withSecrets({
      name: 'Shepherdr',
      host: HOST,
      places,
      machines,
      tasks: [
        ...this.engine.tasks
          .filter((t) => this.places.space(t.project))
          .map((t) => ({ ...this.engine.view(t), share: this.shares.summary(t.id), ...(this.browsers && !ended(t) ? { browser: t.stopped ? STOPPED : this.browsers.status() } : {}) })),
        ...peers.flatMap((l) => l.snap?.tasks ?? []),
      ],
      automations,
      artifacts: [...Object.values(this.artifacts.list).map((a) => this.artifactView(a)), ...peers.flatMap((l) => l.snap?.artifacts ?? [])].sort((a, b) => b.at - a.at),
      asks,
      attentionRequests,
      last: Object.assign({}, ...peers.map((l) => l.snap?.last ?? {}), this.unread.last),
      read: this.unread.read,
      sections,
      settings: this.settings.sections(
        this.devices(),
        [
          { name: NAME, state: `${BOX ? `Run from the main machine over SSH (${BOX.target})` : 'Main'} · ${this.agents.reachable ? 'reachable' : 'herdr not answering'}` },
          ...(this.peers?.rows() ?? []),
        ],
        pluginSection(),
        HOST,
        ['~', ...this.places.spaces.map((p) => p.name)],
        NAME,
        (id) => this.heartbeats.read(id, this.roleOf(id)),
        this.pushWarnings(),
      ).map((section) => this.pilotSection(section)).concat(this.places.spaces.map((p) => {
        const id = placeId.space(p.name)
        this.engine.taskIds.ensure(id, p.key)
        const seq = this.engine.taskIds.get(id)
        return taskIdsSection(id, HOST, seq.prefix, seq.last + 1)
      })).concat(this.places.spaces.map((p) => repositorySection(placeId.space(p.name), HOST, p.base))).concat(peers.flatMap((l) => (l.snap?.settings ?? []).filter((x) => x.machine === l.rec.machine))),
      user: this.user,
    })
  }

  /** each level's Secrets page, after its other pages: the names kept there, never a value. The main machine's
   *  snapshot has them for every machine (the vault is its own); a worker's has none */
  private withSecrets(s: Snapshot): Snapshot {
    return BOX ? s : { ...s, settings: secretPages(s.settings, this.vault.names()) }
  }

  chatStatus(key: string): string {
    return this.agents.status(key)
  }

  chat(key: string): Chat | undefined {
    if (this.peers?.owner(key)) return this.peers.chat(key)
    const c = this.chats.chat(key)
    const withModel = { ...c, restart: this.restartHintOf(key), model: this.modelInfo(key, c) }
    return key.includes('/') ? withModel : this.withAsks(withModel)
  }

  /** what the model button beside the message box shows: the CLI's own observation, the models it may change to, and
   *  why it cannot change now. Settings and a pending pick never fill in a missing observation. */
  private modelInfo(key: string, c: Chat): ChatModel {
    const r = this.agents.record(key)
    const kind = r?.kind ?? 'claude'
    const t = key.includes('/') ? this.engine.task(key.split('/')[0]) : undefined
    const asleep = key.includes('/') ? !!t && this.sleep.taskAsleep(t.project, key) : this.places.asleep(key)
    const stopped = !r || !this.agents.info(key) || !!r.finished || this.agents.status(key) === 'gone'
    const running = !stopped && !asleep && !(t && (ended(t) || t.archived || t.stopped))
    const runtime = c.agent?.runtime
    const observed = runtime?.modelLabel ?? runtimeModel(runtime)
    const id = findModel(kind, runtimeModel(runtime))?.id
    const unavailable = this.modelUnavailable(key, t, r, running)
    return {
      label: observed ?? 'Not reported',
      ...(id ? { id } : {}),
      ...(observed && !running ? { lastUsed: true } : {}),
      cli: CLI_NAME[kind] ?? kind,
      ...(runtime?.effort ? { effort: runtime.effort } : {}),
      ...(r ? { runtime: runtimeToken(r) } : {}),
      choices: modelChoices(kind, id),
      ...(unavailable ? { unavailable } : {}),
    }
  }

  /** why this chat cannot change its model now, in the human's words: its agent must be running and ready, and no turn,
   *  prompt or waiting message may be cut. Nothing when it can. */
  private modelUnavailable(key: string, t = key.includes('/') ? this.engine.task(key.split('/')[0]) : undefined, r = this.agents.record(key), running?: boolean): string | undefined {
    if (!r) return 'Its agent was never started here.'
    if (key.includes('/') && !t) return 'No such task.'
    if (key.includes('/') && !key.endsWith('/Agent')) return 'Only a task agent changes its model here.'
    if (t) {
      if (ended(t)) return `${t.id} is done.`
      if (t.archived || t.stopped) return 'Its agent is stopped.'
      if (this.sleep.taskAsleep(t.project, key)) return 'Its agent is asleep.'
      if (!t.worktree) return "Its agent hasn't started yet."
    } else {
      if (this.places.mode(key) === 'autopilot') return 'Autopilot coordinators change model in Settings.'
      if (this.places.asleep(key)) return 'Its coordinator is asleep.'
    }
    const live = running ?? (!!this.agents.info(key) && !r.finished && this.agents.status(key) !== 'gone')
    if (!live) return "Its agent isn't running."
    const st = this.agents.status(key)
    if (st === 'working') return "It's working: try again when it's idle."
    if (st === 'blocked') return "It's waiting on you: answer it first."
    if (this.agents.busy(key)) return "It's starting or stopping."
    if (this.agents.waiting(key).length) return 'A message is waiting to go in: try again after it.'
    if (!modelChoices(r.kind).length) return "Its CLI hasn't named its models yet."
    return undefined
  }

  async history(key: string, before: string): Promise<ChatHistoryPage> {
    const peer = this.peers?.owner(key)
    if (peer) {
      if (!peer.reachable) return { generation: '', messages: [], error: `Can't reach ${peer.rec.machine} right now.` }
      return this.onPeer(peer, `/api/chat-history?${new URLSearchParams({ chat: key, before })}`)
    }
    if (!this.agents.record(key)) return { generation: '', messages: [], reset: true }
    return this.chats.older(key, before)
  }

  /** a needs-you card in a space's chat carries what its task asks, to answer there as in the task's own chat: its
   *  question cards as they stand there, or the agent's plain question and a reply box. What it asked is kept on the
   *  card once seen, so it still shows how it was answered */
  private withAsks(c: Chat): Chat {
    const l = this.chats.log(c.key)
    const latest = new Map<string, string>()
    for (const p of l.posted) if (p.card?.task) latest.set(p.card.task, p.card.id)
    const chats = new Map<string, Chat>()
    const chatOf = (key: string) => chats.get(key) ?? chats.set(key, this.chats.chat(key)).get(key)!
    const shown = new Map<string, CardAsk>()
    let saved = false
    for (const p of l.posted) {
      const card = p.card
      if (!card?.task) continue
      const t = this.engine.task(card.task)
      const last = latest.get(card.task) === card.id && card.status === 'need'
      if (!t || (!card.ask && !last)) continue
      const key = `${t.id}/Agent`
      const waits = last && this.engine.statusOf(t) === 'need'
      const tc = chatOf(key)
      const open = waits ? openCards(tc) : []
      // what it asks now, once seen: a question card that came while it waits, or its plain question
      if (open.length && open.some((m) => !card.ask?.questions?.some((q) => q.id === m.question.id)) && (!card.ask || !this.askOf(card.ask, tc, false).open)) {
        card.ask = { chat: key, questions: open.map((m) => m.question) }
        saved = true
      } else if (waits && !card.ask && !open.length && this.agents.status(key) !== 'blocked' && !/^needs you: (?:Went wrong|Signed out)/.test(card.text)) {
        const r = lastReply(tc)
        if (r?.text) {
          card.ask = { chat: key, reply: { id: r.id, text: r.text } }
          saved = true
        }
      }
      if (card.ask) shown.set(card.id, this.askOf(card.ask, tc, waits, t.id))
    }
    if (saved) this.chats.saveLog(c.key)
    if (!shown.size) return c
    return { ...c, messages: c.messages.map((m) => (m.card && shown.has(m.card.id) ? { ...m, card: { ...m.card, ask: shown.get(m.card.id) } } : m)) }
  }

  /** a needs-you card's ask as it stands now in its task's chat: each question as it is there (a terminal's menu is
   *  gone once answered), whether it still takes an answer, and where it was answered */
  private askOf(ask: CardAsk, tc: Chat, waits: boolean, task = ask.chat.split('/')[0]): CardAsk {
    const link = (label: string) => ({ label, chat: ask.chat, name: `${task} chat` })
    if (ask.reply) {
      const at = tc.messages.findIndex((m) => m.id === ask.reply!.id)
      const yours = at >= 0 ? tc.messages.slice(at + 1).find((m) => m.who === 'you' && !m.waiting && (m.text || m.file)) : undefined
      const answered = ask.answered ?? (yours ? { where: 'task' as const, text: yours.text ?? yours.file?.name } : !waits ? { where: 'task' as const } : undefined)
      return { ...ask, answered, open: !answered && waits }
    }
    const live = new Map(tc.messages.flatMap((m) => (m.question ? [[m.question.id, m.question] as const] : [])))
    const open = new Set(openCards(tc).map((m) => m.question.id))
    const qs = (ask.questions ?? []).map((q) => live.get(q.id) ?? { ...q, sent: -1, said: ask.answered?.text })
    const settled = qs.every((q) => q.sent !== undefined)
    const where = ask.answered?.where ?? (qs.some((q) => q.via === 'terminal') ? 'terminal' : 'task')
    const label = where === 'space' ? 'Answered here ·' : where === 'terminal' ? 'Answered in the terminal ·' : 'Answered in'
    const questions = qs.map((q): Question => {
      if (q.sent === undefined && !open.has(q.id)) return { ...q, sent: -1, elsewhere: link('No longer waits ·') }
      // the words it was answered with show on the card; the message that said them is in the task's chat
      return q.sent === undefined ? q : { ...q, via: undefined, elsewhere: link(q.sent === QUESTION_DISMISSED ? dismissedLabel(where) : label) }
    })
    return { ...ask, questions, answered: settled ? { where, text: ask.answered?.text } : undefined, open: !settled && questions.some((q) => q.sent === undefined) }
  }

  /** dismissed on a needs-you card in its space's chat: that copy says the dismissal happened here */
  private dismissedHere(space: string, key: string) {
    const p = this.chats.log(space).posted.findLast((x) => x.card?.ask?.chat === key)
    if (!p?.card?.ask) return
    p.card.ask.answered = { where: 'space' }
    this.chats.saveLog(space)
  }

  /** answered on a needs-you card in its space's chat: the card says so, and the space's coordinator hears the human
   *  answered it, so it doesn't answer it too */
  private answeredHere(space: string, key: string, title: string, text: string) {
    const l = this.chats.log(space)
    const p = l.posted.findLast((x) => x.card?.ask?.chat === key)
    if (p?.card?.ask) {
      p.card.ask.answered = { where: 'space', text }
      this.chats.saveLog(space)
    }
    const task = key.split('/')[0]
    const words = `The human answered ${task}'s question from its card in this chat (“${excerpt(title, 120)}”: ${excerpt(text, 200)}). It went to ${task}'s agent as their answer: don't answer it too. Nothing else to say: reply with only <no-reply>answered by the human</no-reply>.`
    // an automatic task update, not your words to the coordinator: a sleeping one hears nothing, nothing is kept for it
    if (this.sleep.mayTake(space)) this.agents.send(space, hidden(words, 'news', { task, event: 'answered' })).catch(() => undefined)
    this.emit('chat', space)
  }

  private replies = new Set<string>()

  /** a reply to a plain question from its needs-you card: once, though two screens show it, and the card says
   *  answered only once it went to the agent */
  private async replyHere(space: string, a: Extract<Action, { type: 'send' }>) {
    if (!a.reply || this.replies.has(a.chat) || !this.askOpen(space, a.chat, a.reply)) return { ok: false, error: 'This card is answered already.' }
    this.replies.add(a.chat)
    try {
      const r = await this.send(a.chat, this.replying(a.chat, a.text, a.reply), a.attachments ?? [], false, a.cid)
      this.chats.repliedFrom(a.chat, a.reply, space)
      this.answeredHere(space, a.chat, this.chats.chat(a.chat).messages.find((m) => m.id === a.reply)?.text ?? 'its question', a.text)
      return r
    } finally {
      this.replies.delete(a.chat)
    }
  }

  /** does the needs-you card for this task's chat still take an answer */
  private askOpen(space: string, key: string, reply?: string) {
    const card = this.chats.log(space).posted.findLast((p) => p.card?.task && `${p.card.task}/Agent` === key)?.card
    const t = this.engine.task(key.slice(0, -'/Agent'.length))
    return !!card?.ask && !!t && (!reply || card.ask.reply?.id === reply) && this.askOf(card.ask, this.chats.chat(key), card.status === 'need' && this.engine.statusOf(t) === 'need').open
  }

  /** the space a needs-you card's answer came from, when that is the task's own space */
  private spaceOf(key: string, space?: string) {
    return space && key.endsWith('/Agent') && this.engine.task(key.slice(0, -'/Agent'.length))?.project === space ? space : undefined
  }

  /* ---------- artifacts ---------- */

  private artifactView(a: ArtifactRec): Artifact {
    const last = this.artifacts.latest(a)
    return {
      id: a.id,
      title: a.title,
      place: a.place,
      at: last.at,
      v: last.n,
      when: age(last.at),
      by: last.by,
      keeper: this.chatName(this.keeperOf(a)),
      thumb: a.thumb,
      chats: [...new Set(a.versions.flatMap((v) => (v.chat ? [v.chat] : [])))],
      versions: [...a.versions].reverse().map((v) => ({ n: v.n, when: age(v.at), by: v.by, note: v.note, html: v.html, what: v.html === v.n ? undefined : v.data === v.n ? ('data' as const) : ('title' as const) })),
    }
  }

  /** who hears from an artifact: the agent that made its latest version, while it has a task to come back to; its
   *  place's coordinator after that (or when it came from a terminal) */
  private keeperOf(a: ArtifactRec) {
    const chat = this.artifacts.latest(a).chat
    if (!chat) return a.place
    if (!chat.includes('/')) return chat
    const t = this.engine.task(chat.split('/')[0])
    return t && !ended(t) ? chat : a.place
  }

  /** the machine an artifact lives on, when it is not this one */
  private artifactPeer(id: string) {
    if (this.artifacts.get(id)) return undefined
    return this.peers?.list().find((l) => l.snap?.artifacts?.some((x) => x.id === id))
  }

  async artifact(id: string, v?: number): Promise<{ html: string; data?: unknown; sent?: string } | undefined> {
    const peer = this.artifactPeer(id)
    if (peer) {
      const r = await this.peers!.fetch(peer, `/api/artifacts/${encodeURIComponent(id)}/raw${v ? `?v=${v}` : ''}`).catch(() => null)
      return r?.ok ? ((await r.json()) as { html: string; data?: unknown; sent?: string }) : undefined
    }
    const a = this.artifacts.get(id)
    const html = a && this.artifacts.html(a, v)
    return html ? { html, data: this.artifacts.data(a, v), sent: this.artifacts.sentFor(a, v) } : undefined
  }

  async artifactThumb(id: string, dark: boolean): Promise<Blob | null> {
    const peer = this.artifactPeer(id)
    if (peer) {
      const r = await this.peers!.fetch(peer, `/api/artifacts/${encodeURIComponent(id)}/thumb${dark ? '?dark=1' : ''}`).catch(() => null)
      return r?.ok ? r.blob() : null
    }
    const a = this.artifacts.get(id)
    const f = a?.thumb ? Bun.file(this.artifacts.thumbFile(a.id, dark)) : null
    return f && (await f.exists()) ? f : null
  }

  watch(chats: string[], terms: string[]) {
    this.peers?.watch(chats, terms[0] ?? null)
    if (this.peers) {
      chats = chats.filter((k) => !this.peers!.owner(k))
      terms = terms.filter((k) => !this.peers!.owner(k))
    }
    this.watched = chats
    this.terms = terms
    this.agents.watchTerminals(terms)
    for (const k of terms) this.agents.screen(k).then((s) => this.emit('terminal', k, s))
    for (const k of chats) this.agents.discoverLog(k)
  }

  private async pollChats() {
    for (const k of new Set([...this.watched, ...Object.keys(this.agents.records).filter((k) => !['gone', 'working'].includes(this.agents.status(k)))])) {
      // pull first: the reply's read goes by the turn the log shows now
      const pulled = this.chats.pull(k)
      const menu = await this.chats.readMenu(k).catch(() => false)
      const reply = await this.chats.readReply(k).catch(() => false)
      // what runs in the background shows live too, though its agent writes nothing meanwhile
      const jobs = this.chats.jobsChanged(k)
      if (pulled || menu || reply || jobs) this.emit('chat', k)
    }
    // replies a voice call reads out
    for (const [k, fns] of this.replyFns) {
      if (!fns.size) continue
      this.chats.pull(k)
      const last = this.chats.lastReply(k)
      if (last && last !== this.lastAgentMsg.get(k)) {
        if (this.lastAgentMsg.has(k)) fns.forEach((f) => f(excerpt(last, 600)))
        this.lastAgentMsg.set(k, last)
      }
    }
  }

  async upload(chat: string, name: string, data: Uint8Array) {
    // a file lands on the machine of the agent it is for
    const peer = this.peers?.owner(chat)
    if (peer) {
      const body = new FormData()
      body.append('chat', chat)
      body.append('file', new File([new Uint8Array(data)], name))
      const r = await this.peers!.fetch(peer, '/api/upload', { method: 'POST', body })
      return ((await r.json()) as { path: string }).path
    }
    // on the machine of the agent it is for: there it reads it
    const dir = join(boxDir(), 'inbox', chatDir(chat))
    task.mkdirSync(dir, { recursive: true })
    const safe = name.replace(/[^a-zA-Z0-9_. -]+/g, '_').slice(0, 120) || 'file'
    // its own path even next to a file of the same name: a reaction names the file by it
    const f = join(dir, `${Date.now().toString(36)}${randomUUID().slice(0, 4)}-${safe}`)
    task.writeFileSync(f, data)
    return f
  }

  async attachment(chat: string, path: string) {
    // only a file attached in this chat, or uploaded for it and still waiting in the message box, and only from the
    // inbox: a path that leads anywhere else is refused
    const c = this.chat(chat)
    if (!c) return null
    const sent = c.messages.some((m) => m.file?.path === path)
    const peer = this.peers?.owner(chat)
    if (peer) {
      const r = await this.peers!.fetch(peer, `/api/file?chat=${encodeURIComponent(chat)}&path=${encodeURIComponent(path)}`).catch(() => null)
      return r?.ok ? r.blob() : null
    }
    try {
      const inbox = task.realpathSync(join(boxDir(), 'inbox'))
      const real = task.realpathSync(path.replace(/^~(?=\/)/, boxHome()))
      // a file sent before this machine was run from the main one is still in its own install's inbox
      const old = () => {
        try {
          return BOX ? real.startsWith(task.realpathSync(join(boxHome(), '.shepherdr', 'inbox')) + sep) : false
        } catch {
          return false
        }
      }
      const ok = sent ? real.startsWith(inbox + sep) || old() : dirname(real) === join(inbox, chatDir(chat))
      if (!ok || !task.statSync(real).isFile()) return null
      return BOX ? new Blob([new Uint8Array(task.readFileSync(real))], { type: fileType(real).type }) : Bun.file(real)
    } catch {
      return null
    }
  }

  /* ---------- a chat's activity: a turn's steps, a step's output, a background job ---------- */

  async activity(ask: ActivityAsk): Promise<ActivityAnswer> {
    const peer = this.peers?.owner(ask.chat)
    if (peer) {
      if (!peer.reachable) return { error: `Can't reach ${peer.rec.machine} right now.` }
      return this.onPeer(peer, `/api/activity?${new URLSearchParams({ chat: ask.chat, what: ask.what, id: ask.id })}`)
    }
    if (!this.agents.record(ask.chat)) return { error: 'No such chat.' }
    return this.chats.activity(ask)
  }

  /* ---------- a task's worktree, for its side panel ---------- */

  /** what PR a task has, asked of gh: kept a little while, so a panel open on many screens asks GitHub once */
  private prs = new Map<string, { at: number; v: Promise<unknown> }>()

  async worktree(ask: WorktreeAsk): Promise<unknown> {
    if (!has('worktree')) throw new Error('The worktree plugin is off.')
    const peer = this.peers?.owner(ask.task)
    if (peer) {
      if (!peer.reachable) throw new Error(`Can't reach ${peer.rec.machine} right now.`)
      const q = new URLSearchParams({ task: ask.task, what: ask.what, ...('path' in ask ? { path: ask.path } : {}) })
      return this.onPeer(peer, `/api/worktree?${q}`)
    }
    const t = this.engine.tasks.find((x) => x.id === ask.task && this.places.space(x.project))
    if (!t) throw new Error(`No task ${ask.task}.`)
    if (!t.worktree || !task.existsSync(t.worktree)) throw new Error(ended(t) ? `${t.id} is Done (${t.closed ? 'nothing to merge' : 'merged'}): its worktree was put away.` : `${t.id} has no worktree yet.`)
    const base = t.base ?? this.places.space(t.project)!.base
    if (ask.what === 'files') return listFiles(t.worktree)
    if (ask.what === 'file') return readFile(t.worktree, ask.path)
    if (ask.what === 'diff') return diffFiles(t.worktree, base)
    if (ask.what === 'patch') return diffPatch(t.worktree, base, ask.path)
    const had = this.prs.get(t.id)
    if (had && Date.now() - had.at < 30_000) return had.v
    const v = pullRequest(t.worktree, t.branch ?? '')
    for (const [k, x] of this.prs) if (Date.now() - x.at > 300_000) this.prs.delete(k)
    this.prs.set(t.id, { at: Date.now(), v })
    return v
  }

  /* ---------- a space's own side panel: its folder and its browser ---------- */

  /** a space's folder on the machine that runs it: the repo it was added as, or the home folder for a home space */
  private spaceRoot(id: string) {
    if (id === placeId.home()) return boxHome()
    return this.places.space(id)?.path
  }

  /** a space's own folder, read only, for the space panel: its files and a file, by a task worktree's own rules (git
   *  lists it there and it really lies inside the folder: no `..`, no absolute path, no link leading out). A space on
   *  another machine answers over the peer link, never by reading that machine's disk here. */
  async spaceFiles(ask: SpaceFilesAsk): Promise<unknown> {
    if (!has('worktree')) throw new Error('The worktree plugin is off.')
    const peer = this.peerFor(placeId.machineOf(ask.space))
    if (peer) {
      const q = new URLSearchParams({ space: ask.space, what: ask.what, ...('path' in ask ? { path: ask.path } : {}) })
      return this.onPeer(peer, `/api/space-files?${q}`)
    }
    const root = this.spaceRoot(ask.space)
    if (!root || !task.existsSync(root)) throw new Error(`No space ${ask.space} here.`)
    return ask.what === 'files' ? spaceTree(root, 'files') : spaceTree(root, 'file', ask.path)
  }

  /** a space's own browser: its own session and profile, on the machine that runs the space, never a task's */
  browserSpace(space: string, out: BrowserClient): BrowserBridge {
    let peer: ReturnType<LiveSource['peerFor']> = null
    try {
      peer = this.peerFor(placeId.machineOf(space))
    } catch (e) {
      out.send(JSON.stringify({ type: 'error', gone: true, message: (e as Error).message }))
      out.close()
      return { message() {}, end() {} }
    }
    if (peer) {
      const url = new URL(`${peer.rec.url}/api/browser?space=${encodeURIComponent(space)}`)
      url.protocol = url.protocol.replace('http', 'ws')
      const ws = new WebSocket(url)
      const early: string[] = []
      ws.onopen = () => early.splice(0).forEach((m) => ws.send(m))
      ws.onmessage = (e) => {
        const d = String(e.data)
        if (d.length < 20_000 || (out.buffered?.() ?? 0) < 2_000_000) out.send(d)
      }
      ws.onclose = () => out.close()
      return { message: (m) => (ws.readyState === WebSocket.OPEN ? ws.send(m) : early.push(m)), end: () => ws.close() }
    }
    if (!this.browsers || !this.places.find(space)) {
      out.send(JSON.stringify({ type: 'error', gone: true, message: !this.browsers ? 'The browser is not in the plugin list.' : 'No such space here.' }))
      out.close()
      return { message() {}, end() {} }
    }
    return this.browsers.attach(spaceSession(space), out)
  }

  /** the localhost servers the machine that runs the space listens on, for its Servers list: read only */
  async portsSpace(space: string): Promise<PortServer[]> {
    const peer = this.peerFor(placeId.machineOf(space))
    if (peer) {
      const b = await this.onPeer<{ ports: PortServer[] }>(peer, `/api/ports?${new URLSearchParams({ space })}`)
      return b.ports ?? []
    }
    const root = this.spaceRoot(space)
    if (!root || !task.existsSync(root)) throw new Error(`No space ${space} here.`)
    return this.listeners(root)
  }

  /** this user's loopback listeners on the machine this server is for: its own /proc here, or the other machine's over
   *  SSH (a worker reads it, not the main machine's) */
  private async listeners(worktree?: string): Promise<PortServer[]> {
    if (!BOX) return readPorts({ worktree })
    const r = await onBox(['perl', '-e', REMOTE_PROC], { timeoutMs: 20_000 })
    if (r.code) return []
    const { listeners, owners } = parseRemotePorts(r.out)
    return portsFrom(listeners, { worktree, owners })
  }

  /* ---------- the localhost servers a task's machine listens on, for its browser panel ---------- */

  /**
   * A task's own machine answers: its loopback listeners, read-only from /proc (server/live/ports.ts). A task on another
   * machine asks that machine, over the link it already has. Nothing is kept between calls.
   */
  async ports(task: string): Promise<PortServer[]> {
    const peer = this.peers?.owner(task)
    if (peer) {
      if (!peer.reachable) throw new Error(`Can't reach ${peer.rec.machine} right now.`)
      const b = await this.onPeer<{ ports: PortServer[] }>(peer, `/api/ports?${new URLSearchParams({ task })}`)
      return b.ports ?? []
    }
    const t = this.engine.tasks.find((x) => x.id === task && this.places.space(x.project))
    if (!t) throw new Error(`No task ${task}.`)
    return this.listeners(t.worktree)
  }

  /* ---------- adding spaces ---------- */

  /** a repo becomes a space: its own herdr space, with its coordinator in it */
  private async addAsSpace(path: string, name?: string) {
    const pr = await this.places.add(path, name)
    this.coordinator(placeId.space(pr.name)).catch(() => undefined)
    this.emit('snapshot')
    return pr
  }

  /**
   * Shepherdr forgets a space, as `shepherdr space remove` and the sidebar's menu do: nothing on disk changes. Its
   * coordinator closes; its tasks, chat and mode are kept and come back if it is added again. Refused while one of its
   * tasks is working: pause or finish it first. A home space is never removed, nor a machine's last space.
   */
  private async removeSpace(name: string) {
    if (this.places.find(name)?.id === placeId.home()) throw new Error(`${name} is ${NAME}'s home space: it can be renamed, not removed.`)
    const pr = this.places.byName(name)
    if (!pr) throw new Error(`No space called ${name}`)
    if (this.places.shown().length < 2) throw new Error(`${name} is the last space on ${NAME}: a machine always keeps one.`)
    const id = placeId.space(pr.name)
    const working = this.engine.tasks.filter((t) => t.project === id && !t.archived && this.engine.statusOf(t) === 'work').map((t) => t.id)
    if (working.length > 1) throw new Error(`${working.slice(0, -1).join(', ')} and ${working.at(-1)} are still working: pause or finish them first.`)
    if (working.length) throw new Error(`${working[0]} is still working: pause or finish it first.`)
    this.places.remove(pr.name)
    // an exchange waiting for it fails, and never falls back to another coordinator
    this.exchange.spaceGone(id)
    await this.agents.finish(id)
    this.emit('snapshot')
    return pr
  }

  /**
   * A space's folder moved, as `shepherdr space move` does: the same space, name, tasks and chat, its coordinator in
   * the repository at `path` from now on. Treated as a switch to another CLI (a folder change is one for the agent):
   * refused while a task is open or a worktree of its own still holds work, the leaving coordinator asked for a handoff
   * note, the new one started fresh with it rather than a second coordinator beside the old, and a card in the chat
   * says "Moved to …". Nothing is written until that coordinator is up: a start that fails puts the old coordinator
   * back, in the folder it was in.
   *
   * `requester` is the chat that ran the command: the space's own coordinator can't be asked for a note while it runs
   * it (the command would wait on its own turn), so that case is refused and another chat, or the human, does it.
   */
  private async changeFolder(name: string, path: string, requester?: string) {
    const shown = this.places.find(name)?.name ?? name
    const { space: p, top } = await this.places.folderFor(name, path)
    const id = placeId.space(p.name)
    if (this.places.mode(id) === 'autopilot') throw new Error(`${shown} is on Autopilot: turn it off before moving its folder.`)
    if (requester === id)
      throw new Error(
        `${shown}'s own coordinator can't move its folder: it has to write a handoff note before it is replaced, and can't while it runs this command. Ask for it in another chat (the home space's, say), or run it yourself in a terminal.`,
      )
    // a folder decides where every task works: nothing of theirs may be in flight, or kept in the old folder, while it changes
    this.moveCheck(id, shown)
    const others = await this.spaceOthers(shown, p.name)
    if (others) throw new Error(others)
    // one handover at a time: a coordinator being switched to another CLI must be back before its folder changes
    const handing = this.handingOver.get(id)
    if (handing === 'switch') throw new Error(`${shown}'s coordinator is being switched to another CLI: move its folder once that is done.`)
    if (handing) throw new Error(`${shown} is being handed over already: its coordinator is starting again.`)
    this.handingOver.set(id, 'move')
    try {
      return await this.moveFolder(shown, p, top, id)
    } finally {
      this.handingOver.delete(id)
    }
  }

  /**
   * The note, checks and launch of a space's folder move, from the leaving coordinator's note to its replacement in the
   * new folder (changeFolder holds the handover meanwhile): a task that starts while the note is written stops it, and
   * nothing is written until the new coordinator is live.
   */
  private async moveFolder(shown: string, p: Space, top: string, id: string) {
    const note = (await this.coordinatorNote(id, tilde(top)))?.text
    // a task may have started while its coordinator wrote the note: look again before anything moves
    this.moveCheck(id, shown)
    const othersNow = await this.spaceOthers(shown, p.name)
    if (othersNow) throw new Error(othersNow)
    const next = await this.places.fieldsFor(p, top)
    const rec = this.agents.record(id)
    const as: Harness | undefined = rec ? { kind: rec.kind, model: rec.model, effort: rec.effort } : undefined
    // the record as it was, to put back if the new coordinator doesn't come up: its session goes with it
    const was = rec ? { ...rec, logs: [...rec.logs] } : undefined
    // from here to its new coordinator, no other launch may slip in: one would run it in the old folder
    this.moving.add(id)
    try {
      try {
        // the old coordinator goes first: a folder change never leaves two of them (the second one is what went wrong)
        await this.agents.finish(id)
        if (this.agents.info(id)) throw new Error('its coordinator is still running in the old folder')
        await this.closeCoordinatorSpace(p.name)
        const live = await this.coordinator(id, {
          as,
          fresh: true,
          path: top,
          move: true,
          first: hidden(
            movedLine({ from: tilde(p.path), to: tilde(top), note, chat: recentChat(this.chats.chat(id).messages, rec?.kind ? (CLI_NAME[rec.kind] ?? rec.kind) : 'Its coordinator', note) }),
            'move',
          ),
        })
        // a launch that never became a coordinator is no move: it is put back like one that threw
        if (!live || !this.agents.info(id)) throw new Error('its coordinator did not start')
      } catch (e) {
        // the replacement, if it half-started, goes; the old record (its session too) comes back, and its coordinator with it
        await this.agents.finish(id).catch(() => undefined)
        const now = this.agents.record(id)
        if (now && was) Object.assign(now, was)
        const back = await this.coordinator(id, { move: true }).then(
          (live) => (live && this.agents.info(id) ? '' : ' Its old coordinator did not start again either.'),
          (again: Error) => ` Its old coordinator did not start again either: ${again.message}`,
        )
        throw new Error(`Couldn't start ${shown}'s coordinator in ${tilde(top)}: ${(e as Error).message}.${back || ` It is still in ${tilde(p.path)}.`}`)
      }
      Object.assign(p, { path: top, ...next })
      this.places.save()
    } finally {
      this.moving.delete(id)
    }
    const card = `moved:${id}:${Date.now()}`
    this.chats.post(id, { id: card, card: { id: card, text: `Moved to ${tilde(top)}` } })
    if (this.watched.includes(id)) this.emit('chat', id)
    this.emit('snapshot')
    const told = note ? 'with the note the one before it left' : 'without a note: the one before it was gone'
    return `Moved ${shown} to ${tilde(top)}: its coordinator started there ${told}. Its tasks are ${p.key}-1, ${p.key}-2, …${p.github ? ` GitHub: ${p.github}.` : ''}`
  }

  /** a folder move stops while a task of the space is open, or keeps work in a worktree in it */
  private moveCheck(id: string, shown: string) {
    const why = this.moveBusy(id, shown)
    if (why) throw new Error(why)
  }

  /** why a space's tasks keep its folder where it is, or nothing: any open, or any with a worktree that still holds work */
  private moveBusy(id: string, shown: string) {
    const mine = this.engine.tasks.filter((t) => t.project === id)
    const open = mine.filter((t) => !t.archived && !ended(t)).map((t) => t.id)
    if (open.length)
      return `${open.length > 1 ? `${open.slice(0, -1).join(', ')} and ${open.at(-1)} are` : `${open[0]} is`} still open in ${shown}: merge or close ${open.length > 1 ? 'them' : 'it'} first.`
    // a finished task's kept worktree belongs to the old repository: it would be orphaned by the new one
    const kept = mine.filter((t) => t.worktree && existsSync(t.worktree)).map((t) => t.id)
    if (kept.length)
      return `${kept.length > 1 ? `${kept.slice(0, -1).join(', ')} and ${kept.at(-1)} still hold` : `${kept[0]} still holds`} work in a worktree in the old folder: remove that work first (shepherdr status lists it).`
    return undefined
  }

  /** why a space's herdr space keeps it where it is, or nothing: the coordinator's own tab and pane, and no other */
  private async spaceOthers(shown: string, name: string) {
    const ws = (await herdr.workspaces().catch(() => [])).find((w) => w.label === name)
    if (!ws) return undefined
    const tabs = Math.max(0, (ws.tab_count ?? 1) - 1)
    const panes = Math.max(0, (ws.pane_count ?? 1) - 1)
    if (!tabs && !panes) return undefined
    const more = [tabs && `${tabs === 1 ? 'another' : `${tabs} other`} ${tabs === 1 ? 'tab' : 'tabs'}`, panes && `${panes === 1 ? 'another' : `${panes} other`} ${panes === 1 ? 'pane' : 'panes'}`].filter(Boolean).join(' and ')
    return `${shown}'s herdr space holds ${more}: close ${tabs + panes === 1 ? 'it' : 'them'} first, so nothing of yours goes with the move.`
  }

  /** a repo space's herdr space, once its coordinator has closed: the next one opens it in the new folder */
  private async closeCoordinatorSpace(name: string) {
    const ws = (await herdr.workspaces().catch(() => [])).find((w) => w.label === name)
    // one it shares with anything else of yours (another tab, a split pane) is left alone: spaceOthers refused it already
    if (ws && (ws.tab_count ?? 1) <= 1 && (ws.pane_count ?? 1) <= 1) await herdr.closeWorkspace(ws.workspace_id).catch(() => undefined)
  }

  /** the other machine a request is for; none for this one */
  private peerFor(machine: string) {
    if (!machine || machine === HOST) return null
    const l = this.peers?.owner(placeId.machine(machine))
    if (!l) throw new Error(`No machine called ${machine}.`)
    if (!l.reachable) throw new Error(`Can't reach ${machine} right now.`)
    return l
  }

  private async onPeer<T>(l: NonNullable<ReturnType<LiveSource['peerFor']>>, path: string, init?: RequestInit): Promise<T> {
    const r = await this.peers!.fetch(l, path, { ...init, signal: AbortSignal.timeout(20_000) })
    const b = (await r.json().catch(() => ({}))) as T & { error?: string }
    if (!r.ok) throw new Error(b.error ?? `${l.rec.machine} said ${r.status}`)
    return b
  }

  async folders(machine: string, path: string): Promise<Folders> {
    const l = this.peerFor(machine)
    if (l) return this.onPeer(l, `/api/folders?machine=${encodeURIComponent(machine)}&path=${encodeURIComponent(path)}`)
    return listFolders(path, this.places.spaces.map((p) => p.path))
  }

  async addSpace(req: AddSpace): Promise<{ place: string }> {
    const l = this.peerFor(req.machine)
    if (l) return this.onPeer(l, '/api/spaces', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) })
    const name = req.name === undefined ? undefined : req.name.trim()
    const bad = name === undefined ? undefined : this.places.nameProblem(name)
    if (bad) throw new Error(bad)
    // never git init the home folder itself: it is the home space already
    if (resolveInHome(req.path).abs === resolveInHome('~').abs) throw new Error('Your home folder is the home space already: pick a folder in it.')
    const at = req.create ? await makeRepo(req.path) : resolveInHome(req.path).abs
    const pr = await this.addAsSpace(at, name)
    return { place: placeId.space(pr.name) }
  }

  /** take the main machine's Everywhere defaults (a worker for another machine), and what a change sets going */
  private adoptEverywhere() {
    const all = sharedEverywhere()
    if (!all || !this.settings.adopt(all)) return
    this.engine.release()
    // the restart hint of the chats open now
    for (const k of this.watched) this.emit('chat', k)
    this.emit('snapshot')
  }

  /** what a changed default sets going: Done tasks archived on time, held ones started where there is room */
  private settingChanged(key: string) {
    if (key === 'guest.port' || key === 'guest.publicUrl') this.guests.reconfigure()
    if (key === 'tasks.archiveAfter') this.engine.autoArchive()
    if (key.startsWith('machine.')) this.engine.release()
    // a space's sleep timeout starts counting from now, as it is set
    if (key === 'coordinator.sleepAfter') this.sleep.reset()
    // an agent's CLI, model or effort: the restart hint of the chats open now
    if (/^(task|coordinator)\.(agent|model|effort)$/.test(key)) for (const k of this.watched) this.emit('chat', k)
    this.emit('snapshot')
  }

  /** the space a command runs for: --space, its coordinator's, its task's, or the one its folder is in */
  private placeOfCommand(p: Parsed, ctx: { chat?: string; cwd?: string }) {
    if (one(p, 'space') || (ctx.chat?.startsWith('p:') && this.places.space(ctx.chat)) || ctx.chat?.includes('/')) return this.projectFor(p, ctx)
    return ctx.cwd ? this.places.forPath(ctx.cwd) : undefined
  }

  /* ---------- coordinators ---------- */

  /**
   * Start (or resume) a place's coordinator: on Settings' CLI, model and effort the first time, then on what it runs on
   * (its chat's pickers change those) until it is restarted on others (`as`; `restart` stops its turn and says what
   * it is told first). `path` starts it in another folder before the space's own is changed (a folder move).
   */
  private coordinator(id: string, o: { as?: Harness; restart?: () => Promise<string | undefined>; fresh?: boolean; first?: string; path?: string; move?: boolean; wake?: boolean } = {}) {
    // a folder move stops and starts its coordinator itself: another launch in between would run it in the old folder
    if (this.moving.has(id) && !o.move) throw new Error(`${this.places.nameOf(id) ?? id} is moving to another folder: its messages wait until its new coordinator starts.`)
    // only you start a sleeping coordinator: Wake, or writing in its chat (sleep.ts wakes it first, so what you sent goes
    // in once, on the session it left)
    if (this.places.asleep(id) && !o.wake) throw new Error(`${this.places.nameOf(id) ?? id} is asleep: choose Wake, or write to it, to start it again.`)
    const c = this.places.coordinator(id)
    if (!c) throw new Error(`No place ${id}`)
    const pilot = this.pilots.current(id)
    if (this.places.mode(id) === 'autopilot' && (!pilot || !['on', 'starting'].includes(pilot.state))) throw new Error(pilot?.error || 'Autopilot is stopped. Turn it off or retry its settings.')
    const set = this.places.mode(id) === 'autopilot' ? pilot!.config.harness : this.settings.harness('coordinator', this.spaceKey(id))
    const rec = this.agents.record(id)
    const h = o.as ?? (this.places.mode(id) === 'autopilot' ? set : rec ? undefined : set)
    const spec: Spec = {
      key: id,
      name: c.name,
      kind: h?.kind ?? rec!.kind,
      // '' is the CLI's own default
      ...(h ? { model: h.model ?? '', effort: h.effort ?? '', set } : {}),
      cwd: o.path ?? c.cwd,
      workspace: c.workspace,
      was: (c as { was?: string }).was,
      tab: c.tab,
      system: coordinatorPrompt({ role: this.roleOf(id), name: c.label, path: o.path ?? c.path, machine: NAME, chat: id }, this.places.mode(id)) + (pilot && this.places.mode(id) === 'autopilot' ? `\n\nHeartbeat instructions:\n${this.heartbeats.read(id, this.roleOf(id), true)}\n\nRuntime settings:\n${this.pilotWords(pilot)}\n\nSaved progress:\n${readJson<Record<string,string>>('autopilot-progress.json', {})[id] ?? '(none yet)'}` : '') + '\n\n' + privatePrompt(this.settings.instructions('coordinator', this.spaceKey(id))),
      env: { ...agentEnv(id, ROOT), ...(has('browser') && this.places.mode(id) !== 'autopilot' ? spaceEnv(id) : {}) },
      ...(o.first ? { first: o.first } : {}),
      // a coordinator a Wake starts: its words wait for that run's route, from before herdr can list its CLI
      ...(o.wake ? { gateRoute: true } : {}),
    }
    return o.restart ? this.agents.restart({ ...spec, fresh: o.fresh || this.pilots.busy(id) }, o.restart) : this.agents.ensure({ ...spec, fresh: o.fresh || this.pilots.busy(id) })
  }

  /** start (or resume) its coordinator for you: a sleeping one wakes, once, on the session it left (sleep.ts) */
  private startCoordinator(key: string): Promise<void> {
    return this.sleep.isAsleep(key) ? this.sleep.wake(key, { quiet: true }) : this.coordinator(key).then(() => undefined)
  }

  /** Wake from its space menu: its sleeping state cleared and its coordinator started again, whatever the flag said now */
  private async wakeCoordinator(id: string, quiet = false): Promise<void> {
    if (this.sleep.isAsleep(id)) return this.sleep.wake(id, { quiet })
    await this.coordinator(id, { wake: true })
  }

  /** why this place's coordinator never sleeps here, in the human's words (sleep.ts) */
  private sleepRefusal(id: string): string | undefined {
    const name = this.places.nameOf(id) ?? id
    if (this.isHome(id)) return `${name} is a home space: its coordinator keeps the machine, so it never sleeps.`
    if (!this.places.space(id)) return 'Only a repository space has a coordinator that can sleep.'
    if (this.places.mode(id) === 'autopilot') return `${name} is on Autopilot: turn it off before its coordinator sleeps.`
    if (this.peers?.owner(id)) return `${name} runs on another machine: sleep it from there.`
    return undefined
  }

  /** why it can't sleep right now, or nothing: no turn, no prompt in its terminal, nothing it started still running, no
   *  message waiting to go in, and no start, stop, switch or handover under way */
  private async sleepRecheck(id: string) {
    await this.agents.refresh()
    // Native menus can appear between turns without lifecycle hooks (some CLIs still report idle).
    for (const key of [id, ...this.engine.sleepCandidates(id)]) await this.chats.readMenu(key, true, true)
    await this.agents.refresh()
  }

  private stopForSleep(id: string, key: string) {
    return this.agents.sleepStop(key, async () => {
      await this.sleepRecheck(id)
      return this.sleepBusy(id, key)
    })
  }

  private sleepBusy(id: string, stopping?: string): string | undefined {
    const coordinator = this.sleepAgentBusy(id, stopping)
    if (coordinator) return coordinator
    const transition = this.engine.sleepBusy(id)
    if (transition) return transition
    for (const key of this.engine.sleepCandidates(id)) {
      const why = this.sleepAgentBusy(key, stopping)
      if (why) return `${key.split('/')[0]}: ${why}`
    }
    // A task without a pane may still have input or a revival on its way.
    for (const t of this.engine.tasks.filter(t => t.project === id)) {
      const key = `${t.id}/Agent`
      if (this.arriving.has(key) || this.reviving.has(key) || (key !== stopping && this.agents.busy(key)) || this.agents.waiting(key).length || Date.now() - (this.arrived.get(key) ?? 0) < this.answerGrace)
        return `${t.id}: A message or agent transition is still on its way.`
    }
    return undefined
  }

  private sleepAgentBusy(id: string, stopping?: string): string | undefined {
    if (this.moving.has(id) || this.handingOver.has(id) || this.pilots.busy(id) || this.reseating.has(id) || this.reviving.has(id) || (id !== stopping && this.agents.busy(id)))
      return 'Its coordinator is changing: try again in a moment.'
    // a human's words are on their way to it: they go in first
    if (this.arriving.has(id)) return 'A message of yours is still going in: it goes in first, then it can sleep.'
    // they just went in: its answer has a moment to start, which herdr reports within two seconds
    if (Date.now() - (this.arrived.get(id) ?? 0) < this.answerGrace) return 'Your message just went in: let its answer start, then sleep it.'
    // herdr out of reach: whether it is running, at work or waiting cannot be seen, so nothing is called idle
    if (!this.agents.reachable || Date.now() - this.agents.lastReach > 10_000) return 'herdr isn’t answering, so Shepherdr can’t tell whether it is idle: try again when it does.'
    // what waits goes in first, whether or not its pane is there right now
    if (this.agents.waiting(id).length) return 'A message is still waiting to go in: it goes in first, then it can sleep.'
    // not running at all: nothing is at work, and putting it to sleep keeps it from starting by itself
    if (!this.agents.info(id)) return undefined
    if (this.agents.menuUp?.(id) || this.chats.menu(id) || this.menuAnswers.has(id)) return 'It is waiting for an answer in its terminal: answer it, then sleep it.'
    const st = this.agents.status(id)
    const terminal = this.agents.info(id)?.agent_status
    if (terminal === 'working' || terminal === 'blocked' || terminal === 'unknown') return 'Its terminal is busy or waiting for an answer: try again when it is idle.'
    if (st === 'working') return 'It is working: wait for its turn to end, then sleep it.'
    if (st === 'blocked') return 'It is waiting for an answer in its terminal: answer it, then sleep it.'
    if (st === 'unknown') return 'Its terminal is doing something Shepherdr can’t read: try again in a moment.'
    // however long it has run: a job it started is still its work (background() leaves a long one out after a while)
    if (this.agents.stillRuns(id)) return 'Something it started is still running in the background: wait for it to end, then sleep it.'
    return undefined
  }

  /** what happened to a coordinator's sleep, in its chat, where you see it */
  private sleepSaid(id: string, text: string) {
    const card = `sleep:${id}:${Date.now()}`
    this.chats.post(id, { id: card, card: { id: card, text } })
    if (this.watched.includes(id)) this.emit('chat', id)
    this.emit('snapshot')
  }

  private pilotSection(section: import('../../shared/types.ts').SettingSection) {
    if (section.name !== 'Autopilot' || !section.level?.startsWith('p:')) return section
    const place = section.level, r = this.pilots.current(place) ?? this.pilots.runs.findLast((run) => run.place === place)
    let instructions: string
    try { instructions = this.pilotWords(r?.state === 'on' ? r : { place, config: this.settings.pilot(this.spaceKey(place)) } as PilotRun) }
    catch (e) { instructions = (e as Error).message }
    const h = this.settings.heartbeat(this.levelOf(place))
    const next = this.places.mode(place) === 'autopilot' && r?.state === 'on' ? this.heartbeats.next(place, h.time, h.zone) : undefined
    const wake = [
      { label: 'State', key: '', value: this.pilots.busy(place) ? 'Changing coordinator; messages wait' : r?.error ?? (this.places.mode(place) === 'autopilot' ? 'On' : 'Off'), fixed: true, group: 'Wake-up' },
      { label: 'Time zone', key: '', value: h.zone, fixed: true, group: 'Wake-up' },
      { label: 'Next', key: '', value: next ? new Date(next).toLocaleString('en-GB', { timeZone: h.zone }) : 'No scheduled wake', fixed: true, group: 'Wake-up' },
      { label: 'Last run', key: '', value: r?.last ? `${new Date(r.last.at).toLocaleString('en-GB', { timeZone: h.zone })} · ${r.last.reason} · ${r.last.outcome}${r.last.ended ? ` · ${Math.round((r.last.ended - r.last.at) / 1000)} s` : ''}` : 'No runs yet', fixed: true, group: 'Wake-up' },
    ]
    // a group's rows must stay next to each other: the page builds one block of disclosures per run of rows
    const rows = section.rows.flatMap((row) => row.doc ? [{ ...row, instructions }] : row.key === 'heartbeat.on' ? [row, ...wake] : [row])
    rows.push({ label: 'Shared usage', key: '', value: `${r?.used ?? 0} reported tokens`, fixed: true, group: 'Access and limits' })
    return { ...section, rows }
  }

  private pilotOf(key?: string) {
    if (!key) return undefined
    const owned = key.includes('/') ? this.engine.task(key.split('/')[0])?.pilot : undefined
    return owned ? this.pilots.runs.find((r) => r.id === owned) : this.places.mode(key) === 'autopilot' ? this.pilots.current(key) : undefined
  }

  private pilotWords(r: PilotRun) {
    const h = this.settings.heartbeat(this.levelOf(r.place))
    const space = this.spaceKey(r.place)
    return `Wake-ups: ${timeWords(h.time, h.zone)}. Events: ${eventWords(h.on)}. Time zone: ${h.zone}.\nAgent: ${harnessWords(r.config.harness)}\nPermission profile: Isolated workspace (Linux namespaces). Coordinator reads the project; workers write only their own worktree. Git metadata is read-only; save commits through shepherdr checkpoint. System programs and certificate configuration are read-only. Other home files, control sockets and local network are hidden. Project files, including any credentials kept there, are readable.\nNetwork: HTTPS to ${r.config.hosts.join(', ') || 'no hosts'} through the CONNECT gateway. Only destination hosts/IPs are checked; encrypted application traffic is not inspected.\nAccounts: selected agent and reviewer provider logins; repository account through checked PR/merge commands. Secrets: ${r.config.secrets.join(', ') || 'none'}.\nHuman approval: ${r.config.approvals.join(', ') || 'no merges require approval'}; settings, deleting tasks and unrelated work always need the human.\nShared HTTPS allowance: ${r.config.traffic ? `${r.config.traffic / 1048576} MiB, counted at the gateway across every agent/reviewer` : 'off'}. This measures encrypted traffic, not money or tokens.\nShared reported token allowance: ${r.config.tokens ?? 'off'} (best effort from agent-written delayed logs, can overshoot; not a hard token or money cap).\nShared runtime: ${r.config.runtime ? `${r.config.runtime / 60000} min elapsed since ON` : 'off'}.\nMaximum parallel Shepherdr tasks: ${r.config.parallel}. Native helpers and reviewers remain inside their parent's runtime and share its allowance. No automatic fallback.\n\nTask and reviewer defaults:\n${settingsBlock('<task>', { ways: this.settings.ways(space), reviewer: this.settings.harness('reviewer', space), agent: this.settings.harness('task', space) })}`
  }

  private configureAutopilot() {
    // and a home space's queued news line is not typed once forwarding is off: deliver() drops what it may not say
    this.agents.acceptInput = (item) =>
      (!item.generation || this.pilotOf(item.key)?.id === item.generation && this.pilotOf(item.key)?.state === 'on') &&
      !(queuedNews(item.cid) && this.suppressed(item.key, '')) &&
      this.shares.accept(item.cid)
    this.engine.pilotOwner = (key) => {
      const r = this.pilotOf(key)
      if (!r) return undefined
      this.pilots.check(r, this.activePilotTasks(r))
      return r.id
    }
    this.engine.pilotClaim = (t) => this.pilots.claim(this.pilots.runs.find((r) => r.id === t.pilot)!, t.id)
    this.engine.pilotGate = (t) => {
      if (!t.pilot) return
      const r = this.pilots.runs.find((r) => r.id === t.pilot)
      if (!r) throw new Error('Autopilot run no longer exists.')
      this.pilots.check(r, this.activePilotTasks(r, t.id))
      this.pilots.claim(r, t.id)
    }
    this.engine.mayStartTask = (t) => this.sleep.mayStartTask(t.project, `${t.id}/Agent`)
    this.engine.mayLaunchTask = (t) => this.sleep.mayResumeTask(t.project, `${t.id}/Agent`)
    this.engine.taskSleeping = (t) => this.sleep.taskAsleep(t.project, `${t.id}/Agent`)
    this.agents.launchAllowed = (spec) => {
      const task = spec.key.endsWith('/Agent') ? this.engine.task(spec.key.split('/')[0]) : undefined
      if (task && !this.engine.mayLaunchTask(task)) throw new Error(`${task.id}'s space is asleep: choose Wake first.`)
      const r = this.pilotOf(spec.key)
      if (r && spec.key.includes('/')) this.pilots.check(r, this.activePilotTasks(r, spec.key.split('/')[0]))
      if (r && !['starting', 'on', 'workers'].includes(r.state)) throw new Error(r.error || 'This Autopilot run has stopped.')
      if (!spec.key.includes('/') && this.pilots.busy(spec.key) && !spec.fresh) throw new Error('The coordinator is changing; messages are queued.')
      // A saved isolated session must never be resumed without its trusted owner.
      if (this.agents.record(spec.key)?.isolation && !r && this.places.mode(spec.key) !== 'regular') throw new Error('The isolated run has no active owner.')
    }
    this.agents.prepare = async (spec) => {
      const r = this.pilotOf(spec.key)
      if (!r) return { ...spec, isolation: undefined }
      const old = this.pilotSandboxes.get(spec.key)
      if (old) { await old.close(); this.pilotSandboxes.delete(spec.key) }
      const project = spec.key.includes('/') ? this.engine.task(spec.key.split('/')[0])?.project : r.place
      const repo = project && this.places.space(project)?.path
      if (!repo) throw new Error('Isolated Autopilot needs a repository space. Home-space Autopilot is unavailable.')
      G.guardBrokerRepo(repo)
      G.guardBrokerRepo(spec.cwd)
      const box = await this.pilotRuntime.prepare(spec, r, repo, (args, ctx) => this.pilotCli(r, args, ctx), (spec.key.includes('/') ? this.engine.task(spec.key.split('/')[0])?.reviewer?.kind : undefined) ?? r.config.reviewer?.kind)
      // the run may have stopped while the sandbox was prepared: close it rather than start a late worker
      if (this.pilots.runs.find((x) => x.id === r.id) !== r || !['starting', 'on', 'workers'].includes(r.state)) {
        await box.close()
        throw new Error(r.error || 'This Autopilot run has stopped.')
      }
      this.pilotSandboxes.set(spec.key, box)
      return { ...spec, env: { ...spec.env, ...box.env }, isolation: { run: r.id, home: box.logsHome, captures: box.captures, control: join(dirname(box.logsHome), 'control'), path: box.wrapper }, fresh: spec.fresh || this.agents.record(spec.key)?.isolation?.run !== r.id }
    }
    this.agents.on('status', (key, state) => {
      if (state === 'gone' && this.agents.record(key)?.finished) { const box = this.pilotSandboxes.get(key); if (box) { void box.close(); this.pilotSandboxes.delete(key) } }
      if (key.includes('/')) return
      const r = this.pilotOf(key)
      if (r?.state === 'on' && r.last && state === 'working') this.pilots.outcome(r, 'Running')
      if (r?.state === 'on' && r.last?.outcome === 'Running' && ['idle', 'done'].includes(state)) this.pilots.outcome(r, 'Turn ended; inspect chat for the result', true)
    })
    // A server restart loses gateway sockets. Fail closed, including all owned workers, instead of reviving them unrestricted.
    for (const r of this.pilots.runs) if (['starting', 'on', 'stopping', 'workers'].includes(r.state)) {
      r.state = 'failed'; r.error = 'Server restarted. Retry Autopilot or turn it off to start a fresh coordinator.'
      void this.stopPilotAgents(r, false)
    }
    this.pilots.save()
    this.timers.push(setInterval(() => void this.monitorPilots(), 1000))
  }

  private activePilotTasks(r: PilotRun, except?: string) {
    return this.engine.tasks.filter((t) => t.pilot === r.id && t.id !== except && !ended(t) && !t.stopped && !t.todo && !t.held && !t.paused).length
  }

  private async pilotCli(r: PilotRun, args: string[], ctx: { chat: string; cwd: string; stdin?: string }) {
    try {
      this.pilots.check(r, -1)
      pilotCommand(r, ctx.chat, args)
      const p = parseArgs(args)
      if (args[0] === 'task' && args[1] === 'add') {
        const project = this.placeOfCommand(p, ctx)
        if (placeId.space(project?.name ?? '') !== r.place) throw new Error('New tasks must stay in this Autopilot space.')
        this.pilots.check(r, this.activePilotTasks(r))
      }
      if (args[0] === 'secret' && ['run', 'env'].includes(args[1])) {
        const names = p.words.slice(2)
        if (names.some((n) => !r.config.secrets.includes(n))) throw new Error('That secret is outside this permission profile.')
        const chain = [r.place, placeId.machine(), 'all']
        return { out: '', code: 0, secrets: this.secretValues(names, chain) }
      }
      if (args[0] === 'checkpoint') {
        const t = this.engine.task(ctx.chat.split('/')[0])
        if (!t?.worktree || t.pilot !== r.id || args.length !== 2 || !args[1].trim()) throw new Error('Use shepherdr checkpoint "commit message" from your owned task.')
        const worktree = t.worktree
        const safe = ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', worktree]
        // the worker's change is committed as the human's own Git identity, which the broker reads before hiding
        // global and system configuration from the commit itself
        const identity = async (key: string) => (await G.sh(['git', 'config', key], worktree, { timeoutMs: 5000 })).out.trim()
        const name = await identity('user.name')
        const email = await identity('user.email')
        const env = {
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null',
          ...(name ? { GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name } : {}),
          ...(email ? { GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email } : {}),
        }
        for (const op of [['add', '--all'], ['commit', '-m', args[1]]]) {
          const result = await G.sh([...safe, ...op], worktree, { timeoutMs: 30000, env })
          if (result.code) throw new Error(result.err || result.out)
        }
        return { out: 'Saved commit.\n', code: 0 }
      }
      if (args[0] === 'complete') {
        if (ctx.chat !== r.place || args.length !== 2 || !args[1].trim()) throw new Error('Use shepherdr complete "goal evidence" from the coordinator.')
        const saved = readJson<Record<string,string>>('autopilot-progress.json', {})
        saved[r.place] = args[1].slice(0, 20000); writeJson('autopilot-progress.json', saved)
        this.pilots.outcome(r, `Finished: ${args[1].slice(0, 160)}`, true)
        await this.switchPilot(r.place, 'regular')
        return { out: 'Autopilot finished.\n', code: 0 }
      }
      if (args[0] === 'progress') {
        if (args.length !== 1 && args.length !== 2) throw new Error('Use shepherdr progress ["progress and next step"].')
        const saved = readJson<Record<string,string>>('autopilot-progress.json', {})
        if (args[1] !== undefined) { saved[r.place] = args[1].slice(0, 20000); writeJson('autopilot-progress.json', saved) }
        return { out: `${saved[r.place] ?? '(none yet)'}\n`, code: 0 }
      }
      return await this.cli(args, ctx)
    } catch (e) { return { out: `${(e as Error).message}\n`, code: 1 } }
  }

  private async stopPilotAgents(r: PilotRun, keepWorkers: boolean) {
    const records = Object.values(this.agents.records).filter((record) => record.isolation?.run === r.id && (!keepWorkers || record.key === r.place)).map((record) => record.key)
    const runtimes = [...this.pilotSandboxes].filter(([key, box]) => box.run === r.id && (!keepWorkers || key === r.place)).map(([key]) => key)
    const tasks = keepWorkers ? [] : this.engine.tasks.filter((t) => t.pilot === r.id && !ended(t)).map((t) => `${t.id}/Agent`)
    for (const key of new Set([...records, ...runtimes, ...tasks])) {
      const isolation = this.agents.record(key)?.isolation
      if (isolation) killSandbox(isolation.control)
      await this.agents.finish(key)
      const box = this.pilotSandboxes.get(key)
      if (box) { await box.close(); this.pilotSandboxes.delete(key) }
    }
  }

  private async switchPilot(place: string, mode: 'autopilot' | 'regular', keepWorkers = false, replace = false, harness?: Harness) {
    if (!this.places.coordinator(place)) throw new Error('No such place.')
    if (!replace && this.places.mode(place) === mode) return
    // Autopilot replaces the coordinator: a sleeping one is woken by you first, never by a mode change, and a failure
    // halfway leaves neither a half-on Autopilot nor one with no coordinator
    if (this.places.asleep(place)) throw new Error(`${this.places.nameOf(place) ?? place} is asleep: choose Wake first, then turn Autopilot on.`)
    await this.pilots.transition(place, async () => {
      this.agents.pauseDelivery(place, true)
      try {
      let next: PilotRun | undefined
      if (mode === 'autopilot') {
        const config = this.settings.pilot(this.spaceKey(place))
        if (harness) config.harness = harness
        if (!this.places.space(place)) throw new Error('Autopilot needs a repository space; home spaces are not isolated projects.')
        await this.pilotRuntime.available()
        if (!this.engine.installed(config.harness.kind)) throw new Error(`${config.harness.kind} is not installed.`)
        next = this.pilots.begin(place, config)
      }
      const old = this.pilots.runs.findLast((r) => r.place === place && r !== next && ['starting', 'on', 'failed'].includes(r.state))
      if (old) old.state = 'stopping'
      this.heartbeats.switched(place, false)
      try {
        await this.agents.stopTurn(place)
        const history = recentChat(this.chats.chat(place).messages, 'Coordinator')
        if (old) { await this.stopPilotAgents(old, keepWorkers && mode === 'regular'); old.state = keepWorkers && mode === 'regular' ? 'workers' : 'stopped' }
        this.places.setMode(place, mode)
        // an exchange waiting for it cannot go to an Autopilot coordinator, and never to another one
        this.exchange.changed(place)
        // its browser's panel says who drives it now (and a take-over stops holding commands that have no coordinator)
        this.browsers?.refresh(spaceSession(place))
        const to = mode === 'autopilot' ? next!.config.harness : this.settings.harness('coordinator', this.spaceKey(place))
        await this.coordinator(place, { as: to, restart: async () => hidden(`Fresh ${mode === 'autopilot' ? 'Autopilot' : 'regular'} coordinator. Same chat and saved progress.\n\nRecent chat:\n${history}\n\n${mode === 'autopilot' ? 'Read Heartbeat, inspect Shepherdr using its tools, act within the permission profile, and save progress/next step with shepherdr progress.' : `Autopilot is off. Do only what the human asks; do not act on Heartbeat or earlier wakes. Saved progress: ${readJson<Record<string,string>>('autopilot-progress.json', {})[place] ?? '(none)'}. Nothing needs a reply: respond only <no-reply>regular coordinator ready</no-reply>.`}`, 'mode') })
        if (next) { next.state = 'on'; this.heartbeats.switched(place, true) }
        this.pilots.save()
        const id = `mode:${mode}:${Date.now()}`
        this.chats.post(place, { id, card: modeCard(id, mode) })
      } catch (e) {
        if (next) { this.places.setMode(place, 'autopilot'); next.state = 'failed'; next.error = `Autopilot did not start: ${(e as Error).message}` }
        this.browsers?.refresh(spaceSession(place))
        if (old) old.state = 'failed'
        this.pilots.save()
        if (next) await this.stopPilotAgents(next, false)
        await this.agents.finish(place)
        throw e
      } finally { this.emit('chat', place); this.emit('snapshot') }
      } finally { this.agents.pauseDelivery(place, false) }
    })
  }

  private async replacePilots(level?: string) {
    for (const p of this.placeList()) if (p.mode === 'autopilot' && (!level || level === 'all' || level.startsWith('m:') || level === p.id)) await this.switchPilot(p.id, 'autopilot', false, true)
  }

  private async wakePilot(place: string, reason: string, now = Date.now()) {
    if (this.pilots.busy(place)) throw new Error('The coordinator is changing.')
    const r = this.pilotOf(place)
    if (!r) throw new Error('Turn Autopilot on first.')
    this.pilots.wake(r, reason, now)
    const text = this.heartbeats.beat(place, this.roleOf(place), now)
    if (!text) { this.pilots.outcome(r, 'Heartbeat is empty', true); return }
    try {
      const sent = await this.agents.send(place, hidden(text, 'heartbeat'), { ensure: () => this.coordinator(place), idle: true, generation: r.id })
      this.pilots.outcome(r, sent.waiting ? 'Queued until idle' : 'Delivered')
    } catch (e) { this.pilots.outcome(r, `Failed: ${(e as Error).message}`, true); throw e }
    this.emit('snapshot')
  }

  private async monitorPilots() {
    for (const r of this.pilots.runs.filter((r) => r.state === 'on' || r.state === 'workers')) {
      // Chat usage is provider-reported and delayed. It is a stop threshold, never an exact billing cap.
      r.used = Math.max(r.used, this.pilotUsage.tokens(r.id))
      this.pilots.save()
      try { this.pilots.check(r, -1) }
      catch (e) { r.state = 'failed'; r.error = (e as Error).message; this.pilots.save(); await this.stopPilotAgents(r, false); this.emit('snapshot') }
    }
  }

  /** a coordinator started again on this CLI, model and effort: the same CLI resumes its session, another takes over
   *  with its role's prompt, the note it wrote while it was still there and the chat's last words. Its tasks go on as
   *  they are; a card in its chat marks it. One launch at a time: a restart retried while the note is asked for is
   *  refused rather than starting a second coordinator */
  private async restartCoordinator(id: string, to: Harness) {
    const c = this.places.coordinator(id)
    if (!c) throw new Error(`No place ${id}`)
    if (this.places.mode(id) === 'autopilot') {
      await this.switchPilot(id, 'autopilot', false, true, to)
      return harnessWords(to)
    }
    if (!this.engine.installed(to.kind)) throw new Error(`${CLI_NAME[to.kind] ?? to.kind} isn't installed on this machine.`)
    const h = fitHarness(to)
    const words = harnessWords(h)
    const from = this.agents.record(id)?.kind
    const them = CLI_NAME[from ?? ''] ?? from ?? 'Its agent'
    const shown = this.places.nameOf(id) ?? id
    // a note asked of a coordinator an Autopilot transition is taking over would be no note at all
    if (this.pilots.busy(id)) throw new Error(`${shown} is changing to or from Autopilot: restart it once that is done.`)
    // from the note to the launch: one coordinator, so a restart retried while the note is asked for is refused
    const handing = this.handingOver.get(id)
    if (handing === 'move') throw new Error(`${shown} is moving to another folder: its messages wait until its new coordinator starts.`)
    if (handing) throw new Error(`${shown}'s coordinator is starting again already.`)
    this.handingOver.set(id, 'switch')
    try {
      // a repository space on another CLI: its last note, asked once while its pane still holds it; its own CLI
      // resumes its session, and a home space waits on no note, as before
      const last = from && from !== h.kind && !c.home ? await this.switchNote(id, words) : undefined
      // the human may have turned Autopilot on, or a transition to it started, while its note was asked for: then its
      // coordinator is the pilot's to start, never this regular one's to replace
      if (this.places.mode(id) === 'autopilot' || this.pilots.busy(id))
        throw new Error(`${shown} was turned on Autopilot, or is changing to it, while its note was asked for: nothing was restarted.`)
      // read once its turn has stopped: what it said meanwhile counts. Its own reply is left out of the chat: the note
      // says it once, redacted and within its cap, never the raw words a second time
      const first = async () => {
        // a turn that will not stop holds a resume back, never a switch to another CLI: that one goes on regardless
        if (from === h.kind) await this.agents.stopTurn(id)
        else await this.agents.stopTurn(id).catch(() => undefined)
        if (!from) return undefined
        return from === h.kind
          ? hidden(resumedLine(words), 'restart')
          : hidden(restartLine({ from: them, to: words, note: last?.text, chat: recentChat(this.chats.chat(id).messages, them, [last?.raw, last?.text]) }), 'restart')
      }
      await this.coordinator(id, { as: h, restart: first })
      const card = `restart:${id}:${Date.now()}`
      this.chats.post(id, { id: card, card: { id: card, restart: true, text: `Restarted on ${words}` } })
      if (this.watched.includes(id)) this.emit('chat', id)
      return words
    } finally {
      this.handingOver.delete(id)
    }
  }

  /**
   * The note a space's coordinator leaves for the one that takes over in the new folder: asked once, while its pane
   * still holds it (never a shell), and given `moveWait` for its reply. Nothing at all when it is gone; a credential in
   * it is stripped, since the same words go into the next coordinator's first message.
   */
  private coordinatorNote(id: string, to: string) {
    return this.askedNote(id, moveNoteAsk(to), { kind: 'move', wait: this.moveWait })
  }

  /** the note a coordinator leaves once before another CLI takes its chat over, chat alone when there is none: marked
   *  with a code of its own, so nothing else its turn says can pass for it */
  private switchNote(id: string, to: string) {
    const code = randomUUID().slice(0, 4).toUpperCase()
    return this.askedNote(id, switchNoteAsk(to, code), { kind: 'switch', wait: this.switchWait, dropUnsent: true, note: (reply) => switchNoteIn(reply, code), settled: true })
  }

  /**
   * What a leaving coordinator writes for whoever takes over: asked once, while its pane still holds it (never a
   * shell), and given `wait` for its reply, its last interval included; a fresh reply that is not the ask itself, never
   * another reply already in the chat. `dropUnsent`: a request herdr only queued (a menu is open, or the agent is
   * starting) is taken back and counts as nothing at all, so it is neither read as the note nor left to reach the agent
   * that takes over. `note` reads the note out of a reply (`switchNoteIn`: a reply that isn't one is no note, however
   * fresh), and `settled` hands on nothing at the bound while its turn still runs, so half a turn goes nowhere. The
   * reply as it stands (`raw`, to leave out of the chat that follows) and as it may be handed on (`text`).
   */
  private async askedNote(
    id: string,
    ask: string,
    o: { kind: string; wait: number; dropUnsent?: boolean; note?: (reply: string) => string | undefined; settled?: boolean },
  ): Promise<{ raw: string; text: string } | undefined> {
    const pane = await this.agents.paneOf?.(id).catch(() => undefined)
    if (pane?.state !== 'agent') return undefined
    const before = this.chats.lastReply(id)?.trim()
    const asked = Date.now()
    const told = await this.agents.send(id, hidden(ask, o.kind)).catch(() => undefined)
    const over = () => this.agents.status(id) !== 'working'
    const keep = (wrote: { raw: string; words: string }) => ({ raw: wrote.raw, text: cap(redact(wrote.words).text, HANDOFF_CAPS.final) })
    try {
      if (o.dropUnsent && (!told || told.waiting)) return undefined
      let wrote: { raw: string; words: string } | undefined
      // the last sleep is the rest of the bound, so a reply in its last moment is still read
      for (const end = asked + o.wait; Date.now() < end; ) {
        await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(20, end - Date.now()))))
        const now = this.chats.lastReply(id)?.trim()
        if (now && now !== before) {
          const words = (o.note ?? ((said: string) => said))(now)
          if (words) wrote = { raw: now, words }
        }
        // its reply, then its turn over: a mid-turn agent gets the rest of the bound to finish it, never cut short
        if (wrote && over()) return keep(wrote)
      }
      // at the bound its turn was still running: nothing of a half-written turn is handed on by a switch
      return wrote && (!o.settled || over()) ? keep(wrote) : undefined
    } finally {
      // never typed into a pane that isn't the agent: it is taken back out, not handed to the next coordinator
      if (told?.waiting) this.agents.drop(id, told.item.id)
    }
  }

  /** a coordinator (its place id) or a task's agent (ID/Agent) restarted: its role and space, what it runs on, what
   *  Settings say for it now and what Settings said when it last started on them */
  private restartable(key: string) {
    const t = key.includes('/') ? this.engine.task(key.split('/')[0]) : undefined
    if (key.includes('/') && !t) throw new Error('No such task.')
    if (!t && !this.places.coordinator(key)) throw new Error('No such place.')
    const role = t ? ('task' as const) : ('coordinator' as const)
    const space = t ? this.places.space(t.project)?.name : this.spaceKey(key)
    const want = this.settings.harness(role, space)
    const r = this.agents.record(key)
    // what it launched on, as it was passed then; the record's own values only for one kept before a launch was stored
    const on: Harness = r ? (r.launch ?? { kind: r.kind, model: r.model, effort: r.effort }) : (t?.agent ?? want)
    return { t, role, space, want, on, set: r?.set }
  }

  /** the calm hint a chat shows once Settings for its role say other than what its agent runs on */
  private restartHintOf(key: string) {
    try {
      const x = this.restartable(key)
      if (!this.agents.record(key) || (x.t && (ended(x.t) || x.t.archived))) return undefined
      return restartHint(x.on, x.set, x.want)
    } catch {
      return undefined
    }
  }

  /** start a coordinator or a task's agent again, on Settings' CLI, model and effort or these; save: as its space's
   *  Settings too */
  private async restart(key: string, to: Partial<Harness>, save = false) {
    const x = this.restartable(key)
    const requested = { ...x.want, ...to, kind: to.kind ?? x.want.kind }
    const problem = harnessProblem(requested)
    if (problem) throw new Error(problem)
    const h = fitHarness(requested)
    // refused before anything is saved
    if (x.t && ended(x.t)) throw new Error(`${x.t.id} is Done already: it has no agent to restart.`)
    if (x.t && !x.t.worktree) throw new Error(`${x.t.id} hasn't started yet: it starts on what its brief says.`)
    if (!this.engine.installed(h.kind)) throw new Error(`${CLI_NAME[h.kind] ?? h.kind} isn't installed on this machine.`)
    if (save) {
      const at = x.space ? { space: x.space } : ('machine' as const)
      for (const [k, v] of [['agent', CLI_NAME[h.kind] ?? h.kind], ['model', h.model ?? 'default'], ['effort', h.effort ?? 'default']])
        if (this.settings.pick(`${x.role}.${k}`, at).value !== v) {
          const r = this.settings.set(`${x.role}.${k}`, v, at)
          if (!r.ok) throw new Error(r.error ?? `Couldn't save ${x.role}.${k}`)
          this.settingChanged(`${x.role}.${k}`)
        }
    }
    const words = x.t ? await this.engine.restart(x.t.id, h) : await this.restartCoordinator(key, h)
    this.emit('snapshot')
    this.emit('chat', key)
    return words
  }

  /**
   * A chat's model, changed on the agent that runs now and nowhere else. Its CLI must take the exact id in place and
   * report it in this session's transcript; the label stays what it was until that report matches, and a rejected switch
   * leaves the old one. A CLI without that path gets a restart only when the screen asked (`restart`), which keeps this
   * chat, its CLI, its session and its work, never wakes a sleeping or stopped agent, and saves no Settings.
   */
  private async switchModel(key: string, model: string, restart = false, from = '', runtime = '') {
    const r = this.agents.record(key)
    if (!r) return { ok: false, error: 'There is no agent in this chat to change.' }
    // every switch names the run and the model its list was drawn on: one sent without them is stale by construction
    if (!runtime || !from) return { ok: false, error: 'Open the model list again to change the model.' }
    const kind = r.kind
    const chosen = findModel(kind, model)
    // only the exact id the catalogue offered: never a label, another CLI's model or a new agent kind
    if (!chosen || chosen.id !== model) return { ok: false, error: `${CLI_NAME[kind] ?? kind} has no available model ${model}.` }
    // fresh, not a cached screen: a turn that started since the list opened is never stopped for this
    await this.agents.refresh().catch(() => undefined)
    const blocked = this.modelUnavailable(key)
    if (blocked) return { ok: false, error: blocked }
    if (this.switching.has(key)) return { ok: false, error: 'A model change is already under way in this chat.' }
    // a pick from a list drawn before this run was replaced: never applied to another launch or session
    if (runtime !== runtimeToken(r)) return { ok: false, error: 'Its agent changed while you were choosing: open the list again.' }
    this.chats.pull(key)
    // a pick from a list drawn before another change: it never applies to a runtime it was not chosen on. 'unknown' is
    // what the list showed when nothing had been reported; it is stale as soon as anything is.
    const now = findModel(kind, runtimeModel(this.chats.runtimeOf(key)))?.id
    if (from === 'unknown' ? !!now : now !== from) return { ok: false, error: 'Its model changed while you were choosing: open the list again.' }
    if (restart) {
      // again, at apply time: a message or a herdr event may have started a turn since the list was drawn
      await this.agents.refresh().catch(() => undefined)
      const since = this.modelUnavailable(key)
      if (since) return { ok: false, error: since }
      // keep the effort its CLI reports where the new model takes it; never round one silently, and never take a level
      // from Settings for a chat whose own effort is unknown
      const seen = this.chats.runtimeOf(key)?.effort
      const effort = seen && effortsOf(kind, chosen.id).includes(seen) ? seen : undefined
      this.switching.add(key)
      try {
        const words = await this.restart(key, { kind, model: chosen.id, effort: effort ?? '' }, false)
        return { ok: true, on: words }
      } finally {
        this.switching.delete(key)
      }
    }
    const command = modelCommand(kind, chosen.id)
    if (!command) return { ok: false, error: `Changing the model in ${CLI_NAME[kind] ?? kind} needs a restart.` }
    // this run and no other: the command, its report and the keys after a failure are all bound to it
    const run = runtime
    this.switching.add(key)
    const at = Date.now()
    try {
      // already on it: nothing is typed, and nothing later is claimed as this change
      if (findModel(kind, runtimeModel(this.chats.runtimeOf(key)))?.id === chosen.id) return { ok: true, model: chosen.label }
      const sent = await this.agents.send(key, command, { command: true, idle: true })
      // it went into the outbox rather than the terminal (still starting, a menu, a turn): take it back, so nothing
      // changes later, after this has said it did not
      if (sent.waiting) {
        this.agents.drop(key, sent.item.id)
        await this.closeModelPicker(key, run)
        return { ok: false, error: "It isn't taking commands right now: nothing changed." }
      }
      // a restart or a replacement while the command was going in: its report is not this run's
      if (runtimeToken(this.agents.record(key)) !== run) return { ok: false, error: "Its agent changed while the model was changing: nothing was verified." }
      const changed = await this.modelSettles(key, chosen.id, at, run)
      this.emit('chat', key)
      if (changed) return { ok: true, model: chosen.label }
      // a picker it opened instead waits for keys: close it, so the next message goes in
      await this.closeModelPicker(key, run)
      const now = findModel(kind, runtimeModel(this.chats.runtimeOf(key)))
      return { ok: false, error: now && now.id !== chosen.id ? `The CLI is on ${now.label} instead: nothing changed.` : "Its CLI didn't report the change: nothing changed." }
    } finally {
      this.switching.delete(key)
    }
  }

  /** wait for this session's own report of the exact model, and only that: a hook or another run's value is no proof,
   *  and a different model or none before the bound is a change that did not happen */
  private async modelSettles(key: string, id: string, after: number, run: string): Promise<boolean> {
    const kind = this.agents.record(key)?.kind ?? ''
    const settled = () => {
      if (runtimeToken(this.agents.record(key)) !== run) return false
      const seen = this.chats.runtimeOf(key)
      return !!seen && seen.source === 'session' && seen.at >= after && namesModel(kind, runtimeModel(seen), id)
    }
    for (const end = Date.now() + this.modelWait; Date.now() < end; await new Promise((r) => setTimeout(r, this.modelPoll))) {
      this.chats.pull(key)
      if (settled()) return true
      // a turn or a prompt started meanwhile: it never settles this way, and the old model stays
      if (this.agents.status(key) === 'working' || this.agents.status(key) === 'blocked') return false
      if (runtimeToken(this.agents.record(key)) !== run) return false
    }
    this.chats.pull(key)
    return settled()
  }

  /** step back out of a picker a rejected in-place change opened, so the chat's next message goes in. Never into a turn
   *  or a prompt the agent put up itself: those are the human's to answer. */
  private async closeModelPicker(key: string, run?: string) {
    for (let i = 0; i < 2; i++) {
      if (run && runtimeToken(this.agents.record(key)) !== run) return
      const st = this.agents.status(key)
      if (st === 'working' || (st === 'blocked' && this.chats.menu(key))) return
      await this.agents.keys(key, ['esc']).catch(() => undefined)
      await new Promise((r) => setTimeout(r, 150))
    }
  }

  /** a coordinator that runs outside its folder (another machine's started in the main machine's path for it, where
   *  that machine had no such folder, or a home space's that was its machine's coordinator): started again in its own,
   *  with its session, once its turn is over */
  private reseat(key: string) {
    const c = key.includes('/') ? null : this.places.coordinator(key)
    const r = this.agents.record(key)
    const st = this.agents.status(key)
    if (!c || !c.home || !r || r.cwd === c.cwd || this.reseating.has(key) || (st !== 'idle' && st !== 'done') || this.agents.background(key)) return
    // a sleeping coordinator stays asleep: nothing starts it but you
    if (this.places.asleep(key)) return
    this.reseating.add(key)
    this.agents
      .finish(key)
      .then(() => this.coordinator(key))
      .catch(() => undefined)
      .finally(() => this.reseating.delete(key))
  }

  /** an agent Shepherdr keeps running: a space's coordinator it started, or a task's agent while its task goes on */
  private keepsRunning(key: string) {
    const r = this.agents.record(key)
    if (!r || r.finished || this.agents.busy(key) || this.reseating.has(key) || this.peers?.owner(key)) return false
    // a coordinator Shepherdr never starts by itself: one that sleeps, and one whose space opted into sleeping
    if (!key.includes('/') && !this.sleep.mayStartOnItsOwn(key)) return false
    if (!key.includes('/')) return !!this.places.coordinator(key)
    return this.engine.mayRetry(key) && !!this.engine.task(key.split('/')[0])?.worktree
  }

  /**
   * Coordinators and task agents that stopped, or run without the files Shepherdr starts them with now (herdr restored
   * an older command after it restarted): started again, resuming their session, a few times at most (revive.ts)
   */
  async revive(now = Date.now()) {
    if (!this.agents.reachable || now - this.agents.lastReach > 10_000) return
    for (const key of Object.keys(this.agents.records)) {
      if (this.reviving.has(key)) continue
      if (!this.keepsRunning(key)) {
        this.revivals.skip(key)
        continue
      }
      const why = await this.agents.wrong(key)
      if (why === null) continue
      if (!why) this.revivals.fine(key, now)
      else {
        const go = this.revivals.seen(key, now)
        if (go === 'go') void this.relaunch(key, why)
        else if (go === 'give-up') this.gaveUp(key, why)
      }
    }
  }

  private async relaunch(key: string, why: Wrong) {
    // wrong() crossed awaits: sleep may have acquired this space meanwhile.
    if (!this.keepsRunning(key)) return
    this.reviving.add(key)
    // read before it starts: its status once started says it is idle
    const working = this.agents.wasWorking(key) || this.revivals.wasWorking(key)
    try {
      console.error(`shepherdr: ${key}'s agent ${why === 'stale' ? 'runs on outdated settings' : 'stopped'}: starting it again`)
      // its pane still holds it, or its shell: herdr would count that as running
      await this.agents.relaunch(key, why !== 'gone', () => (key.includes('/') ? this.resumeTaskAgent(key) : this.coordinator(key)))
      if (working) await this.agents.send(key, hidden(relaunchedLine(), 'restart'))
    } catch (e) {
      console.error(`shepherdr: couldn't start ${key}'s agent again: ${(e as Error).message}`)
    } finally {
      this.reviving.delete(key)
      this.emit('snapshot')
    }
  }

  /** a message found a pane that no longer holds its agent (agents.ts): nothing was typed. The chat says so once, in
   *  plain words, and the agent is started again now (a few tries at most, revive.ts): what waits goes in once it is
   *  back, with the first message a launch brings. Another program in the terminal is the human's own: it is left
   *  alone, and the message that was refused says which one holds it. */
  private missingAgent(key: string, state: PaneState | 'unknown', program?: string) {
    if (state === 'unknown') return
    // one starting or stopping right now is not started again: what waits goes in once herdr says it is ready
    if (this.agents.busy(key)) return
    const now = Date.now()
    if (now - (this.missingAt.get(key) ?? 0) > 300_000) {
      this.missingAt.set(key, now)
      const text = state === 'other'
        ? `Its terminal is running ${program ?? 'another program'}, not the agent, so nothing was sent. Stop it and try again.`
        : key.includes('/')
          ? 'Its agent isn’t running, so nothing was typed. What was sent waits, and goes in first once it is back (or says so, with Retry, after ten minutes).'
          : 'Its agent isn’t running, so nothing was typed. Starting it again; what was sent waits for it.'
      const id = `missing:${key}:${now}`
      this.chats.post(key, { id, card: { id, text } })
      if (this.watched.includes(key)) this.emit('chat', key)
    }
    void this.reviveNow(key).catch(() => undefined)
  }

  /** A coordinator started again at once, because a message met the pane without it: once per try, never in a loop.
   *  A task's agent waits for its task instead: it comes back when the task is restarted or told to go, and what waited
   *  for it goes in with the first message that launch brings (agents.ts). */
  private async reviveNow(key: string) {
    if (key.includes('/')) return
    if (this.reviving.has(key) || !this.keepsRunning(key)) return
    if (!this.agents.reachable || Date.now() - this.agents.lastReach > 10_000) return
    const why = await this.agents.wrong(key)
    if (!why || why === 'stale') return
    const go = this.revivals.seen(key, Date.now(), true)
    if (go === 'go') await this.relaunch(key, why)
    else if (go === 'give-up') this.gaveUp(key, why)
  }

  /** started again a few times and still not right: its chat says so, with an alert */
  private gaveUp(key: string, why: Wrong) {
    const id = `revive:${key}:${Date.now()}`
    const what = why === 'stale' ? 'keeps running on outdated settings' : 'stopped'
    this.chats.post(key, { id, card: { id, text: `Its agent ${what}, and starting it again didn't help. Restart it from ⋯ → Restart agent.` } })
    if (this.watched.includes(key)) this.emit('chat', key)
    this.alert({ id: randomUUID(), from: 'Shepherdr', title: `${this.chatName(key)} stopped`, body: `Its agent ${what}, and Shepherdr couldn't start it again.`, go: { place: key, focus: id }, tag: `revive:${key}` })
  }

  /** what cut off an agent's last turn, if its log says the provider did */
  private checkCut(key: string) {
    if (!this.agents.record(key) || this.peers?.owner(key)) return
    const cut = this.chats.cutOff(key)
    // An empty recent window during validation is unknown, not a successful turn that resets the retry count.
    if (!this.chats.historyPending(key)) this.retries.seen(key, cut)
  }

  /** an agent can't go on by itself: a task's backup agent takes over, or it waits for you; a coordinator tells you in
   *  its chat, with an alert */
  private cannotGoOn(key: string, r: Retry) {
    if (key.includes('/')) return void this.engine.cantGoOn(key.split('/')[0], r.reason).catch(() => undefined)
    const id = `cut:${r.cut}`
    this.chats.post(key, { id, card: { id, text: `Cut off by its provider: ${r.reason.charAt(0).toLowerCase()}${r.reason.slice(1)}. Write to carry on.` } })
    if (this.watched.includes(key)) this.emit('chat', key)
    this.alert({ id: randomUUID(), from: 'Shepherdr', title: `${this.chatName(key)} stopped`, body: `${r.reason}. ${r.words}`.slice(0, 200), go: { place: key, focus: id }, tag: `cut:${key}` })
  }

  /** news for coordinators: they act on it when the human asked them to, and on Autopilot on their own. News the human
   *  sees as a card in the space's chat gets its coordinator's short reply after it, so a card never ends the chat. The
   *  space's own coordinator hears it, and its machine's home space's while that one is on Autopilot. The main
   *  machine's home space keeps every machine's overview and picks what buzzes: it hears each space's news in one line
   *  (overview()), another machine's over its worker's link. A home space hears another space's news, an answer to a
   *  task it asked for included, only while the human forwards news to it (Settings → Home: see suppressed()) */
  private news(project: string, text: string, kind: 'added' | 'ready' | 'need' | 'done' | 'red' | 'stalled', about?: { task: string; event: string; requester?: string }, card?: Omit<UpdateCard, 'id'>) {
    const projName = this.places.nameOf(project) ?? project
    if (card) {
      const id = `card:${about?.event ?? kind}:${Date.now()}`
      this.chats.post(project, { id, card: { id, ...card } })
      if (this.watched.includes(project)) this.emit('chat', project)
    }
    // its task's card went up just before (a status's news follows its card at once); a second word on it has none
    const seen = !!card || (!!about?.task && this.carded === about.task)
    this.carded = undefined
    const home = placeId.home()
    const main = this.roleOf(home) === 'main'
    // the coordinator that asked for this task (another machine's arrives in about): a home space's news for it is a
    // direct answer to its own request, and forwarded news all the same, so it goes once to that home's mailbox and
    // never through the ambient route, and only while news is forwarded to it
    const requester = about?.task ? this.engine.task(about.task)?.requester ?? about?.requester : about?.requester
    const askedByHome = !!requester && this.isHome(requester) && requester !== project
    for (const id of project === home ? [home] : [project, home]) {
      // a space always hears its own news; a home space another space's only while news is forwarded to it
      if (this.suppressed(id, project)) continue
      // a sleeping coordinator hears none of it, and neither does one whose space opted into sleeping while it is not
      // running: its task cards still show in its chat, and nothing is replayed on wake
      if (!this.sleep.mayTake(id)) continue
      // a home space that asked hears it through its mailbox instead, once
      if (askedByHome && id === requester) continue
      const mode = this.places.mode(id)
      if (mode === 'regular' && kind === 'added') continue
      if (id === home && id !== project) {
        if (main) {
          // its event rules looked at in overview()
          this.overview(projName, { place: project, line: text, kind, about })
          continue
        }
        // the space's own coordinator is awake for it: another machine's home space, off Autopilot, would only say the same again
        if (mode === 'regular') continue
      }
      const prefix = id === project ? '' : `${projName}: `
      if (!this.wakes(id, this.happened(kind, project, text, about?.task), `${prefix}${text}`)) continue
      const act = mode === 'regular' ? ' Act on it if the human asked you to handle such things.' : ' Act on it by your Autopilot rules.'
      const tail =
        id === project && seen
          ? `${act} A card in this chat already shows the human the news${kind === 'need' ? ', and lets them answer the task right there (you hear when they do)' : ''}: ${REPLY_AFTER_CARD}`
          : kind === 'done'
            ? ' A card in the space’s chat already tells the human. Check for a next step (a task waiting for it, a failure, a question); if there is none, reply with only <no-reply>reason</no-reply>.'
            : mode === 'regular'
              ? ' Act on it if the human asked you to handle such things; otherwise tell the human what matters in a line or two. Nothing matters: reply with only <no-reply>reason</no-reply>.'
              : ' Act on it by your Autopilot rules. Nothing worth saying: reply with only <no-reply>reason</no-reply>.'
      // another space's news for a home space is a forwarded line: its id lets it be taken back while forwarding is off
      const forwarded = id !== project && this.isHome(id) ? { cid: `forwarded-news:${randomUUID()}` } : {}
      this.agents.send(id, hidden(`${prefix}${text}.${tail}`, 'news', about), { ensure: () => this.coordinator(id), generation: this.pilotOf(id)?.id, ...forwarded }).catch(() => undefined)
    }
    // Owner and home already heard above. The main home already receives the overview over the worker link, except for
    // a task it asked for, which the mailbox carries once instead. A home space's line is posted only while news is
    // forwarded to it, so nothing waits in a mailbox to be said the moment it is turned on; the setting is Everywhere's
    // one value, and a machine's copy of it follows the main machine's within seconds.
    const mainHome = requester && !BOX ? placeId.home() : undefined
    if (requester && requester !== project && (askedByHome || requester !== mainHome) && !this.suppressed(requester, project)) {
      this.requestedNews.post({ to: requester, from: project, text, task: about!.task, event: about!.event })
      void this.drainRequestedNews()
    }
    // for the main machine's home space, when this is another machine's worker: its link carries it there (app.ts; the
    // main machine has no link, and hears its own above). A home requester rides in about so the main can keep it to
    // the mailbox rather than the overview.
    this.emit('news', { place: project, line: text, kind, about: requester && about ? { ...about, requester } : about })
    // one event each: a task that went wrong is failed, not needs-you too
    this.fireTaskAutomations(this.happened(kind, project, text, about?.task), project, about?.task)
  }

  private async drainRequestedNews() {
    if (this.drainingNews) return
    this.drainingNews = true
    try {
      // what a home space was sent while news was forwarded to it, and it is not now, is not kept for when it is again
      this.dropSuppressedNews()
      await this.requestedNews.drain(
        (chat) => chat.startsWith(`p:${HOST}:`),
        async (n) => {
          // Removed spaces and invented identities must not start a coordinator or receive task details.
          if (!this.places.find(n.to) || !this.agents.record(n.to) || this.agents.record(n.to)?.finished) return
          // a sleeping coordinator's copy is taken with the drain, never kept to be replayed on wake
          if (!this.sleep.mayTake(n.to)) return
          // A home space that asked hears it here, on any machine, while news is forwarded to it: the overview skips
          // these, so this is its one copy. Off, the drain takes its copy with it, rather than keeping it for later.
          if (this.suppressed(n.to, n.from)) return
          const kind = ({ added: 'added', ready: 'ready', 'needs-you': 'need', merged: 'done', closed: 'done', stalled: 'stalled' } as const)[n.event as 'ready'] ?? 'need'
          if (!this.wakes(n.to, this.happened(kind, n.from, n.text, n.task), `${n.from}: ${n.text}`)) return
          const words = `${n.from}: ${n.text}. You requested this task. Its owning coordinator still handles it. Act only within the human's request; otherwise reply with only <no-reply>reason</no-reply>.`
          await this.agents.send(n.to, hidden(words, 'news', { task: n.task, event: n.event }), { cid: `requested-news:${n.id}`, ensure: () => this.coordinator(n.to) })
        },
      )
    } catch { /* keep it on disk until herdr/the coordinator can receive it */ }
    finally { this.drainingNews = false }
  }

  /** a space at the root of its machine: its coordinator keeps an eye on the machine, and hears other spaces' news only
   *  while the human forwards news to it (Settings → Home → Forwarded news) */
  private isHome(id: string) {
    return id.endsWith(`:${HOME_KEY}`)
  }

  /** is this news kept from `id`: another space's news, for a home space, while forwarding is off. A space's own news,
   *  any other space's news, a normal space's answer to a task it asked for, and machine health are never kept */
  private suppressed(id: string, from: string) {
    return id !== from && this.isHome(id) && !this.forwarded()
  }

  /** whether news is forwarded to a home space, as the main machine has it now: the setting is Everywhere's one value,
   *  and a worker's own copy follows the main machine's within seconds, so a worker reads the main machine's file (it
   *  has it, read only, at SHEPHERDR_SHARED_HOME) rather than decide from a value that may be a few seconds old */
  private forwarded() {
    const all = this.mirror ? sharedEverywhere() : null
    return all ? all['home.forwardedNews'] !== 'off' : this.settings.forwardedNews()
  }

  /** a home space's news line already waiting to be typed is forwarded news too: while forwarding is off it is taken
   *  out of the outbox, not said the moment the human turns it on (a mailbox item goes in drain, and acceptInput checks
   *  again before one is typed) */
  private dropSuppressedNews() {
    if (this.forwarded()) return
    this.agents.dropWhere((o) => queuedNews(o.cid) && this.isHome(o.key))
  }

  /** news for the main machine's home space from another space, on any machine: its first line only, since that
   *  space's own coordinator has the whole of it and acts on it; this one keeps the overview and picks what buzzes */
  private overview(from: string, n: Overview) {
    const home = placeId.home()
    // this home's own requested task arrives through requested news, once; another home's still feeds the overview
    if (n.about?.requester === home && n.about.requester !== n.place) return
    // machine health always reaches the main home space; another space's news only while forwarding is on
    if (n.kind !== 'health' && !this.forwarded()) return
    if (n.kind === 'added' && this.places.mode(home) === 'regular') return
    const line = clip(n.line.split('\n')[0].replace(/\.$/, ''), OVERVIEW_MAX)
    if (!this.wakes(home, n.kind === 'health' ? { event: 'health' } : this.happened(n.kind, n.place, n.line, (n.about as { task?: string } | undefined)?.task), `${from}: ${line}`)) return
    const tail = ' Its own coordinator has the whole of it. If it can’t wait, alert the human with shepherdr alert (--task <id> when it is about a task) and say why; otherwise reply with only <no-reply>reason</no-reply>.'
    const forwarded = n.kind === 'health' ? {} : { cid: `forwarded-news:${randomUUID()}` }
    this.agents.send(home, hidden(`${from}: ${line}.${tail}`, n.kind === 'health' ? 'health' : 'news', n.about), { ensure: () => this.coordinator(home), ...forwarded }).catch(() => undefined)
  }

  /** another machine's news, from its worker: its space by the name the human sees, or the machine for its health */
  private peerNews(machine: string, n: Overview) {
    if (this.roleOf(placeId.home()) !== 'main') return
    this.overview(n.kind === 'health' ? `Machine ${machine}` : `${machine} · ${this.chatName(n.place)}`, n)
  }

  /* ---------- heartbeat ---------- */

  /** a space's folder key: its name as added, or a home space's ~ */
  private spaceKey(id: string) {
    return id === placeId.home() ? '~' : this.places.space(id)?.name
  }

  /** the level a space's own defaults are set at */
  private levelOf(id: string): Level {
    const key = this.spaceKey(id)
    return key ? { space: key } : 'machine'
  }

  /** what a space's coordinator does: its space's work; a home space's also its machine's; the main machine's home
   *  space's also every machine's overview */
  private roleOf(id: string): 'space' | 'home' | 'main' {
    if (id !== placeId.home()) return 'space'
    return BOX ? 'home' : 'main'
  }

  /** is a coordinator free for its heartbeat: its turn over (or not started), nothing it runs in the background, and
   *  nothing waiting to go in */
  private idle(id: string) {
    const st = this.agents.status(id)
    return (st === 'idle' || st === 'done' || st === 'gone') && !this.agents.background(id) && !this.agents.waiting(id).length
  }

  /** each coordinator on Autopilot that runs here gets its heartbeat once one is due and it is idle (heartbeat.ts) */
  heartbeat(now = Date.now()) {
    if (!has('autopilot') || !this.agents.reachable) return
    for (const p of this.placeList()) {
      if (p.mode !== 'autopilot' || this.peers?.owner(p.id)) continue
      if (this.pilots.busy(p.id) || this.pilotOf(p.id)?.state !== 'on') continue
      const h = this.settings.heartbeat(this.levelOf(p.id))
      if (!this.heartbeats.due(p.id, h.time, h.zone, now) || !this.idle(p.id)) continue
      void this.wakePilot(p.id, 'Schedule', now).catch(() => undefined)
    }
  }

  /** does news wake this coordinator at once: always off Autopilot; on it, when its heartbeat's event rules name it.
   *  News they don't name waits for its next heartbeat */
  private wakes(id: string, h: Happened, line: string) {
    if (this.pilots.busy(id)) { this.heartbeats.hold(id, line); return false }
    if (this.places.mode(id) !== 'autopilot') return true
    const r = this.pilotOf(id)
    if (!r || r.state !== 'on') { this.heartbeats.hold(id, line); return false }
    if (matches(this.settings.heartbeat(this.levelOf(id)).on, h)) {
      try { this.pilots.wake(r, `Event: ${h.event}`); return true }
      catch (e) { r.state = 'failed'; r.error = (e as Error).message; this.pilots.save(); void this.stopPilotAgents(r, false); this.heartbeats.hold(id, line); return false }
    }
    this.heartbeats.hold(id, line)
    return false
  }

  /** what a piece of news is, to match against event rules: its event, and its space and task */
  private happened(kind: string, project: string, text: string, task?: string): Happened {
    const t = task ? this.engine.task(task) : undefined
    const event: TriggerEvent = kind === 'need' ? (/needs you: Went wrong/.test(text) ? 'failed' : 'needs-you') : kind === 'done' ? 'merged' : kind === 'red' ? 'main-red' : (kind as TriggerEvent)
    return { event, space: this.places.space(project)?.name ?? this.places.nameOf(project) ?? undefined, branch: t?.branch, title: t?.title }
  }

  /* ---------- machine health ---------- */

  /** how many tasks work here, against the limit: "3 of 5 working, 2 held" */
  private workingLine() {
    const max = this.settings.machine().max
    const held = this.engine.heldTasks().length
    return `${this.engine.working()}${max === null ? '' : ` of ${max}`} working${held ? `, ${held} held` : ''}`
  }

  /** this machine's numbers for the screen */
  private healthView() {
    const s = this.health.last
    if (!s || !has('health')) return undefined
    const held = this.engine.heldTasks()
    return {
      meters: meters(s, this.settings.machine(), this.health.told()),
      herdr: this.agents.reachable,
      working: this.engine.working(),
      max: this.settings.machine().max ?? undefined,
      held: held.length,
      heldWhy: held[0] && this.engine.subOf(held[0]),
      at: clock(s.at),
    }
  }

  /**
   * Something crossed its limit, or came back under: a card in the machine's home space's chat, and news for its
   * coordinator with the numbers and what uses it most. Only measured and told: what to do is the coordinator's call.
   */
  private async onHealth(e: HealthEvent) {
    if (!has('health')) return
    const s = e.sample
    const l = this.settings.machine()
    const load = (x: number | null) => +((x ?? 0) * s.cores).toFixed(1)
    const disk = s.disks.reduce((a, d) => (d.pct > a.pct ? d : a), s.disks[0])
    const over: Record<Kind, string> = {
      cpu: `CPU load has stayed over ${load(l.alertLoad)} (${l.alertLoad}× its ${s.cores} cores) for 2 minutes: ${s.load.toFixed(1)} now`,
      memory: `memory is over ${l.alertMemory}%: ${Math.round((s.memUsed / s.memTotal) * 100)}% in use`,
      disk: `${disk?.path === homedir() ? 'home' : disk?.path} is ${disk?.pct}% full (over ${l.alertDisk}%), ${Math.round(disk?.freeGb ?? 0)} GB free`,
      herdr: `herdr isn't answering (since ${clock(e.since ?? Date.now())}), so its agents can't hear anything`,
    }
    const back: Record<Kind, string> = {
      cpu: `CPU load is back under ${load(l.alertLoad)}: ${s.load.toFixed(1)} now`,
      memory: `memory is back under ${l.alertMemory}%`,
      disk: 'disk space is back under its limit',
      herdr: `herdr answers again; it was gone from ${clock(e.since ?? Date.now())} to ${clock(Date.now())}`,
    }
    // on its card, a few words
    const brief: Record<Kind, [string, string]> = {
      cpu: [`CPU load is high: ${s.load.toFixed(1)}`, 'CPU load is back to normal'],
      memory: [`memory is ${Math.round((s.memUsed / s.memTotal) * 100)}% used`, 'memory is back to normal'],
      disk: [`${disk?.path === homedir() ? 'home' : disk?.path} is ${disk?.pct}% full`, 'disk space is back to normal'],
      herdr: ["herdr isn't answering", 'herdr answers again'],
    }
    const words = e.what === 'over' ? over[e.kind] : back[e.kind]
    const machine = placeId.home()
    const id = `health:${e.kind}:${e.what}:${Date.now()}`
    this.chats.post(machine, { id, card: { id, text: brief[e.kind][e.what === 'over' ? 0 : 1], health: { level: e.what === 'over' ? 'over' : 'ok', machine: NAME } } })
    if (this.watched.includes(machine)) this.emit('chat', machine)
    this.emit('snapshot')
    // for the main machine's home space, when this is another machine's worker (as news above), herdr gone too: it
    // still runs
    this.emit('news', { place: machine, line: words, kind: 'health', about: { kind: e.kind, what: e.what } })
    // herdr gone takes its agents with it, coordinators too: they hear of it once it is back
    if (e.kind === 'herdr' && e.what === 'over') return
    // browsers that finished tasks left open go first: a web game in one takes a core or two for nothing
    const swept = e.what === 'over' && (e.kind === 'cpu' || e.kind === 'memory') ? await this.sweepBrowsers().catch(() => []) : []
    const procs = e.kind === 'cpu' || e.kind === 'memory' ? procLines(await topProcs(e.kind), this.engine.tasks.filter((t) => !ended(t)), e.kind) : []
    const what =
      e.what === 'back'
        ? e.kind === 'herdr'
          ? 'Agents it ran may have stopped with it: check which tasks need writing to again (shepherdr task list).'
          : 'If you paused or held tasks for it, they may go on now.'
        : e.kind === 'disk'
          ? 'Decide what to do: clean up (finished tasks\' leftovers, caches, /tmp), pause tasks, or tell the human.'
          : 'Decide what to do: pause tasks (shepherdr task pause <id>; a message to one lets it go on), queue them after others (shepherdr task queue <id> --after <ids>), or tell the human.'
    const closed = swept.length ? [`Shepherdr closed ${swept.length} shared browser${swept.length > 1 ? 's' : ''} that finished tasks left open (${swept.join(', ')}).`] : []
    const text = [`Machine ${NAME}: ${words}.`, summary(s), `Tasks: ${this.workingLine()}.`, ...closed, ...procs, what].join('\n')
    const mode = this.places.mode(machine)
    if (e.what === 'over') this.fireTaskAutomations({ event: 'health' }, machine)
    if (!this.wakes(machine, { event: 'health' }, `Machine ${NAME}: ${words}`)) return
    const tail = `${mode === 'regular' ? 'Act on it if the human asked you to handle such things.' : 'Act on it by your machine health rules.'} If it can’t wait, alert the human with shepherdr alert and say why. A card in this chat already shows the human the news: ${REPLY_AFTER_CARD}`
    this.agents.send(machine, hidden(`${text}\n${tail}`, 'health', { kind: e.kind, what: e.what }), { ensure: () => this.coordinator(machine) }).catch(() => undefined)
  }

  /** a task now waits on you, is done, or stalled: one small update card in its space's chat, one line of a few
   *  words; its summary is in the task (the main machine's home space's coordinator picks what buzzes) */
  private onCard(t: TaskRec, status: TaskStatus, sub: string) {
    const id = status === 'work' ? `card:${t.id}:stalled:${Date.now()}` : `card:${t.id}:${t.posted}`
    const text = status === 'done' ? (t.closed ? 'is done, nothing to merge' : 'is merged') : status === 'ready' ? 'is ready to merge' : status === 'work' ? sub : `needs you: ${sub}`
    this.chats.post(t.project, { id, card: { id, task: t.id, status, text, pr: t.pr } })
    this.carded = t.id
    if (this.watched.includes(t.project)) this.emit('chat', t.project)
    // what it asks, kept on its card though no one looks yet
    else if (status === 'need') this.withAsks(this.chats.chat(t.project))
  }

  /** what a task's alert says and where it opens: its open card, else its last reply; a done task's card */
  private taskAlert(t: TaskRec, status = this.engine.statusOf(t), sub = this.engine.subOf(t, status)) {
    const shown = status === 'need' || status === 'ready' || status === 'done' ? status : 'need'
    return taskAlert(t, shown, sub, { task: this.chats.chat(`${t.id}/Agent`), project: status === 'done' ? this.chats.chat(t.project) : undefined })
  }

  alert(a: Alert) {
    if (has('alerts')) this.emit('alert', a)
  }

  /* ---------- automations ---------- */

  private fireTaskAutomations(h: Happened, project: string, task?: string) {
    // a task an automation added sets off no automation on being added: one could add tasks without end
    if (h.event === 'added' && task && this.engine.task(task)?.by.startsWith(BY_AUTOMATION)) return
    for (const a of this.automations.on(h, project)) this.fire(a)
  }

  private runSchedules() {
    for (const a of this.automations.dueNow(this.settings.zone())) this.fire(a, true)
  }

  /** an automation runs (timed: on its time rule): a new task from its template, with a fresh agent of its own */
  private fire(a: Automation, timed = false) {
    const p = this.places.space(a.place)
    try {
      if (!p) throw new Error('Its space is gone')
      const t = this.engine.add({ project: p.name, title: a.task.title, desc: a.task.desc, by: `${BY_AUTOMATION} “${a.name}”`, agent: a.task.agent })
      this.automations.fired(a, { task: t.id }, Date.now(), timed)
      return t
    } catch (e) {
      this.automations.fired(a, { error: (e as Error).message }, Date.now(), timed)
      this.emit('snapshot')
      return undefined
    }
  }

  /** a space's automation: added (by the command only), paused or on again, run now, removed */
  private automation(place: string, op: 'add' | 'pause' | 'resume' | 'run' | 'remove', name: string | undefined, to?: { name: string; when?: string; on?: string; title: string; brief?: string; agent?: Template['agent'] }) {
    if (!this.places.space(place)) throw new Error('Automations add tasks to a space with a repo: pick one (--space NAME)')
    if (op === 'add') {
      const t = to!
      const task: Template = { title: checkTitle(t.title), ...(t.brief?.trim() ? { desc: t.brief.trim() } : {}), ...(t.agent ? { agent: t.agent } : {}) }
      const time = t.when?.trim() ? timeRule(t.when) : 'off'
      const on = t.on?.trim() ? eventRules(t.on) : []
      if (!t.name?.trim()) throw new Error('An automation needs a name')
      const x = this.automations.add({ place, name: t.name.trim(), trigger: { ...(time !== 'off' ? { time } : {}), ...(on.length ? { on } : {}) }, task })
      this.emit('snapshot')
      return x
    }
    const x = this.automations.find(place, name ?? '')
    if (!x) throw new Error(`No automation “${name}” here`)
    if (op === 'remove') this.automations.remove(place, x.name)
    else if (op === 'run') {
      const t = this.fire(x)
      if (!t) throw new Error(x.runs?.at(-1)?.error ?? 'It could not add its task')
      this.emit('snapshot')
      return t
    } else this.automations.pause(place, x.name, op === 'resume')
    this.emit('snapshot')
    return x
  }

  /* ---------- acting ---------- */

  async act(a: Action): Promise<unknown> {
    const peer = this.peers?.ownerOfAction(a)
    if (peer) return this.peers!.act(peer, a)
    return this.actLocal(a)
  }

  private async actLocal(a: Action): Promise<unknown> {
    switch (a.type) {
      case 'send': {
        // a slash command goes into the CLI as you typed it, for the CLI to run: no picked task agent rides on it (a
        // screen keeps its pick in the box for the next message instead)
        if (isCommand(a.text) && !a.reply) return this.slashCommand(a.chat, a.text.trim(), a.attachments ?? [], a.cid)
        const space = this.spaceOf(a.chat, a.space)
        if (space) return this.replyHere(space, a)
        const text = this.replying(a.chat, a.text, a.reply)
        // the task agent picked in its message box: checked here, at the one seam it goes in by, and never swapped for another
        const picked = a.target ? await this.pickedTaskAgent(a.chat, a.target, a.mentionAt) : undefined
        return this.send(a.chat, [text, picked].filter(Boolean).join('\n'), a.attachments ?? [], false, a.cid)
      }
      /** what a repository space's coordinator chat offers as a task's agent now: a read of the catalog, starting nothing */
      case 'agent-choices': {
        if (a.chat.includes('/') || !this.places.space(a.chat) || this.places.mode(a.chat) !== 'regular') return { ok: true, choices: [] }
        const kinds = Object.keys(CLI_NAME).filter(this.engine.installed)
        // one of them may still be saying its models (pi does, a moment after it is asked): its pairs show as it answers
        await Promise.all(kinds.map((kind) => modelsOnceKnown(kind)))
        return { ok: true, choices: taskAgentChoices(kinds) }
      }
      /** the models the model button may offer, from the CLI's own catalogue; nothing is started or changed */
      case 'model-choices': {
        const r = this.agents.record(a.chat)
        if (!r) return { ok: true, choices: [] }
        await modelsOnceKnown(r.kind)
        // a CLI that was still saying its models has now said them: this chat's model view is drawn again
        this.emit('chat', a.chat)
        return { ok: true, choices: this.chat(a.chat)?.model?.choices ?? [] }
      }
      case 'model-switch':
        try {
          return await this.switchModel(a.chat, a.model, !!a.restart, a.from, a.runtime)
        } catch (e) {
          return { ok: false, error: (e as Error).message }
        }
      case 'react':
        return this.react(a.chat, a.message, a.emoji)
      case 'answer':
        return this.answer(a)
      case 'dismiss':
        return this.dismiss(a)
      case 'secret': {
        // kept on the main machine, whichever machine it is for: a worker never gets one from the screen
        if (BOX) return { ok: false, error: 'Secrets are kept on the main machine.' }
        const value = a.value === null ? null : String(a.value ?? '').replace(/[\r\n]+$/, '')
        const r = this.vault.set(a.level, a.name, value)
        if (!r.ok) return r
        this.emit('snapshot')
        // the agent that asked for it is told, by name, wherever it runs
        if (a.card && value !== null) await this.act({ type: 'secret-saved', chat: a.card.chat, card: a.card.id, name: a.name, level: a.level })
        return { ok: true }
      }
      case 'secret-saved': {
        const posted = this.chats.log(a.chat).posted.find((x) => x.id === a.card && x.secret?.name === a.name)
        if (!posted?.secret || !this.vault.has(a.level, a.name)) return { ok: false, error: 'That secret is not kept there.' }
        const where = posted.secret.levels.find((l) => l.id === a.level)?.label ?? this.secretLevelName(a.level)
        this.chats.post(a.chat, { id: a.card, secret: { ...posted.secret, saved: where } })
        await this.send(a.chat, line.secret(this.user, a.name, where), [], true)
        this.emit('chat', a.chat)
        return { ok: true }
      }
      case 'artifact-send':
      case 'artifact-note':
      case 'artifact-say': {
        const x = this.artifacts.get(a.artifact)
        if (!x) return { ok: false, error: 'That artifact is gone.' }
        const to = this.keeperOf(x)
        const art = line.artifact(x.title, x.id, a.v)
        if (a.type === 'artifact-send') this.artifacts.sent(x, a.v, a.text)
        const text =
          a.type === 'artifact-send' ? line.artifactSend(this.user, art, a.text) : a.type === 'artifact-say' ? line.artifactSay(this.user, art, a.text) : line.note(this.user, art, a.target, a.note)
        await this.send(to, text, [], true)
        return { to: this.chatName(to) }
      }
      case 'artifact-delete': {
        if (!this.artifacts.remove(a.artifact)) return { ok: false, error: 'That artifact is gone.' }
        this.emit('snapshot')
        return {}
      }
      case 'browser-notes': {
        if (!this.browsers || !a.notes?.length) return { ok: false }
        // a shot goes in only from this chat's own inbox, where Mark up saved it
        const inbox = join(boxDir(), 'inbox', chatDir(a.chat))
        const notes = a.notes.map((n) => ({ comment: String(n.comment ?? ''), pick: { ...n.pick, shot: n.pick.shot && dirname(n.pick.shot) === inbox && /^[\w-]+-note-[\w-]+\.png$/.test(n.pick.shot.split('/').pop()!) ? n.pick.shot : undefined } }))
        const shots = notes.map((n) => n.pick.shot).filter((x): x is string => !!x)
        await this.send(a.chat, line.browserNotes(this.user, { url: a.url, title: a.title, viewport: a.viewport }, notes), shots, true)
        return {}
      }
      /** the human stops an exchange from either of its two chats: only what is not yet delivered is cancelled */
      case 'exchange-stop':
        return this.exchange.stopByHuman(a.chat, a.thread)
      case 'automation':
        try {
          // the screen only pauses, runs or removes one: agents add and change them, through the command
          if (!['pause', 'resume', 'run', 'remove'].includes(a.op)) throw new Error('Ask the coordinator in the chat to add or change an automation')
          this.automation(a.place, a.op, a.name)
          return { ok: true }
        } catch (e) {
          return { ok: false, error: (e as Error).message }
        }
      case 'mode': {
        const mode = asMode(a.mode)
        if (!mode) return { ok: false, error: 'No such mode.' }
        if (mode === 'autopilot' && !has('autopilot')) return { ok: false, error: 'Autopilot is not in the plugin list.' }
        try { await this.switchPilot(a.place, mode, a.keepWorkers); return { ok: true } }
        catch (e) { return { ok: false, error: (e as Error).message } }
      }
      case 'autopilot-run': {
        try { await this.wakePilot(a.place, 'Run now'); return { ok: true } }
        catch (e) { return { ok: false, error: (e as Error).message } }
      }
      case 'sleep': {
        try { await this.sleep.sleep(a.place, true); return { ok: true } }
        catch (e) { return { ok: false, error: (e as Error).message } }
      }
      case 'wake': {
        try { await this.wakeCoordinator(a.place); return { ok: true } }
        catch (e) { return { ok: false, error: (e as Error).message } }
      }
      case 'model':
      case 'effort':
        return { ok: false, error: 'Use the + menu agent controls and Restart to apply model or effort changes. Chat and work are preserved.' }
      case 'keys':
        // the app's own terminal: a human drives the pane by hand, and sees what it holds (agents.ts: typeKeys)
        await this.agents.typeKeys(a.chat, a.keys)
        return {}
      case 'text':
        await this.agents.typeText(a.chat, a.text)
        return {}
      case 'call':
        return {}
      case 'setting': {
        if (a.key.startsWith('taskIds.')) {
          const p = a.place && this.places.space(a.place)
          if (!p) return { ok: false, error: 'Select a repository space in Settings.' }
          try {
            this.engine.taskIds.ensure(a.place!, p.key)
            p.key = this.engine.taskIds.set(a.place!, a.key, a.value).prefix
            this.places.save()
            this.emit('snapshot')
            return { ok: true }
          } catch (e) { return { ok: false, error: (e as Error).message } }
        }
        if (a.key === 'space.base') {
          if (!a.place || !a.value) return { ok: false, error: 'Choose a repository space and branch.' }
          try {
            await this.places.setBase(a.place, a.value)
            this.emit('snapshot')
            return { ok: true }
          } catch (e) { return { ok: false, error: (e as Error).message } }
        }
        // a plugin's switch: the human's own list, on the main machine
        if (a.key.startsWith(PLUGIN_KEY)) {
          const r = setPluginOn(a.key.slice(PLUGIN_KEY.length), a.value !== 'off')
          if (r.ok) this.emit('snapshot')
          return r
        }
        // a space's HEARTBEAT.md: its own file
        if (a.key === 'heartbeat.md') {
          const at = this.placeList().find((p) => p.id === a.place)
          if (!at) return { ok: false, error: 'No such place.' }
          this.heartbeats.write(at.id, a.value ?? '')
          if (this.places.mode(at.id) === 'autopilot') await this.switchPilot(at.id, 'autopilot', false, true)
          this.emit('snapshot')
          return { ok: true }
        }
        // its level: Everywhere (all, or none), this machine (its m: id), or one of its spaces
        const pr = a.place?.startsWith('p:') ? this.spaceKey(a.place) : undefined
        if (a.place?.startsWith('p:') && !pr) return { ok: false, error: 'No such space.' }
        const r = this.settings.set(a.key, a.value, pr ? { space: pr } : a.place?.startsWith('m:') ? 'machine' : 'all')
        if (r.ok) { this.settingChanged(a.key); if (a.key.startsWith('autopilot.') || /^coordinator\.(agent|model|effort)$/.test(a.key)) await this.replacePilots(a.place) }
        return r
      }
      case 'archive': {
        const t = this.engine.task(a.chat.split('/')[0])
        if (!t) return { ok: false, error: 'No such task.' }
        if (a.on) await this.engine.archive(t.id)
        else this.engine.unarchive(t.id)
        this.emit('snapshot')
        return { ok: true }
      }
      case 'pin': {
        const t = this.engine.task(a.chat.split('/')[0])
        if (!t) return { ok: false, error: 'No such task.' }
        if (a.on && t.archived) return { ok: false, error: `${t.id} is archived.` }
        this.engine.pin(t.id, a.on)
        this.emit('snapshot')
        return { ok: true }
      }
      case 'pause': {
        const t = this.engine.task(a.chat.split('/')[0])
        if (!t) return { ok: false, error: 'No such task.' }
        try {
          await this.engine.pause(t.id)
        } catch (e) {
          return { ok: false, error: (e as Error).message }
        }
        this.emit('snapshot')
        return { ok: true }
      }
      case 'restart-info': {
        try {
          const x = this.restartable(a.chat)
          return { ok: true, info: restartInfo({ role: x.role, space: x.space, on: x.on, onKnown: !!this.agents.record(a.chat), want: x.want, kinds: Object.keys(CLI_NAME).filter(this.engine.installed), working: this.agents.status(a.chat) === 'working' }) }
        } catch (e) {
          return { ok: false, error: (e as Error).message }
        }
      }
      case 'restart': {
        try {
          if (!a.kind) return { ok: true, on: await this.restart(a.chat, {}) }
          const kind = kindOf(a.kind)
          if (!kind) return { ok: false, error: `No CLI called ${a.kind}.` }
          return { ok: true, on: await this.restart(a.chat, { kind, model: a.model ?? '', effort: a.effort ?? '' }, !!a.save) }
        } catch (e) {
          return { ok: false, error: (e as Error).message }
        }
      }
      case 'close': {
        const t = this.engine.task(a.chat.split('/')[0])
        if (!t) return { ok: false, error: 'No such task.' }
        if (t.closed || t.merged) return { ok: false, error: `${t.id} is Done already (${t.closed ? 'nothing to merge' : 'merged'}).` }
        // work main lacks stays in its worktree and branch, but the screen asks first
        const held = a.force ? [] : await this.engine.holds(t)
        if (held.length) return { ok: false, held: held.map(heldWords) }
        try {
          const { kept } = await this.engine.close(t.id)
          this.emit('snapshot')
          return { ok: true, kept }
        } catch (e) {
          return { ok: false, error: (e as Error).message }
        }
      }
      case 'space-remove': {
        const pr = this.places.space(a.place)
        if (!pr && a.place === placeId.home()) return { ok: false, error: `${this.places.nameOf(a.place)} is ${NAME}'s home space: it can be renamed, not removed.` }
        if (!pr) return { ok: false, error: 'That space is gone already.' }
        try {
          await this.removeSpace(pr.name)
          return { ok: true }
        } catch (e) {
          return { ok: false, error: (e as Error).message }
        }
      }
      case 'read': {
        if (!a.chats || typeof a.chats !== 'object') return { ok: false, error: 'No chats to mark read.' }
        if (this.unread.mark(a.chats)) this.emit('snapshot')
        return { ok: true }
      }
      // a task's guest link: the link, mode, expiry and queue stay in this private, authenticated app
      case 'share-info':
      case 'share-create':
      case 'share-revoke':
      case 'share-queue':
      case 'share-decide':
        return this.shares.act(a as ShareAction, this.guestStatus())
      // guest links set up from the owner's sheet: machine-wide, both values checked before either is kept, and never a
      // task shared by itself. The private app keeps running whatever the listener does
      case 'share-setup': {
        const problem = setupProblem(a)
        if (problem) return { ok: false, error: problem }
        const at = this.settings.pick('guest.port', 'machine')
        const port = this.settings.set('guest.port', String(Number.parseInt(a.port, 10)), 'machine')
        if (!port.ok) return port
        const base = this.settings.set('guest.publicUrl', a.publicUrl.trim(), 'machine')
        if (!base.ok) {
          // never leave half a setup behind: put the port back exactly as it was
          this.settings.set('guest.port', at.from === 'machine' ? at.value : null, 'machine')
          return base
        }
        this.settingChanged('guest.port')
        return this.shares.act({ type: 'share-info', task: a.task }, this.guestStatus())
      }
      case 'rename': {
        const name = typeof a.name === 'string' ? a.name.replace(/\s+/g, ' ').trim() : null
        if (this.places.sections[a.id] || a.id === PINNED) {
          const emoji = a.emoji === undefined ? undefined : asEmoji(a.emoji)
          const bad = emoji === null ? 'One emoji at a time.' : renameSection(this.places.sections, a.id, name ?? '', emoji)
          if (bad) return { ok: false, error: bad }
          this.places.saveSections()
          this.emit('snapshot')
          return { ok: true }
        }
        const { places, machines } = this.listed()
        const m = machines.find((x) => x.id === a.id)
        const p = places.find((x) => x.id === a.id)
        if ((!p && !m) || name === null) return { ok: false, error: 'Nothing to rename.' }
        const emoji = a.emoji === undefined ? undefined : asEmoji(a.emoji)
        if (emoji === null || (emoji !== undefined && !m)) return { ok: false, error: 'Only a machine takes an emoji, one at a time.' }
        if (name.length > NAME_MAX) return { ok: false, error: `A name fits ${NAME_MAX} characters.` }
        if (m && name && machines.some((x) => x.id !== m.id && x.name.toLowerCase() === name.toLowerCase())) return { ok: false, error: `A machine is called ${name} already.` }
        // a space's name follows the space rules, its own on its machine
        const bad = p && name ? nameProblem(name, places.filter((x) => x.machine === p.machine && x.id !== p.id).map((x) => x.name)) : undefined
        if (bad) return { ok: false, error: bad }
        this.places.rename(a.id, name)
        if (emoji !== undefined) this.places.setEmoji(a.id, emoji)
        // an exchange names a space by its place id, so a new name changes its label only
        if (p) this.exchange.changed(p.id)
        this.emit('snapshot')
        return { ok: true }
      }
      case 'order': {
        if (typeof a.under !== 'string' || !Array.isArray(a.ids) || !a.ids.every((x) => typeof x === 'string')) return { ok: false, error: 'No order to keep.' }
        this.places.setOrder(a.under, a.ids)
        this.emit('snapshot')
        return { ok: true }
      }
      case 'move': {
        if (typeof a.id !== 'string' || typeof a.to !== 'string') return { ok: false, error: 'Nothing to move.' }
        const { places, machines } = this.listed()
        const bad = moveSpace(this.places.order, this.places.sections, places, machines, a.id, a.to, typeof a.before === 'string' ? a.before : undefined)
        if (bad) return { ok: false, error: bad }
        this.places.saveSections()
        this.emit('snapshot')
        return { ok: true }
      }
      case 'section': {
        if (a.op === 'delete') {
          if (!this.places.sections[a.id] || a.id === PINNED) return { ok: false, error: a.id === PINNED ? 'Pinned stays.' : 'No such section.' }
          deleteSection(this.places.sections, this.places.order, a.id)
        } else {
          const name = typeof a.name === 'string' ? a.name.replace(/\s+/g, ' ').trim() : ''
          const emoji = a.emoji === undefined ? '' : asEmoji(a.emoji)
          const machine = typeof a.machine === 'string' && a.machine ? a.machine : undefined
          const { machines } = this.listed()
          if (emoji === null) return { ok: false, error: 'One emoji at a time.' }
          if (machine && !machines.some((m) => m.machine === machine)) return { ok: false, error: 'No such machine.' }
          const bad = sectionProblem(this.places.sections, name, machine)
          if (bad) return { ok: false, error: bad }
          const id = newSection(this.places.sections, this.places.order, { name, ...(emoji ? { emoji } : {}), ...(machine ? { machine } : {}) }, machines)
          this.places.saveSections()
          this.emit('snapshot')
          return { ok: true, id }
        }
        this.places.saveSections()
        this.emit('snapshot')
        return { ok: true }
      }
      case 'delete': {
        const t = this.engine.task(a.chat.split('/')[0])
        if (!t) return { ok: false, error: 'No such task.' }
        try {
          const left = await this.deleteTask(t.id, !!a.force)
          return { ok: true, left }
        } catch (e) {
          // the work it holds, in words without its paths ("uncommitted changes"): the screen offers to lose it
          const { message, held, stopped } = e as Error & { held?: string[]; stopped?: boolean }
          if (!held) return { ok: false, error: message }
          return { ok: false, held: held.map(heldWords), stopped }
        }
      }
    }
  }

  /**
   * A human's line is on its way until the returned function is called. Group Sleep never closes an affected pane
   * meanwhile, and waits a moment after delivery for the answer it starts.
   */
  private humanTo(key: string): (in_?: boolean) => void {
    this.arriving.set(key, (this.arriving.get(key) ?? 0) + 1)
    let done = false
    // it went in (or is queued for it): its answer gets the grace, and its idle count starts again. One that never went
    // in (a wake that failed) is the screen's to retry, and says nothing about it being idle
    return (went = true) => {
      if (done) return
      done = true
      const n = (this.arriving.get(key) ?? 1) - 1
      if (n > 0) this.arriving.set(key, n)
      else this.arriving.delete(key)
      if (!went) return
      this.arrived.set(key, Date.now())
      this.sleep.reset(key.includes('/') ? this.engine.task(key.split('/')[0])?.project : key)
    }
  }

  /**
   * The task agent the human picked in a coordinator's message box, checked here at the one seam it goes in by and as
   * the line its coordinator reads beside their words. One that no longer fits (the catalog or the space's mode moved
   * on, the CLI isn't installed) is refused with why, never swapped for another; nothing is launched: only the
   * coordinator adds a task, with these as `shepherdr task add`'s --agent and --model.
   */
  private async pickedTaskAgent(key: string, t: { agent?: string; model?: string }, at?: number): Promise<string> {
    const name = this.places.nameOf(key) ?? key
    // where the label sat in the human's words: what the chat draws inline, never part of the pair or of its checks
    const labelAt = typeof at === 'number' && Number.isFinite(at) && at >= 0 ? Math.floor(at) : undefined
    this.taskAgentHere(key, name)
    const cli = typeof t.agent === 'string' ? t.agent.trim() : ''
    const kind = kindOf(cli)
    if (!kind) throw new Error(`No agent called ${cli || 'that'}: herdr starts ${CLIS.join(', ')}.`)
    const label = CLI_NAME[kind] ?? kind
    // the catalog as it is now: a read on its way is waited for, and one still running refuses rather than vouching for
    // a list that may have moved on (up to 20 s of reading, against this 2.5 s wait)
    await modelsOnceKnown(kind)
    // its space may have changed while that was read: checked again against what is true as it goes in
    this.taskAgentHere(key, name)
    if (modelsPending(kind)) throw new Error(`${label} is still saying which models it has: try again in a moment.`)
    const problem = harnessProblem({ kind })
    if (problem) throw new Error(problem)
    if (!this.engine.installed(kind)) throw new Error(`${label} isn't installed on this machine: pick another task agent.`)
    const catalog = modelsOf(kind)
    const asked = typeof t.model === 'string' ? t.model.trim() : ''
    // a CLI Shepherdr passes no model to is a pair on its own; one with a catalog is only ever the model it offered
    if (!asked) {
      if (catalog) throw new Error(`${label} takes one of its models: pick the task agent again.`)
      // the label its box offered for that pair, so the chat draws the same words back once it is sent
      return line.mention({ agent: kind, label: taskAgentChoices([kind])[0]?.label, at: labelAt })
    }
    if (!catalog) throw new Error(`${label} runs on its own: it takes no model from Shepherdr.`)
    const junk = refuse('task.model', asked)
    if (junk) throw new Error(junk)
    // the exact model its box offered now, from the same list taskAgentChoices offers, never an alias that happens to
    // name one (findModel's older ones included), and never one the catalog can't vouch for
    const offered = catalog.models.find((m) => m.id === asked)
    if (!offered)
      throw new Error(knowsModels(kind) ? `${label} has no model ${asked} any more: pick the task agent again.` : `${label} isn't saying which models it has right now: pick the task agent again in a moment.`)
    const bad = harnessProblem({ kind, model: offered.id })
    if (bad) throw new Error(bad)
    return line.mention({ agent: kind, model: offered.id, label: offered.label, at: labelAt })
  }

  /** whether a picked task agent is taken here at all: a regular repository space's coordinator chat (checked again
   *  after any wait, so a mode or space change while validating is not missed) */
  private taskAgentHere(key: string, name: string) {
    if (key.includes('/') || !this.places.space(key)) throw new Error(`Only a repository space's coordinator takes a task agent: pick one in its chat, or ask ${name} for the task without one.`)
    if (this.places.mode(key) !== 'regular') throw new Error(`${name} is on Autopilot: pick a task's agent in a regular chat.`)
  }

  /** what you write: a coordinator wakes for it (resumed with its memory); a task agent is resumed if it finished */
  private async send(key: string, text: string, files: string[], fromScreen = false, cid?: string) {
    const at = Date.now()
    const lines = files.map((p) => line.attach(this.user, p.split('/').pop()!.replace(/^[a-z0-9]+-/, ''), p))
    const full = [text, ...lines].filter(Boolean).join('\n')
    if (!full) return {}
    // taken before the first await: a sleep that looks meanwhile sees these words on their way
    const done = this.humanTo(key)
    let went = false
    try {
      await this.wakeForSend(key)
      // a task held before it ever started has no agent: what you write starts it now, on its brief and your words
      if (key.includes('/') && this.engine.unstarted(key.split('/')[0])) {
        await this.engine.tell(key.split('/')[0], full)
        this.emit('chat', key)
        return { waiting: true, at }
      }
      const ensure = key.includes('/') ? () => this.resumeTaskAgent(key) : () => this.startCoordinator(key)
      // you wrote in its chat: a sleeping coordinator wakes for it, once, before the words go in, so they are typed one time
      if (!key.includes('/') && this.sleep.isAsleep(key)) await this.startCoordinator(key)
      else if (!key.includes('/') && this.agents.status(key) === 'gone') await this.coordinator(key).catch(() => undefined)
      const r = await this.agents.send(key, full, { ensure, cid })
      went = true
      if (key.includes('/')) this.engine.youWrote(key)
      void fromScreen
      this.emit('chat', key)
      // at: when it began to go in, by this machine's clock: the log has it after that (a screen matching what it sent
      // without the id goes by it)
      return { waiting: r.waiting, waitsFor: r.waitsFor, at }
    } finally {
      done(went)
    }
  }

  /** a slash command you typed: into the CLI as typed, once its turn is over, and no answer to a card or go for a
   *  queued task. Files with it follow as a message of their own. */
  private async slashCommand(key: string, text: string, files: string[], cid?: string) {
    // a task held before it ever started has no CLI yet: your words start it
    if (key.includes('/') && this.engine.unstarted(key.split('/')[0])) return this.send(key, text, files, false, cid)
    const at = Date.now()
    const done = this.humanTo(key)
    let went = false
    try {
      await this.wakeForSend(key)
      const ensure = key.includes('/') ? () => this.resumeTaskAgent(key) : () => this.startCoordinator(key)
      if (!key.includes('/') && this.sleep.isAsleep(key)) await this.startCoordinator(key)
      else if (!key.includes('/') && this.agents.status(key) === 'gone') await this.coordinator(key).catch(() => undefined)
      const r = await this.agents.send(key, text, { ensure, cid, idle: true, command: true })
      went = true
      if (key.includes('/')) this.engine.youWrote(key, { go: false })
      if (files.length) await this.send(key, '', files)
      this.emit('chat', key)
      return { waiting: r.waiting, waitsFor: r.waitsFor, at }
    } finally {
      done(went)
    }
  }

  /** your words as a reply to a message, quoting its start (a file by its name); plain words when it is gone */
  private replying(key: string, text: string, reply?: string) {
    if (!reply) return text
    const m = this.chats.chat(key).messages.find((x) => x.id === reply)
    const art = !m?.text && m?.artifact && this.artifacts.get(m.artifact.id)
    const quoted = m?.text ?? m?.file?.name
    if (!quoted && !art) return text
    const l = art ? line.replyArtifact(this.user, line.artifact(art.title, art.id, m.artifact!.v), text) : line.reply(this.user, quoted!, text)
    rememberReply(l, reply)
    return l
  }

  /** Only a direct human Send wakes a task's space; automatic input never crosses this seam. */
  private async wakeForSend(key: string) {
    if (!key.includes('/')) {
      if (this.sleep.isAsleep(key)) await this.startCoordinator(key)
      return
    }
    const t = this.engine.task(key.split('/')[0])
    if (t && (this.sleep.taskAsleep(t.project, key) || (!this.places.asleep(t.project) && this.sleep.isAsleep(t.project))))
      await this.sleep.wake(t.project, { quiet: true })
  }

  private resumeTaskAgent(key: string) {
    return this.engine.resume(key.split('/')[0])
  }

  private async react(key: string, messageId: string, emoji: string) {
    if (!has('reactions')) return { ok: false }
    const chat = this.chats.chat(key)
    const m = chat.messages.find((x) => x.id === messageId)
    // an artifact's card by its title, id and the version posted
    const art = !m?.text && !m?.file && m?.artifact && this.artifacts.get(m.artifact.id)
    if (!m || !(m.text || m.file || art)) return { ok: false }
    const mine = m.reactions?.find((r) => r.emoji === emoji && (r.by === 'me' || r.by === 'both'))
    // a file is named with its path: two files may share a name
    const f = m.text ? undefined : m.file
    const text = art
      ? (mine ? line.unreactArtifact : line.reactArtifact)(this.user, emoji, line.artifact(art.title, art.id, m.artifact!.v))
      : f
        ? (mine ? line.unreactFile : line.reactFile)(this.user, emoji, f.name, f.path)
        : (mine ? line.unreact : line.react)(this.user, emoji, m.text!)
    const done = this.humanTo(key)
    try {
      await this.agents.send(key, text, { reaction: { message: messageId, emoji }, ensure: key.includes('/') ? () => this.resumeTaskAgent(key) : () => this.coordinator(key) })
      done()
    } catch (e) {
      done(false)
      throw e
    }
    this.emit('chat', key)
    return {}
  }

  /** One dismissal delivery per card, shared by concurrent requests from its copies. */
  private dismissals = new Map<string, Promise<{ ok: boolean }>>()

  private async dismiss(a: Extract<Action, { type: 'dismiss' }>): Promise<{ ok: boolean; error?: string }> {
    const key = a.chat
    const qid = a.question
    const token = `${key}:${qid}`
    const pending = this.dismissals.get(token)
    if (pending) return pending
    const q = this.chats.log(key).posted.find((p) => p.question?.id === qid)?.question
    if (!qid.startsWith('ask:') || !q) return { ok: false, error: 'Only a Shepherdr question card can be dismissed.' }
    const sent = q.sent ?? this.chats.log(key).answers[qid]
    // A retry after a lost reply or reload acknowledges the same dismissal, without a second event.
    if (sent === QUESTION_DISMISSED) return { ok: true }
    if (sent !== undefined) return { ok: false, error: 'This card is answered already.' }
    const delivery = (async () => {
      // Close only once the event is accepted (delivered or durably queued). This is an agent event,
      // not an expiring screen message: no screen cid, so a held event stays queued until it can go in.
      await this.send(key, line.dismiss(this.user, qid, q.title), [], true)
      q.sent = QUESTION_DISMISSED
      const space = this.spaceOf(key, a.space)
      this.chats.answer(key, qid, QUESTION_DISMISSED, undefined, space)
      if (space) this.dismissedHere(space, key)
      this.emit('chat', key)
      this.emit('snapshot')
      return { ok: true }
    })()
    this.dismissals.set(token, delivery)
    try {
      return await delivery
    } finally {
      this.dismissals.delete(token)
    }
  }

  private menuAnswers = new Set<string>()
  /** answers to a CLI's own question being typed now, by question id: a second tap is refused */
  private answering = new Set<string>()

  /** each question of a card that asked several, answered on it: its answer kept on the part, and the line it goes to the
   *  agent on (with its question, under the card's title). Every question is required unless the card said it is optional */
  private answerParts(q: Question, a: Extract<Action, { type: 'answer' }>): { lines: string[]; summary: string } | { error: string } {
    const answers = a.parts ?? []
    const lines: string[] = []
    const said: string[] = []
    const kept: { i: number; sent?: number; picks?: number[]; text?: string }[] = []
    for (const [i, part] of (q.parts ?? []).entries()) {
      const pick = answers[i] ?? {}
      const picks = part.multi ? (pick.choices ?? []) : pick.choice !== undefined && pick.choice >= 0 ? [pick.choice] : []
      const words = pick.other?.trim()
      if (!picks.length && !words) {
        if (part.optional) continue
        return { error: `Answer “${part.title}” before sending: every question on this card is required unless it says optional.` }
      }
      const text = words || picks.map((j) => part.choices[j]?.label).filter(Boolean).join(', ')
      kept.push({ i, sent: words ? -1 : (picks[0] ?? -1), ...(part.multi ? { picks } : {}), text })
      lines.push(line.answer(this.user, part.title, text, q.title))
      said.push(`${part.title} → ${text}`)
    }
    // a card whose questions are all optional still says something: an answer, or the note
    if (!kept.length && !a.note?.trim()) return { error: 'Answer one question before sending, or write a note: this card takes nothing back otherwise.' }
    for (const k of kept) Object.assign(q.parts![k.i], { sent: k.sent, ...(k.picks ? { picks: k.picks } : {}), ...(k.sent === -1 ? { said: k.text } : {}) })
    return { lines, summary: said.join(' · ') || a.note!.trim() }
  }

  private async answer(a: Extract<Action, { type: 'answer' }>) {
    const key = a.chat
    const qid = a.question
    // answered on its copy in the space's chat: the task's chat says so, as does the copy
    const space = this.spaceOf(key, a.space)
    // a notification's button: only the card the chat still ends on, unanswered
    if (a.fromAlert && !openCards(this.chats.chat(key)).some((m) => m.question.id === qid)) return { ok: false, error: 'This card no longer waits on you.' }
    // a menu in the terminal: the keys that pick the choice
    if (qid.startsWith('menu:')) {
      await this.chats.readMenu(key, true)
      const menu = this.chats.menu(key)
      if (!menu || menuId(key, menu) !== qid) return { ok: false, error: 'The terminal prompt changed. Read the new card before answering.' }
      const keys = menuKeys(menu, a.choice, a.choices)
      if (!keys) return { ok: false, error: 'Choose one of the options on the card.' }
      // Lock this prompt across concurrent taps, and hold typed messages while its answer is checked.
      if (this.menuAnswers.has(key)) return { ok: false, error: 'Your answer is still being checked.' }
      this.menuAnswers.add(key)
      try {
        await this.agents.keys(key, keys)
        let changed = false
        for (let i = 0; i < 8; i++) {
          await new Promise((r) => setTimeout(r, 350))
          await this.agents.refresh()
          await this.chats.readMenu(key, true)
          const next = this.chats.menu(key)
          if (!next || menuId(key, next) !== qid) { changed = true; break }
        }
        if (!changed) {
          const error = 'The terminal still shows this prompt. Try again or open the terminal.'
          this.chats.post(key, { id: `menu-failed:${Date.now()}`, card: { id: `menu-failed:${Date.now()}`, text: error } })
          this.emit('chat', key)
          return { ok: false, error }
        }
        const said = menu.multi ? (a.choices?.length ? a.choices.map((i) => menu.choices[i]).join(', ') : menu.reject) : menu.choices[a.choice]
        this.chats.post(key, { id: `menu-answer:${Date.now()}`, who: 'you', answered: `Answered “${menu.title}”`, elsewhere: space ? this.chats.answeredIn(space) : undefined, text: said })
        if (space) this.answeredHere(space, key, menu.title, said ?? '')
        if (a.note) await this.agents.send(key, a.note)
      } finally {
        this.menuAnswers.delete(key)
        void this.agents.deliver(key)
      }
      // an answer in the CLI's own menu (a permission) is no go for a queued task
      this.engine.youWrote(key, { go: false })
      this.emit('chat', key)
      return { ok: true }
    }
    // Shepherdr's own choice card: the answer goes in as one chat line
    const posted = this.chats.log(key).posted.find((p) => p.question?.id === qid)
    if (posted?.question) {
      const q = posted.question
      if (this.dismissals.has(`${key}:${qid}`)) return { ok: false, error: 'This card is being dismissed.' }
      // answered already (in the app, by typing, or an old alert's button): never a second answer
      const prior = q.sent ?? this.chats.log(key).answers[qid]
      if (prior !== undefined) return { ok: false, error: prior === QUESTION_DISMISSED ? 'This card is dismissed already.' : 'This card is answered already.' }
      // a card asking several questions: each answered on it, all sent at once, each on its own answer line
      if (q.parts) {
        const answered = this.answerParts(q, a)
        if ('error' in answered) return { ok: false, error: answered.error }
        q.sent = -1
        this.chats.answer(key, qid, -1, undefined, space)
        if (space) this.answeredHere(space, key, q.title, answered.summary)
        await this.send(key, `${answered.lines.join('\n')}${a.note ? `\n${a.note}` : ''}`, [], true)
        this.emit('snapshot')
        return { ok: true }
      }
      const labels = (a.choices ?? [a.choice]).map((i) => q.choices[i]?.label).filter(Boolean)
      const answer = a.other || labels.join(', ')
      q.sent = a.choice
      this.chats.answer(key, qid, a.choice, a.other, space)
      if (space) this.answeredHere(space, key, q.title, answer)
      await this.send(key, `${line.answer(this.user, q.title, answer)}${a.note ? `\n${a.note}` : ''}`, [], true)
      this.emit('snapshot')
      return { ok: true }
    }
    // the CLI's own question tool (AskUserQuestion, request_user_input): keys in its own menu
    const open = this.chats.openQuestion(key)
    // only the question still asked, and only a part of it not answered yet: an old alert's button can't answer the next
    if (open && (qid === open.id || qid.startsWith(`${open.id}:`)) && this.chats.log(key).answers[qid] === undefined) {
      // a second tap (the app and an alert's button) waits for this one to be checked and counted
      if (this.answering.has(qid)) return { ok: false, error: 'Your answer is still being checked.' }
      const idx = qid === open.id ? undefined : qid.slice(open.id.length + 1)
      const item = open.items[Number(idx ?? 0)]
      const keys: string[] = []
      if (a.other) keys.push(String((item?.options.length ?? 0) + 1))
      else if (item?.multiSelect) {
        for (const c of a.choices ?? [a.choice]) keys.push(String(c + 1))
        keys.push('enter')
      } else keys.push(String(a.choice + 1))
      this.answering.add(qid)
      try {
        // the question is only on that CLI's screen: if its pane no longer holds the agent there is nothing to answer,
        // and the card stays answerable rather than being marked answered with nothing typed for it
        const pane = await this.agents.paneOf(key)
        if (pane?.state !== 'agent') {
          this.missingAgent(key, pane?.state ?? 'gone', pane?.program)
          return { ok: false, error: missingWords(key, pane?.state ?? 'gone', pane?.program) }
        }
        await this.agents.keys(key, keys)
        if (a.other) {
          // words meant for the agent: held for its next run when its pane no longer holds it, never typed into another
          if ((await this.agents.text(key, a.other, 'hold')) === 'typed') await this.agents.keys(key, ['enter'])
        }
        // the last question of a form: the CLI asks to submit
        if (Number(idx ?? 0) >= open.items.length - 1 && open.items.length > 1) setTimeout(() => void this.agents.keys(key, ['enter']).catch(() => undefined), 600)
      } finally {
        this.answering.delete(qid)
      }
      // noted once it is in: a tap meanwhile was refused, and one whose pane lost the agent is still answerable
      this.chats.answer(key, qid, a.choice, a.other, space)
      const label = a.other || (a.choices ?? [a.choice]).map((i) => item?.options[i]?.label).filter(Boolean).join(', ')
      this.chats.post(key, { id: `cli-answer:${qid}`, who: 'you', answered: `Answered “${item?.question ?? ''}”`, elsewhere: space ? this.chats.answeredIn(space) : undefined, text: label })
      if (space) this.answeredHere(space, key, item?.question ?? '', label)
      this.engine.youWrote(key, { go: false })
      this.emit('chat', key)
      return { ok: true }
    }
    return { ok: false }
  }

  /* ---------- voice ---------- */

  /** a Browser panel's link to a task's shared browser: here, or passed through to the machine the task is on */
  browser(task: string, out: BrowserClient): BrowserBridge {
    const peer = this.peers?.owner(task)
    if (peer) {
      const url = new URL(`${peer.rec.url}/api/browser?task=${encodeURIComponent(task)}`)
      url.protocol = url.protocol.replace('http', 'ws')
      const ws = new WebSocket(url)
      const early: string[] = []
      ws.onopen = () => early.splice(0).forEach((m) => ws.send(m))
      // frames (the big messages) are skipped for a screen that can't keep up, as on the task's own machine
      ws.onmessage = (e) => {
        const d = String(e.data)
        if (d.length < 20_000 || (out.buffered?.() ?? 0) < 2_000_000) out.send(d)
      }
      ws.onclose = () => out.close()
      return { message: (m) => (ws.readyState === WebSocket.OPEN ? ws.send(m) : early.push(m)), end: () => ws.close() }
    }
    const t = this.engine.tasks.find((x) => x.id === task)
    // a stopped task's browser stays closed until the task is talked to again
    if (!this.browsers || !t || ended(t) || t.stopped) {
      out.send(JSON.stringify({ type: 'error', gone: true, message: !this.browsers ? 'The browser is not in the plugin list.' : t?.stopped ? 'The browser closed when the task was stopped.' : 'No such task here.' }))
      out.close()
      return { message() {}, end() {} }
    }
    return this.browsers.attach(task, out)
  }

  voice(chat: string, out: { send(d: ArrayBuffer | string): void; close(): void }) {
    if (!has('voice')) {
      out.send(JSON.stringify({ type: 'error', message: 'Voice is not in the plugin list.' }))
      return { audio() {}, end() {} }
    }
    try {
      return startVoice(this.voiceTools(chat), out)
    } catch (e) {
      out.send(JSON.stringify({ type: 'error', message: (e as Error).message }))
      out.close()
      return { audio() {}, end() {} }
    }
  }

  /** Voice uses the same actions and chat views as the screen; the owner stays attached to a target. */
  voiceTools(chat: string): import('./voice.ts').VoiceTools {
    const targets = () => {
      const local = this.placeList().filter((p) => !this.peers?.owner(p.chat)).map((p) => ({ key: p.chat, name: p.name, machine: HOST, peer: undefined as ReturnType<Machines['owner']> }))
      local.push(...this.engine.tasks.flatMap((t) => ['Agent', 'Reviewer'].map((role) => ({ key: `${t.id}/${role}`, name: role === 'Agent' ? t.id : `${t.id} reviewer`, machine: HOST, peer: undefined }))))
      for (const peer of this.peers?.list() ?? []) {
        local.push(...(peer.snap?.places ?? []).map((p) => ({ key: p.chat, name: this.chatName(p.chat), machine: peer.rec.machine, peer })))
        local.push(...(peer.snap?.tasks ?? []).flatMap((t) => ['Agent', 'Reviewer'].map((role) => ({ key: role === 'Agent' ? t.agent?.chat ?? `${t.id}/Agent` : `${t.id}/Reviewer`, name: role === 'Agent' ? t.id : `${t.id} reviewer`, machine: peer.rec.machine, peer }))))
      }
      return local
    }
    const resolve = (to?: string) => {
      const all = targets()
      const n = (to || chat).trim().toLowerCase()
      const found = all.filter((t) => [t.key, t.name, `${t.machine}:${t.name}`, `${t.machine}:${t.key}`].some((v) => v.toLowerCase() === n))
      if (found.length !== 1) throw new Error(found.length ? 'Several chats match; use machine:name or the full space key.' : 'No such chat. Use overview to find its full name.')
      return found[0]
    }
    const load = async (t: ReturnType<typeof resolve>) => {
      if (!t.peer) return { chat: this.chats.chat(t.key), status: this.chatStatus(t.key) }
      if (!t.peer.reachable) throw new Error(`${t.machine} is unavailable; its chat may be stale.`)
      const r = await this.peers!.fetch(t.peer, `/api/chat?chat=${encodeURIComponent(t.key)}`, { signal: AbortSignal.timeout(4000) })
      if (!r.ok) throw new Error(`${t.machine} could not read the chat.`)
      const view = await r.json() as { chat: Chat | null; status?: string }
      if (!view.chat || view.chat.key !== t.key || !view.status) throw new Error('The owning machine did not return this chat.')
      return { chat: view.chat, status: view.status }
    }
    return {
      name: `${resolve().machine}:${resolve().name}`,
      send: async (text, to) => {
        const t = resolve(to)
        const action: Action = { type: 'send', chat: t.key, text }
        const queuedHere = t.peer && !t.peer.reachable
        const r = (await (t.peer ? this.peers!.act(t.peer, action) : this.actLocal(action))) as { ok?: boolean; error?: string; waiting?: boolean; waitsFor?: string }
        if (r.error || r.ok === false) throw new Error(r.error ?? 'The message was refused.')
        if (!r.waiting) return 'Sent.'
        if (queuedHere) return 'Queued here while the owning machine is unavailable. It has not reached the agent yet.'
        if (r.waitsFor === 'menu') return 'It waits until the question on its screen is answered; it goes in then.'
        return r.waitsFor === 'turn' ? 'It goes in once the agent finishes this step.' : 'It goes in once the agent has started.'
      },
      read: async (to) => {
        const t = resolve(to)
        const { chat: c, status: state } = await load(t)
        return `${t.machine}:${t.name} is ${state === 'gone' ? 'not running' : state}.\n${c.messages.slice(-8).map((m) => `${m.who === 'you' ? this.user : t.name}: ${excerpt(m.text ?? m.question?.title ?? (m.artifact ? tag('artifact', { id: m.artifact.id, title: this.snapshot().artifacts.find((a) => a.id === m.artifact!.id)?.title ?? 'deleted' }) : ''), 300)}`).join('\n')}`
      },
      overview: async () => {
        const s = this.snapshot()
        const places = s.places.map((p) => `${p.id} (${p.machine}:${p.name}): ${p.unreachableSince || p.connecting ? 'unavailable; last known ' : ''}${p.status}`)
        const tasks = s.tasks.filter((t) => !t.archived).map((t) => {
          const p = s.places.find((p) => p.id === t.place)
          return `${p?.machine ?? t.place}:${t.id} ${t.name}: ${p?.unreachableSince || p?.connecting ? 'unavailable; last known ' : ''}${t.state}${statusLine(t) ? ` (${statusLine(t)})` : ''}`
        })
        return [...places, ...tasks].join('\n') || 'No tasks.'
      },
      onReply: (fn) => {
        const t = resolve()
        if (!t.peer) {
          const set = this.replyFns.get(t.key) ?? new Set()
          set.add(fn)
          this.replyFns.set(t.key, set)
          this.lastAgentMsg.set(t.key, this.chats.lastReply(t.key) ?? '')
          return () => { set.delete(fn); if (!set.size) { this.replyFns.delete(t.key); this.lastAgentMsg.delete(t.key) } }
        }
        let active = true
        let ready = false
        const seen = new Map<string, string>()
        const accept = (c: Chat) => {
          const replies = c.messages.filter((m) => m.who === 'agent' && m.text && !m.card)
          if (ready) for (const m of replies) if (seen.get(m.id) !== m.text) fn(excerpt(m.text!, 600))
          for (const m of replies) seen.set(m.id, m.text!)
          ready = true
        }
        const off = this.peers!.subscribeChat(t.peer, t.key, (c) => { if (active) accept(c) })
        void load(t).then((view) => { if (active && !ready) accept(view.chat) }).catch(() => {})
        return () => { active = false; off() }
      },
    }
  }

  /* ---------- the shepherdr command ---------- */

  async cli(args: string[], ctx: { chat?: string; cwd?: string; stdin?: string; local?: boolean; proof?: string }): Promise<{ out: string; code: number; secrets?: Record<string, string> }> {
    try {
      // the values themselves, for the shepherdr command to put in a command's environment or a file: never printed,
      // only with a worker-issued capability whose stored scope selects the secret chain
      if (args[0] === 'secret' && (args[1] === 'run' || args[1] === 'env')) {
        const owner = this.agents.secretAccess.authenticate(ctx.proof)
        if (!owner || this.agents.record(owner.chat)?.finished) throw new Error('Secret access needs a current agent credential. Use the owning session command; older sessions must wait for route provisioning. No unauthenticated fallback.')
        if (JSON.stringify(this.agents.secretScope(owner.chat)) !== JSON.stringify(owner.chain)) throw new Error('Secret credential scope is no longer valid.')
        return { out: '', code: 0, secrets: this.secretValues(parseArgs(args).words.slice(2), owner.chain) }
      }
      const out = await this.command(parseArgs(args), ctx)
      return { out: out.endsWith('\n') ? out : `${out}\n`, code: 0 }
    } catch (e) {
      return { out: `${(e as Error).message}\n`, code: 1 }
    }
  }

  /**
   * Which space's coordinator is asking: the authenticated session's own chat, never the command's words or an inherited
   * SHEPHERDR_CHAT. Only a live regular coordinator has one, so a task, a reviewer, an Autopilot coordinator or a
   * terminal cannot start, answer in or end an exchange.
   */
  private exchangeSender(ctx: { chat?: string; proof?: string }): string {
    const owner = this.agents.secretAccess.authenticate(ctx.proof)
    if (!owner)
      throw new Error(
        'An exchange needs the coordinator’s own authenticated session: run it from a coordinator chat, with the command your launch prompt names. Nothing else names who sends.',
      )
    const place = owner.chat
    if (place.includes('/')) throw new Error('Only a space’s regular coordinator exchanges messages; a task’s agent or a reviewer has no exchange.')
    if (owner.chain[0] !== place) throw new Error('That session’s scope does not cover this space.')
    if (!this.places.find(place)) throw new Error('Only a space’s regular coordinator exchanges messages.')
    if (this.places.mode(place) !== 'regular') throw new Error('Autopilot never starts or answers an exchange: a regular coordinator does, when the human asks.')
    return place
  }

  /**
   * Whether the turn asking is the human's own: the trusted session says which coordinator, and its own log says whose
   * turn it is. A peer's message, or a turn Shepherdr started with news, is not a request to start an exchange, and no
   * peer's words can become one. Where a log can't say, the chat must show the human's words newer than any peer's.
   */
  private humanAsked(place: string): boolean {
    const turn = this.chats.turnKind(place)
    if (turn === 'yours') return true
    if (turn === 'own' || turn === 'over') return false
    // its log can't say whose turn this is (a session not written down, a CLI whose log Shepherdr can't read): the
    // human's words must be the newest thing in the chat, so a finished turn or a peer's line can never pass for it
    const msgs = this.chats.chat(place)?.messages ?? []
    const human = msgs.findLast((m) => m.who === 'you' && !!m.text?.trim())
    if (!human) return false
    return !msgs.some((m) => (m.at ?? 0) > (human.at ?? 0))
  }

  /** shepherdr exchange send|reply|finish|list: a bounded exchange with one other space's regular coordinator */
  private exchangeCommand(op: string | undefined, rest: string[], ctx: { chat?: string; proof?: string }): string {
    const from = this.exchangeSender(ctx)
    const words = (parts: string[]) => parts.join(' ').trim()
    switch (op) {
      case 'send': {
        const [want, ...said] = rest
        if (!want || !words(said)) throw new Error('shepherdr exchange send <space> "<message>": one space, then what to say (shepherdr exchange list shows who; another machine’s space is machine/space).')
        if (!this.humanAsked(from))
          throw new Error('An exchange starts only from the human’s own words. A message from another coordinator, or a turn Shepherdr started, never starts one: ask the human to ask you.')
        return this.exchange.start(from, want, words(said)).out
      }
      case 'reply': {
        const [id, ...said] = rest
        if (!id || !words(said)) throw new Error('shepherdr exchange reply <id> "<message>" (shepherdr exchange list shows its id).')
        return this.exchange.reply(from, id, words(said)).out
      }
      case 'finish': {
        const id = rest[0]
        if (!id) throw new Error('shepherdr exchange finish <id> (shepherdr exchange list shows its id).')
        return this.exchange.finish(from, id).out
      }
      case 'list':
      case undefined: {
        const mine = this.exchange.list(from)
        if (!mine.length) return 'No exchanges here: shepherdr exchange send <space> "<message>" starts one, when the human asks for it.'
        return mine
          .map((t) => {
            const end = t.a.place === from ? t.b : t.a
            const who = `${this.places.nameOf(end.place) ?? end.label} · ${(this.places.given()[placeId.machine(end.machine)] ?? end.machine)}`
            return `${t.id}  with ${who}  ${stateLine(t)}`
          })
          .join('\n')
      }
      default:
        throw new Error('shepherdr exchange send <space> "<message>" · shepherdr exchange reply <id> "<message>" · shepherdr exchange finish <id> · shepherdr exchange list')
    }
  }

  private projectFor(p: Parsed, ctx: { chat?: string; cwd?: string }) {
    const named = one(p, 'space')
    if (named) {
      const x = this.places.byName(named) ?? this.places.byKey(named)
      if (!x && this.places.find(named)) throw new Error(`${named} is ${NAME}'s home space: it holds no repo, so tasks go in another space (shepherdr space list).`)
      if (!x) throw new Error(`No space called ${named}; shepherdr space list shows them`)
      return x
    }
    if (ctx.chat?.startsWith('p:') && this.places.space(ctx.chat)) return this.places.space(ctx.chat)!
    if (ctx.chat?.includes('/')) return this.places.space(this.engine.task(ctx.chat.split('/')[0])!.project)!
    const byPath = ctx.cwd ? this.places.forPath(ctx.cwd) : undefined
    if (byPath) return byPath
    if (this.places.spaces.length === 1) return this.places.spaces[0]
    throw new Error('Which space? Add --space NAME (shepherdr space list shows them)')
  }

  private byWho(ctx: { chat?: string }) {
    if (!ctx.chat) return 'you (terminal)'
    const name = this.chatName(ctx.chat)
    // added in the turn that answered something you wrote
    return `${name}${ctx.chat.includes('/') ? '' : ' (you asked in chat)'}`
  }

  /** a task's agent says how far along it is: shepherdr status <id> "<line>" --done <0-100> [--left 5m] */
  /** a task's agent keeps a note for whoever takes it over: shepherdr handoff "<a few lines>" (a coordinator names it) */
  private handoffCommand(id: string | undefined, words: (string | undefined)[]) {
    const text = words.filter((w): w is string => !!w).join(' ').trim()
    const t = id ? this.engine.task(id) : undefined
    if (!t) throw new Error(`${id && !this.engine.task(id) ? `No task ${id}; ` : ''}shepherdr handoff "<what is done, what is next, the traps, the files you touched>" (a task's agent writes its own; anyone else: shepherdr handoff <id> "<note>")`)
    if (!text) throw new Error(`Write the note in words: what is done, what is next, the traps, the files you touched.`)
    const r = this.engine.handoff(t.id, text)
    const notes = [r.stripped ? 'Something that looked like a credential in it was removed: never put a secret value in a note.' : '', r.cut ? `Cut to ${HANDOFF_CAPS.note} characters.` : ''].filter(Boolean)
    return `Noted: ${t.id}'s handoff note is set (${r.note.text.length} characters) and shows in its chat. Keep it current at each milestone.${notes.length ? ` ${notes.join(' ')}` : ''}`
  }

  private reportCommand(id: string, words: string[], p: Parsed, ctx: { chat?: string }) {
    const t = this.engine.task(id)
    if (!t) throw new Error(`No task ${id}; shepherdr status <id> "<line>" --done <0-100> [--left 5m]`)
    if (ctx.chat?.includes('/') && ctx.chat.split('/')[0].toUpperCase() !== t.id.toUpperCase()) throw new Error(`A task's agent reports only its own task's progress, not ${t.id}'s.`)
    const line = words.join(' ').trim()
    const done = (one(p, 'done') ?? '').replace(/%$/, '')
    if (!line || !/^\d{1,3}$/.test(done) || Number(done) > 100) throw new Error(`shepherdr status ${t.id} "<what you are doing, at most ${STATUS_MAX} characters>" --done <0-100> [--left 5m|1h20m]`)
    const leftArg = one(p, 'left')
    const left = leftArg === undefined ? undefined : minutesOf(leftArg)
    // up to 99 hours: what fits under the dot ("99h")
    if (p.flags.has('left') || left === null || (left ?? 0) > 99 * 60) throw new Error(`--left takes a time up to 99h, like 5m, 90m or 1h20m${leftArg ? `, not ${leftArg}` : ''}`)
    if (!/[\p{L}\p{N}]/u.test(fitStatus(line))) throw new Error('Write the line in words: what you are doing now.')
    const r = this.engine.report(t.id, line, Number(done), left)
    const cut = r.msg !== line.replace(/\s+/g, ' ') ? ` (cut to ${STATUS_MAX} characters)` : ''
    return `Noted: ${t.id} shows "${r.msg}"${cut}, ${r.progress}% done${r.left !== undefined ? `, about ${r.left} min left` : ''}.`
  }

  private async command(p: Parsed, ctx: { chat?: string; cwd?: string; stdin?: string; proof?: string }): Promise<string> {
    const [a0, a1, ...rest] = p.words
    if (!a0 || a0 === 'help' || p.flags.has('help')) return HELP
    switch (a0) {
      case 'exchange':
        return this.exchangeCommand(a1, rest, ctx)
      case 'status': {
        if (a1) return this.reportCommand(a1, rest, p, ctx)
        const kept = this.engine.keptLeftovers()
        const line = `Shepherdr on ${NAME}: ${this.places.shown().length} spaces, ${this.engine.tasks.filter((t) => !ended(t) && !t.archived).length} open tasks; herdr ${this.agents.reachable ? 'answers' : 'does not answer'}.`
        return kept.length ? `${line}\nDone tasks that kept work (remove it by hand once you're sure):\n${kept.map((k) => `  ${k}`).join('\n')}` : line
      }
      // project, from before spaces, is space
      case 'project':
      case 'space': {
        if (a1 === 'add') {
          const path = rest[0] ?? ctx.cwd
          if (!path) throw new Error('shepherdr space add <path> [--name NAME]')
          const pr = await this.addAsSpace(path, one(p, 'name'))
          return `Added ${this.places.nameOf(placeId.space(pr.name))} (${pr.path}) as a space; its tasks are ${pr.key}-1, ${pr.key}-2, …${pr.github ? ` GitHub: ${pr.github}.` : ' No GitHub remote: tasks merge here.'}`
        }
        if (a1 === 'list' || !a1)
          return this.places
            .shown()
            .map((x) => (x.space ? `${x.name}  ${x.space.key}  ${x.space.path}${x.space.github ? `  github:${x.space.github}` : ''}` : `${x.name}  (home space)  ${boxHome()}`) + (this.places.asleep(x.id) ? '  (asleep)' : ''))
            .join('\n')
        if (a1 === 'rename') {
          const x = rest[0] ? this.places.find(rest[0]) : undefined
          if (!x || !rest[1]) throw new Error('shepherdr space rename <name> <new-name> (shepherdr space list shows them)')
          const r = (await this.act({ type: 'rename', id: x.id, name: rest[1] })) as { ok?: boolean; error?: string }
          if (r.ok === false) throw new Error(r.error)
          return `${x.name} is called ${this.places.nameOf(x.id)} now.`
        }
        if (a1 === 'set' && rest[0] === 'base') {
          const pr = this.projectFor(p, ctx)
          if (!rest[1]) throw new Error('shepherdr space set base <branch> --space NAME')
          await this.places.setBase(pr.name, rest[1])
          this.emit('snapshot')
          return `${pr.name}: new tasks start from and merge into ${pr.base}. Existing tasks keep their target.`
        }
        if (a1 === 'remove') {
          if (!rest[0]) throw new Error('shepherdr space remove <name>')
          const shown = this.places.find(rest[0])?.name ?? rest[0]
          const pr = await this.removeSpace(rest[0])
          return `Removed ${shown} from Shepherdr; ${pr.path} and its code stay on disk. shepherdr space add ${pr.path} --name ${shown} brings it back with its open tasks and chat.`
        }
        if (a1 === 'move') {
          if (!rest[0] || !rest[1]) throw new Error('shepherdr space move <name> <path>')
          return this.changeFolder(rest[0], rest[1], ctx.chat)
        }
        throw new Error('shepherdr space add|list|rename|remove|move')
      }
      case 'mode': {
        const place = this.placeList().find((x) => x.name === a1 || x.id === a1)
        const mode = asMode(rest[0])
        if (!place || !mode) throw new Error('shepherdr mode <place> autopilot|regular')
        const switched = await this.act({ type: 'mode', place: place.id, mode }) as { ok?: boolean; error?: string }
        if (switched.error) throw new Error(switched.error)
        return `${place.name}: Autopilot ${mode === 'autopilot' ? 'on' : 'off'}.`
      }
      case 'task':
        return this.taskCommand(a1, rest, p, ctx)
      case 'restart':
        return this.restartCommand(a1, p, ctx)
      // done is ready's old name, still taken
      case 'ready':
      case 'done': {
        const t = this.engine.task(a1)
        if (!t) throw new Error(`No task ${a1}`)
        const { said, facts } = summaryOpts(p, rest)
        const r = await this.engine.done(t.id, said ?? '', facts)
        if (r === 'ended') return `Noted. ${t.id} is Done already (${t.closed ? 'nothing to merge' : 'merged'}).`
        if (r === 'closed') return `Noted: ${t.branch} has no changes, so there is nothing to merge: ${t.id} is Done.${ctx.chat === `${t.id}/Agent` ? ' Your worktree, branch and herdr space close once this turn ends: do nothing more in them.' : ''}`
        return `Noted: ${t.id} shows as Ready to merge (not merged yet). Merge only when your brief or the human says so (shepherdr merge ${t.id}).`
      }
      case 'todo': {
        const t = this.engine.task(a1 ?? '')
        if (!t) throw new Error(`No task ${a1 ?? ''}; shepherdr todo <id>`)
        if (ctx.chat?.includes('/') && ctx.chat.split('/')[0].toUpperCase() !== t.id.toUpperCase()) throw new Error(`A task's agent says only its own task waits, not ${t.id}.`)
        this.engine.todo(t.id)
        return `Noted: ${t.id} shows as To do until it gets a go. Reply in one line that you have the brief, then end your turn.`
      }
      case 'handoff': {
        // a task's agent writes its own task's note; anyone else names the task
        const own = ctx.chat?.includes('/') ? ctx.chat.split('/')[0] : undefined
        if (own && a1 && a1.toUpperCase() !== own.toUpperCase() && this.engine.task(a1)) throw new Error(`A task's agent writes only its own task's handoff note, not ${a1}'s.`)
        return this.handoffCommand(own ?? a1, !own || a1?.toUpperCase() === own.toUpperCase() ? rest : [a1, ...rest])
      }
      case 'merge':
        return this.mergeCommand(a1, ctx)
      case 'pr':
      case 'checks': {
        const t = this.engine.task(a1 ?? '')
        if (!t) throw new Error(`no task ${a1 ?? ''}; shepherdr ${a0} <id>`)
        if (ctx.chat?.includes('/') && ctx.chat.split('/')[0].toUpperCase() !== t.id.toUpperCase()) throw new Error(`A task's agent works on its own task's pull request only, not ${t.id}'s.`)
        const r = a0 === 'pr' ? await this.engine.openPr(t.id) : await this.engine.checks(t.id)
        if (!r.ok) throw new Error(r.text)
        return r.text
      }
      case 'plan': {
        const steps = p.opts.step ?? []
        if (!steps.length) throw new Error('shepherdr plan <id> --step "..." --step "..."')
        await this.engine.plan(a1, steps)
        return 'Plan posted. Stop now and wait: the yes, or a note, arrives as a message.'
      }
      case 'ask': {
        if (!ctx.chat) throw new Error('shepherdr ask works from an agent Shepherdr started')
        const title = a1
        // several questions on one card (--question groups), or the one the title asks
        const parts = askQuestions(p)
        const labels = p.opts.choice ?? []
        if (parts) {
          if (!title) throw new Error('shepherdr ask "<card title>" --question "<one question>" --choice "<label>" --choice "<label>" …')
          const id = `ask:${randomUUID().slice(0, 8)}`
          this.chats.post(ctx.chat, {
            id,
            question: { id, title, kind: parts.some((x) => x.other) ? 'Question' : 'Form', choices: [], parts, to: this.chatName(ctx.chat) },
          })
          this.emit('chat', ctx.chat)
          this.emit('snapshot')
          return `Asked ${parts.length} questions on one card. End your turn now; each answer arrives on its own <answer …> line, with its question.`
        }
        if (!title || labels.length < 2) throw new Error('shepherdr ask "<question>" --choice "<label>" --choice "<label>" …')
        const desc = Object.fromEntries((p.opts.desc ?? []).map((d) => d.split('=').map((s) => s.trim()) as [string, string]))
        const id = `ask:${randomUUID().slice(0, 8)}`
        this.chats.post(ctx.chat, {
          id,
          question: { id, title, ordinary: p.flags.has('ordinary') || undefined, kind: Object.keys(desc).length || p.flags.has('other') ? 'Question' : 'Form', choices: labels.map((label) => ({ label, description: desc[label] })), multi: p.flags.has('multi'), other: p.flags.has('other'), to: this.chatName(ctx.chat) },
        })
        this.emit('chat', ctx.chat)
        this.emit('snapshot')
        return 'Asked. End your turn now; the answer arrives as an [… answered …] line.'
      }
      case 'artifact':
        return this.artifactCommand(a1, rest, p, ctx)
      case 'render':
      case 'preview':
        throw new Error(`shepherdr ${a0} is gone: pages are artifacts now. shepherdr artifact new <file.html> --title "…" shows one (checked at phone width first), shepherdr artifact check <file.html> only looks; shepherdr help has the rest.`)
      case 'alert': {
        if (!a1) throw new Error('shepherdr alert "<title>" --body "<why>"')
        const t = one(p, 'task') ? this.engine.task(one(p, 'task')!) : undefined
        // another machine's task (the main machine's home space keeps every machine's overview): it opens on that task,
        // and while it waits on you it buzzes as the task's own alert would
        const far = one(p, 'task') && !t ? this.peers?.list().flatMap((l) => l.snap?.tasks ?? []).find((x) => x.id.toUpperCase() === one(p, 'task')!.toUpperCase()) : undefined
        const waits = far && (far.status === 'need' || far.status === 'ready') ? { tag: far.id, task: true as const } : {}
        // about a task: it opens on its card. While the task waits on you, it says what the task needs as its own alert
        // does (the choices first, then the coordinator's why) and takes that alert's place
        const about = t && this.taskAlert(t)
        const why = [a1, one(p, 'body')].filter(Boolean).join(': ')
        const from = ctx.chat ? this.chatName(ctx.chat) : 'Shepherdr'
        if (t && about && ['need', 'ready'].includes(this.engine.statusOf(t))) this.alert({ id: randomUUID(), from: 'Shepherdr', ...about, body: `${about.body}\n${from}: ${why}` })
        else if (far) this.alert({ id: randomUUID(), from, title: a1, body: one(p, 'body') ?? '', go: { place: far.place, task: far.id }, ...waits })
        else this.alert({ id: randomUUID(), from, title: a1, body: one(p, 'body') ?? '', go: about?.go ?? { place: ctx.chat && !ctx.chat.includes('/') ? ctx.chat : placeId.home() }, ...(ctx.chat?.includes('/') ? { task: true as const } : {}) })
        return 'Alert sent.'
      }
      case 'show': {
        // the defaults where it runs: its space's (a space's coordinator, one of its tasks, --space, or a folder in it),
        // else this machine's
        const pr = this.placeOfCommand(p, ctx)?.name
        const now = `${this.health.last ? `\n\n${NAME} now: ${summary(this.health.last)} · ${this.workingLine()}` : ''}`
        const head = `Defaults for ${pr ? `${this.places.nameOf(placeId.space(pr))} on ${NAME}` : NAME} (a space's own win over its machine's, which win over Everywhere; in brackets where each comes from):`
        const h = this.settings.heartbeat(pr ? { space: pr } : 'machine')
        const next = nextWords(h.time, h.zone)
        const beat = `\n\nHeartbeat on Autopilot: ${timeWords(h.time, h.zone)}${next.length ? ` (next ${next.join(', ')})` : ''}; news that wakes it at once: ${eventWords(h.on).toLowerCase()}, the rest waits for the heartbeat. Each brings the place's HEARTBEAT.md, its standing checklist: shepherdr heartbeat [<place>] shows it, shepherdr heartbeat set [<place>] < file changes it.`
        const block = settingsBlock('<id>', { ways: this.settings.ways(pr), reviewer: this.settings.harness('reviewer', pr), agent: this.settings.harness('task', pr), by: this.settings.setBy(pr) })
        const repo = pr ? this.places.byName(pr) : undefined
        return `${head}${repo ? `\nBase branch: ${repo.base} (new tasks; per-task override: --base <branch>)` : ''}\n${this.settings.lines(pr, NAME)}${beat}${now}\n\nEvery new task's brief${pr ? ` in ${pr}` : ''} ends with:\n${block}\n\nFor one task, set any of these with task add: --set review.rounds=1 --set merge="ask me first" (--set agent=codex, model, effort, reviewer, reviewer.model, reviewer.effort too), or say so in its brief, which wins.`
      }
      case 'models': {
        const kinds = a1 ? [kindOf(a1)] : ['claude', 'codex', 'pi']
        if (!kinds[0]) throw new Error(`No CLI called ${a1}; herdr starts ${CLIS.join(', ')}`)
        return kinds
          .map((k) => {
            const c = modelsOf(k!)
            if (!c) return `${CLI_NAME[k!]}: Shepherdr passes it no model or effort; it picks its own.`
            const rows = c.models.map((m) => `  ${m.id.padEnd(28)} ${m.label === m.id ? '' : `${m.label}: `}${m.efforts.length ? m.efforts.join(', ') : 'no effort levels'}`)
            return `${CLI_NAME[k!]} (--agent ${k}), effort levels ${c.efforts.join(', ')}:\n${rows.length ? rows.join('\n') : '  any model id it knows'}${c.others?.length ? `\n  it also takes older ones by id: ${c.others.map((m) => m.id).join(', ')}` : ''}`
          })
          .join('\n\n')
      }
      case 'set':
      case 'unset': {
        const value = a0 === 'unset' ? null : rest.join(' ')
        if (!a1 || (a0 === 'set' && !value && !(a1.endsWith('.instructions') && rest.length))) throw new Error(`shepherdr ${a0} <key>${a0 === 'set' ? ' <value>' : ''}`)
        if (a1 === 'space.base') {
          if (a0 === 'unset' || !one(p, 'space')) throw new Error('Use shepherdr set space.base <branch> --space NAME; choose an explicit branch.')
          const pr = this.projectFor(p, ctx)
          await this.places.setBase(pr.name, value!)
          this.emit('snapshot')
          return `${pr.name}: base branch ${pr.base}. Existing tasks keep their target.`
        }
        if (!CATALOG.some((s) => s.rows.some((r) => r.key === a1))) throw new Error(`No setting ${a1}; shepherdr show lists them`)
        // Everywhere unless it says --machine (this machine's own) or --space NAME (that space's own)
        const named = one(p, 'space')
        const pr = named ? (this.places.find(named)?.id === placeId.home() ? '~' : this.projectFor(p, ctx).name) : undefined
        const level: Level = pr ? { space: pr } : p.flags.has('machine') ? 'machine' : 'all'
        if (level === 'all' && BOX) {
          // the main machine keeps Everywhere: it sets it there, and this machine takes it at once
          const r = await mainCli([a0, a1, ...(value === null ? [] : [value])])
          if (r.code) throw new Error(r.out.trim())
          this.adoptEverywhere()
        } else {
          const r = this.settings.set(a1, value, level)
          if (!r.ok) throw new Error(r.error)
        }
        this.settingChanged(a1)
        if (a1.startsWith('autopilot.') || /^coordinator\.(agent|model|effort)$/.test(a1)) await this.replacePilots()
        const where = pr ? `${named}'s` : level === 'machine' ? `${NAME}'s` : "Everywhere's"
        const now = this.settings.get(a1, pr)
        // a trigger in words too, to tell the human
        return `${a0 === 'unset' ? `${a1}: ${where} own is unset; it is ${now} now.` : `${a1} = ${now} (${where})`}${this.settings.words(a1, now).replace(/^\n\s*/, '\nIn words: ')}${a1.endsWith('.instructions') ? '\nUsed at the next start or restart; running agents are unchanged. Reviewer changes need a new or restarted task agent.' : ''}`
      }
      case 'automation': {
        const op = a1 ?? 'list'
        const pr = one(p, 'space') || op !== 'list' ? this.projectFor(p, ctx) : null
        const place = pr ? placeId.space(pr.name) : ''
        const name = rest[0]
        const odd = [...Object.keys(p.opts), ...p.flags].filter((f) => !['when', 'on', 'task', 'brief', 'desc', 'space', 'agent', 'model', 'effort', 'name'].includes(f))
        if (odd.length) throw new Error(`Automation ${op} takes no --${odd[0]}: only --when (a time rule), --on (events), --task, --brief, --agent, --model, --effort, --name and --space`)
        const agent = one(p, 'agent') || one(p, 'model') || one(p, 'effort') ? harnessOf(p, this.settings) : undefined
        const brief = one(p, 'brief') ?? one(p, 'desc')
        const zone = this.settings.zone()
        const runs = (x: Automation) => x.runs?.at(-1) ? `last ran ${age(x.runs.at(-1)!.at)} ago: ${x.runs.at(-1)!.task ?? `failed (${x.runs.at(-1)!.error})`}` : 'not run yet'
        // its trigger in words, its next runs, and as kept (for an edit)
        const told = (x: Automation) => {
          const next = x.on ? nextWords(x.trigger.time, zone) : []
          return `${triggerWords(x.trigger, zone)}${next.length ? `; next ${next.join(', ')}` : ''} [${[x.trigger.time && `--when "${x.trigger.time}"`, x.trigger.on?.length && `--on "${eventsText(x.trigger.on)}"`].filter(Boolean).join(' ')}]`
        }
        if (op === 'add') {
          if (!name || !one(p, 'task') || (!one(p, 'when') && !one(p, 'on'))) throw new Error('shepherdr automation add "<name>" --task "<title>" [--brief "<brief>"] [--when "<time rule>"] [--on "<events>"] (one or both)')
          const x = this.automation(place, 'add', undefined, { name, when: one(p, 'when'), on: one(p, 'on'), title: one(p, 'task')!, brief, agent }) as Automation
          return `Automation “${x.name}” is on: ${told(x)}. It adds the task “${x.task.title}” to ${pr!.name}, with a fresh agent. Tell the human when it runs in these words.`
        }
        if (op === 'edit') {
          if (!name) throw new Error('shepherdr automation edit "<name>" [--name "<new name>"] [--task …] [--brief …] [--when "<time rule>" | off] [--on "<events>" | none] [--agent …]')
          const when = one(p, 'when')
          const on = one(p, 'on')
          const x = this.automations.edit(place, name, { name: one(p, 'name'), time: when !== undefined ? timeRule(when) : undefined, on: on !== undefined ? eventRules(on) : undefined, task: { ...(one(p, 'task') ? { title: checkTitle(one(p, 'task')!) } : {}), ...(brief !== undefined ? { desc: brief || undefined } : {}), ...(agent ? { agent } : {}) } })
          this.emit('snapshot')
          return `Automation “${x.name}” changed: ${told(x)}.`
        }
        if (op === 'pause' || op === 'resume' || op === 'run' || op === 'remove') {
          if (!name) throw new Error(`shepherdr automation ${op} "<name>"`)
          const r = this.automation(place, op, name)
          if (op === 'run') return `Ran “${name}”: added ${(r as TaskRec).id}.`
          return op === 'remove' ? 'Removed.' : op === 'pause' ? `Paused “${name}”.` : `“${name}” is on again.`
        }
        if (op !== 'list') throw new Error('shepherdr automation add|edit|pause|resume|run|remove|list')
        return (
          this.automations.list
            .filter((x) => !place || x.place === place)
            .map((x) => `${x.name} · ${told(x)} · adds “${x.task.title}”${x.task.agent?.kind ? ` (${[x.task.agent.kind, x.task.agent.model, x.task.agent.effort].filter(Boolean).join(', ')})` : ''} · ${this.places.space(x.place)?.name ?? x.place}${x.on ? '' : ' · paused'} · ${runs(x)}`)
            .join('\n') || 'No automations.'
        )
      }
      case 'heartbeat': {
        // a space by its name, else the coordinator asking, else the space of its folder, else the home space. Its
        // checklist is printed and changed here, never named by path: the file is on the machine Shepherdr runs from
        const set = a1 === 'set'
        const name = set ? rest[0] : a1
        const named = name ? this.placeList().find((x) => x.name === name || x.id === name) : undefined
        if (name && !named) throw new Error(`No place ${name}`)
        const at = named ?? this.placeList().find((x) => x.id === ctx.chat) ?? this.placeList().find((x) => this.placeOfCommand(p, ctx) && x.id === placeId.space(this.placeOfCommand(p, ctx)!.name)) ?? this.placeList().find((x) => x.id === placeId.home())!
        if (this.peers?.owner(at.id)) throw new Error(`${at.name} is on another machine: ask there`)
        if (set) {
          if (ctx.stdin === undefined) throw new Error("Give the whole new HEARTBEAT.md on stdin: shepherdr heartbeat set [<place>] < file, or with a heredoc. Empty stops the heartbeat.")
          this.heartbeats.write(at.id, ctx.stdin.trim() ? ctx.stdin : '')
          if (this.places.mode(at.id) === 'autopilot') await this.switchPilot(at.id, 'autopilot', false, true)
          this.emit('snapshot')
          return ctx.stdin.trim() ? `${at.name}'s HEARTBEAT.md is saved: the next heartbeat goes through it.` : `${at.name}'s HEARTBEAT.md is empty now: no heartbeat until it has a checklist again.`
        }
        const h = this.settings.heartbeat(this.levelOf(at.id))
        const last = this.heartbeats.last(at.id)
        // on Autopilot, the next one counts from the last; else the rule's next three
        const due = at.mode === 'autopilot' && last ? this.heartbeats.next(at.id, h.time, h.zone) : undefined
        const times = due !== undefined ? [runWords(due, h.zone)] : nextWords(h.time, h.zone)
        const when = `${timeWords(h.time, h.zone)}${due !== undefined ? `; last ${age(last!)} ago` : ''}${times.length ? `; next ${times.join(', ')}${due !== undefined ? ' once idle' : ''}` : ''}`
        const held = this.heartbeats.held(at.id)
        const list = this.heartbeats.read(at.id, this.roleOf(at.id)).trim()
        return [
          `${at.name}: Autopilot ${at.mode === 'autopilot' ? 'on' : 'off'}; heartbeat: ${when}. Wakes at once on: ${eventWords(h.on).toLowerCase()}${held.length ? ` (${held.length} news waiting for the heartbeat)` : ''}. (Settings: heartbeat.when, heartbeat.on, time.zone.)`,
          list ? `HEARTBEAT.md${existsSync(heartbeatFile(at.id)) ? '' : ' (the starting checklist: none saved yet)'}:\n${list}` : 'HEARTBEAT.md is empty: no heartbeat until it has a checklist.',
          `Change it: shepherdr heartbeat set${named ? ` ${at.name}` : ''} < file (the whole new text on stdin; empty stops the heartbeat), or the human in Settings → Autopilot.`,
        ].join('\n\n')
      }
      case 'doctor': {
        if (BOX) throw new Error(`shepherdr doctor checks every machine from the main one: run it there (${HOST} is run from it over SSH).`)
        const own = `${NAME} (this machine, the main one): herdr ${this.agents.reachable ? 'answers' : 'does not answer'}${this.browsers ? `; shared browser ${this.browsers.status().ready ? 'ready' : this.browsers.status().hint}` : ''}`
        return [own, webLine(this.settings.web(), web.last, web.links, age, web.base()), ...this.pushWarnings().map((warning) => `Alerts: ${warning}`), ...((await this.peers?.doctor()) ?? [])].join('\n')
      }
      case 'secret': {
        if (a1 !== 'elevenlabs') return this.secretCommand(a1, rest, p, ctx)
        if (!ctx.stdin?.trim()) throw new Error('echo "<key>" | shepherdr secret elevenlabs')
        const s = readJson<Record<string, string>>('secrets.json', {})
        s.elevenlabs = ctx.stdin.trim()
        writeJson('secrets.json', s)
        return 'Saved. Voice calls use it from now on.'
      }
    }
    throw new Error(`No command ${a0}; shepherdr help lists them`)
  }

  /* ---------- secrets ---------- */

  /** the levels a command's secrets come from, most specific first: its space (the asking agent's, or the folder's),
   *  this machine, Everywhere */
  private secretChain(ctx: { chat?: string; cwd?: string }) {
    const space = ctx.chat?.includes('/') ? this.engine.task(ctx.chat.split('/')[0])?.project : ctx.chat?.startsWith('p:') ? ctx.chat : ctx.cwd ? this.places.forPath(ctx.cwd) && placeId.space(this.places.forPath(ctx.cwd)!.name) : undefined
    return [...(space ? [space] : []), placeId.machine(), 'all']
  }

  /** a level's name, as Settings shows it: Everywhere, this machine's, a space's */
  private secretLevelName(level: string) {
    if (level === 'all') return 'Everywhere'
    if (level === placeId.machine()) return NAME
    return level.startsWith('p:') ? (this.places.nameOf(level) ?? level.split(':').slice(2).join(':')) : level.slice(2)
  }

  /** the level a human's shepherdr secret set or rm is for: Everywhere (none), this machine, or one space */
  private secretLevel(p: Parsed) {
    if (one(p, 'space')) return placeId.space(this.projectFor(p, {}).name)
    return p.flags.has('machine') ? placeId.machine() : 'all'
  }

  /** each name's value, for shepherdr secret run and env (names may come comma-separated) */
  private secretValues(words: string[], chain: string[]) {
    const names = words.flatMap((w) => w.split(',')).map((w) => w.trim()).filter(Boolean)
    if (!names.length) throw new Error('shepherdr secret run NAME [NAME …] -- <command>, or shepherdr secret env NAME [NAME …] [--file .env]')
    const bad = names.filter((n) => !SECRET_NAME.test(n))
    if (bad.length) throw new Error(`Not a secret's name: ${bad.join(', ')} (letters, digits and _, like GITHUB_TOKEN)`)
    const { found, missing } = this.vault.pick(names, chain)
    if (missing.length) throw new Error(`No secret ${missing.join(', ')} here. Ask the human for it: shepherdr secret ask ${missing[0]} --why "<what it is for>", then end your turn.`)
    return Object.fromEntries(Object.entries(found).map(([n, f]) => [n, f.value]))
  }

  private secretCommand(sub: string | undefined, rest: string[], p: Parsed, ctx: { chat?: string; cwd?: string; stdin?: string }): string {
    const chain = this.secretChain(ctx)
    const name = rest[0]
    if (sub === 'list' || !sub) {
      const all = this.vault.visible(chain)
      if (!all.length) return 'No secrets here yet. Ask the human for one: shepherdr secret ask NAME --why "<what it is for>".'
      return `${all.map((x) => `${x.name}  (${this.secretLevelName(x.level)}, saved ${age(x.at)} ago)`).join('\n')}\nUse one by name: shepherdr secret run NAME -- <command>, or shepherdr secret env NAME --file .env.`
    }
    if (sub === 'ask') {
      if (!ctx.chat) throw new Error('shepherdr secret ask works from an agent Shepherdr started; add one yourself in Settings → Secrets, or with shepherdr secret set')
      if (!name || !SECRET_NAME.test(name)) throw new Error('shepherdr secret ask NAME --why "<what it is for>" (NAME: letters, digits and _, like GITHUB_TOKEN)')
      const had = this.vault.visible(chain).find((x) => x.name === name)
      if (had && !p.flags.has('force')) throw new Error(`${name} is kept already (${this.secretLevelName(had.level)}): use it. If it is wrong or expired, ask for a new one with --force.`)
      const id = `secret:${randomUUID().slice(0, 8)}`
      const levels = chain.map((l) => ({ id: l, label: this.secretLevelName(l) }))
      this.chats.post(ctx.chat, { id, secret: { id, name, why: one(p, 'why'), levels } })
      this.emit('chat', ctx.chat)
      this.emit('snapshot')
      return `Asked: your chat shows the human a masked box for ${name}. End your turn now; a <secret name="${name}"> line tells you once it is kept. Never ask for it in plain words.`
    }
    // only the main machine writes the vault: one writer, so no save is lost to another's at the same moment
    if ((sub === 'set' || sub === 'rm' || sub === 'remove') && BOX) throw new Error(`Secrets are kept on the main machine: set or remove them there, or in Settings → Secrets.`)
    if (sub === 'set') {
      if (!name || !SECRET_NAME.test(name)) throw new Error('shepherdr secret set NAME [--machine | --space NAME] < file (the value on stdin; none: Everywhere)')
      if (!ctx.stdin?.replace(/[\r\n]+$/, '')) throw new Error(`Give the value on stdin, never as a word: shepherdr secret set ${name} < file, or pipe it in.`)
      const level = this.secretLevel(p)
      const r = this.vault.set(level, name, ctx.stdin.replace(/[\r\n]+$/, ''))
      if (!r.ok) throw new Error(r.error)
      this.emit('snapshot')
      return `Saved ${name} for ${this.secretLevelName(level)}.`
    }
    if (sub === 'rm' || sub === 'remove') {
      if (!name) throw new Error('shepherdr secret rm NAME [--machine | --space NAME]')
      const level = this.secretLevel(p)
      const r = this.vault.set(level, name, null)
      if (!r.ok) throw new Error(`${r.error} (${this.secretLevelName(level)})`)
      this.emit('snapshot')
      return `Removed ${name} from ${this.secretLevelName(level)}.`
    }
    throw new Error('shepherdr secret list | ask NAME --why "…" | run NAME … -- <command> | env NAME … [--file .env] | set NAME [--machine | --space NAME] | rm NAME [--machine | --space NAME]')
  }

  /** where an artifact made here lives: the task's space, the coordinator's own space, the space you are in, else the
   *  home space */
  private artifactPlace(p: Parsed, ctx: { chat?: string; cwd?: string }) {
    if (one(p, 'space')) return placeId.space(this.projectFor(p, ctx).name)
    if (ctx.chat?.includes('/')) return this.engine.task(ctx.chat.split('/')[0])?.project ?? placeId.home()
    if (ctx.chat) return ctx.chat
    const here = ctx.cwd ? this.places.forPath(ctx.cwd) : undefined
    return here ? placeId.space(here.name) : placeId.home()
  }

  /** opens it at phone width, light and dark; refuses it when its scripts break or it reaches for the network */
  private async checkArtifact(html: string, data: unknown, missing: string[]) {
    const c = await this.checker(html, data)
    const errors = [...missing.map((m) => `no picture at ${m} (or it isn't one under 1 MB)`), ...c.errors]
    // the pictures are taken here, on the main machine: an agent on another machine gets copies on its own
    let shots = c.shots
    // and never the main machine's own error, which names its paths
    let skipped = c.skipped && BOX ? 'the main machine could not open its browser (shepherdr doctor there says why)' : c.skipped
    try {
      if (shots) shots = { light: task.forAgent(shots.light, 'checks'), dark: task.forAgent(shots.dark, 'checks') }
    } catch (e) {
      shots = undefined
      skipped = `they could not be copied to ${NAME} (${(e as Error).message})`
    }
    const pics = shots ? `Pictures at phone width: ${shots.light} (dark: ${shots.dark}). Look at them.` : `No pictures: ${skipped ?? 'no browser here'}.`
    const warn = c.warnings.length ? `\nIt logged: ${c.warnings.join(' · ')}` : ''
    const media = c.media?.length ? `\nDoesn't fit at phone width (cut off, or it scrolls): ${c.media.join(' · ')}. Drop its fixed width or height: the frame fits media by itself.` : ''
    return { ok: !errors.length, c, report: errors.length ? `Problems:\n- ${errors.join('\n- ')}\n${pics}${warn}${media}` : `No errors. ${pics}${warn}${media}` }
  }

  private async artifactCommand(sub: string | undefined, rest: string[], p: Parsed, ctx: { chat?: string; cwd?: string }): Promise<string> {
    if (!has('artifacts')) throw new Error('Artifacts are not in the plugin list')
    const cwd = ctx.cwd ?? HOME
    const by = ctx.chat ? this.chatName(ctx.chat) : this.user
    const post = (a: ArtifactRec, n: number) => {
      if (!ctx.chat) return
      this.chats.post(ctx.chat, { id: `artifact:${a.id}:${n}`, artifact: { id: a.id, v: n } })
      this.emit('chat', ctx.chat)
    }
    const find = (id: string | undefined) => {
      const a = id ? this.artifacts.get(id) : undefined
      if (!a) throw new Error(`No artifact ${id ?? ''} on this machine; shepherdr artifact list shows them`)
      return a
    }
    const dataOf = (r: { data?: string }) => (r.data !== undefined ? JSON.parse(r.data) : undefined)
    switch (sub) {
      case 'new': {
        const title = one(p, 'title')?.trim()
        if (!rest[0] || !title) throw new Error('shepherdr artifact new <file.html> --title "<title>" [--data <file.json>]')
        const r = Artifacts.read(rest[0], one(p, 'data'), cwd)
        const check = await this.checkArtifact(r.html!, dataOf(r), r.missing)
        if (!check.ok) throw new Error(`Not shown: fix these, then run it again.\n${check.report}`)
        const a = this.artifacts.create({ title, place: this.artifactPlace(p, ctx), by, chat: ctx.chat, html: r.html!, data: r.data, note: one(p, 'note') })
        if (check.c.shots) this.artifacts.setThumbs(a, check.c.shots)
        post(a, 1)
        this.emit('snapshot')
        return `Shown: artifact ${a.id} “${a.title}” v1${ctx.chat ? ', in your chat' : ''}, kept in ${this.chatName(a.place)}'s Artifacts. ${check.report}\nUpdate it, rather than making a new one: shepherdr artifact update ${a.id} [<file.html>] [--data <file.json>] [--note "<what changed>"]. Don't describe it in your reply: the human sees it.`
      }
      case 'update': {
        const a = find(rest[0])
        const r = Artifacts.read(rest[1], one(p, 'data'), cwd)
        if (!r.html && r.data === undefined && !one(p, 'title')) throw new Error(`shepherdr artifact update ${a.id} [<file.html>] [--data <file.json>] [--title "<title>"] [--note "<what changed>"]`)
        let check: Awaited<ReturnType<typeof this.checkArtifact>> | undefined
        if (r.html || r.data !== undefined) {
          check = await this.checkArtifact(r.html ?? this.artifacts.html(a) ?? '', r.data !== undefined ? dataOf(r) : this.artifacts.data(a), r.missing)
          if (!check.ok) throw new Error(`Not updated: fix these, then run it again.\n${check.report}`)
        }
        const v = this.artifacts.update(a, { by, chat: ctx.chat, html: r.html, data: r.data, note: one(p, 'note'), title: one(p, 'title')?.trim() })
        if (check?.c.shots) this.artifacts.setThumbs(a, check.c.shots)
        post(a, v.n)
        this.emit('snapshot')
        return `Updated: artifact ${a.id} “${a.title}” is v${v.n}${r.html ? '' : r.data !== undefined ? ' (same page, new data)' : ' (same page, new title)'}; open views of it change now. ${check?.report ?? ''}`.trim()
      }
      case 'check': {
        if (!rest[0]) throw new Error('shepherdr artifact check <file.html> [--data <file.json>]')
        const r = Artifacts.read(rest[0], one(p, 'data'), cwd)
        return (await this.checkArtifact(r.html!, dataOf(r), r.missing)).report
      }
      case 'show': {
        const a = find(rest[0])
        const last = this.artifacts.latest(a)
        const lines = [
          `${a.id} “${a.title}” in ${this.chatName(a.place)}: v${last.n}, ${age(last.at)} ago by ${last.by}. Its Send and notes go to ${this.chatName(this.keeperOf(a))}.`,
          // kept on the main machine: an agent on another machine gets copies on its own
          `HTML: ${task.forAgent(this.artifacts.file(a.id, last.html, 'html'), 'artifacts', `${a.id}-v${last.html}.html`)}`,
          last.data ? `Data: ${task.forAgent(this.artifacts.file(a.id, last.data, 'json'), 'artifacts', `${a.id}-v${last.data}.json`)}` : 'Data: none',
          `Copy them to edit; shepherdr artifact update ${a.id} makes the new version.`,
          'Versions:',
          ...[...a.versions].reverse().map((v) => `  v${v.n}  ${age(v.at)}  ${v.by}${v.html !== v.n ? (v.data === v.n ? '  (data only)' : '  (title only)') : ''}${v.note ? `  ${v.note}` : ''}`),
        ]
        return lines.join('\n')
      }
      case 'list':
      case undefined: {
        const pr = one(p, 'space') ? placeId.space(this.projectFor(p, ctx).name) : null
        const all = Object.values(this.artifacts.list).filter((a) => !pr || a.place === pr)
        return all.sort((a, b) => b.at - a.at).map((a) => `${a.id}  v${this.artifacts.latest(a).n}  ${a.title}  · ${this.chatName(a.place)} · ${age(a.at)}`).join('\n') || 'No artifacts here yet.'
      }
      case 'rm':
      case 'remove':
      case 'delete': {
        const a = find(rest[0])
        this.artifacts.remove(a.id)
        this.emit('snapshot')
        return `Deleted ${a.id} “${a.title}”.`
      }
    }
    throw new Error('shepherdr artifact new|update|check|list|show|rm')
  }

  private async taskCommand(sub: string | undefined, rest: string[], p: Parsed, ctx: { chat?: string; cwd?: string }) {
    if (sub === 'add') {
      if (!rest[0]?.trim()) throw new Error('shepherdr task add "<title>" --desc "<the whole brief>"')
      if (p.flags.has('after')) throw new Error('--after needs the tasks it waits for: --after SHE-12,SHE-13')
      const odd = [...Object.keys(p.opts), ...p.flags].filter((f) => !['brief', 'desc', 'space', 'base', 'after', 'later', 'agent', 'model', 'effort', 'reviewer', 'reviewer-model', 'reviewer-effort', 'set'].includes(f))
      if (odd.length) throw new Error(`Task add takes no --${odd[0]}: only --desc, --space, --base, --after, --later, --set, --agent, --model, --effort, --reviewer, --reviewer-model and --reviewer-effort`)
      // --set key=value: a How tasks work setting for this task, or what --agent, --reviewer and the like set
      const set: Record<string, string> = {}
      for (const pair of p.opts.set ?? []) {
        const r = setForTask(pair)
        if ('error' in r) throw new Error(r.error)
        if ('flag' in r) (p.opts[r.flag] ??= []).push(r.value)
        else set[r.key] = r.value
      }
      const bare = [...p.flags].filter((f) => f !== 'later')[0]
      if (bare) throw new Error(`--${bare} needs a value`)
      const title = checkTitle(rest[0])
      const named = one(p, 'space')
      if (named && !this.places.byName(named) && !this.places.byKey(named) && !this.places.space(named)) {
        // Helpers reach their own worker. Delegate a foreign target through the owning main installation.
        if (BOX && process.env.SHEPHERDR_MAIN_HOME) {
          const server = JSON.parse(readFileSync(join(process.env.SHEPHERDR_MAIN_HOME, 'server.json'), 'utf8')) as { port: number }
          const r = await fetch(`http://127.0.0.1:${server.port}/api/cli`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ args: taskAddArgs(rest, p), chat: this.requestedNews.known(ctx.chat) }),
            signal: AbortSignal.timeout(20_000),
          })
          const result = await r.json() as { out: string; code: number }
          if (result.code) throw new Error(result.out.trim())
          return result.out.trim()
        }
        const targets = (this.peers?.list() ?? []).flatMap((l) => (l.snap?.places ?? []).filter((x) => !x.home && (x.id === named || x.name === named)).map((x) => ({ l, x })))
        if (targets.length > 1) throw new Error('Several spaces have that name; use its full p:machine:space identity.')
        if (targets.length === 1) {
          const { l, x } = targets[0]
          const args = taskAddArgs(rest, p, x.id.split(':').slice(2).join(':'))
          const result = await this.onPeer<{ out: string; code: number }>(l, '/api/cli', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ args, chat: this.requestedNews.known(ctx.chat) }),
          })
          if (result.code) throw new Error(result.out.trim())
          return result.out.trim()
        }
      }
      const pr = named && this.places.space(named) ? this.places.space(named)! : this.projectFor(p, ctx)
      await validateBase(pr.path, one(p, 'base') ?? pr.base)
      const after = p.opts.after ?? []
      const agent = harnessOf(p, this.settings)
      const reviewer = reviewerOf(p, this.settings)
      const t = this.engine.add({ project: pr.name, base: one(p, 'base'), title, desc: one(p, 'brief') ?? one(p, 'desc'), by: this.byWho(ctx), requester: this.pilotOf(ctx.chat) ? ctx.chat : this.requestedNews.known(ctx.chat), after, later: p.flags.has('later'), agent, reviewer, set })
      const on = [CLI_NAME[t.agent!.kind] ?? t.agent!.kind, t.agent!.model, t.agent!.effort && `${t.agent!.effort} effort`].filter(Boolean).join(', ')
      if (t.after?.length) return `Added ${t.id}: ${t.title}, queued after ${t.after.join(', ')}. Its agent (${on}) reads the brief now and waits; Shepherdr tells it to go once ${t.after.length === 1 ? 'that task is' : 'they are all'} done.`
      if (p.flags.has('later')) return `Added ${t.id}: ${t.title}, for later. Its agent (${on}) reads the brief now and waits for a go (shepherdr task tell ${t.id} "go").`
      if (t.held) return `Added ${t.id}: ${t.title}, held: ${t.held.why === 'slots' ? `all ${this.settings.machine().max} slots are taken` : 'the machine is busy'} (${this.workingLine()}). It shows as Queued and its agent (${on}) starts by itself when there's room, oldest first.`
      return `Added ${t.id}: ${t.title}. Its agent (${on}) starts on the brief now.${after.length ? ' What it would wait for is done already.' : ''}`
    }
    if (sub === 'list' || !sub) {
      const pr = one(p, 'space') ? this.projectFor(p, ctx) : null
      // archived tasks only with --archived, and then only they
      const shown = (t: { archived?: unknown }) => !!t.archived === p.flags.has('archived')
      const ts = this.engine.tasks.filter((t) => (!pr || t.project === placeId.space(pr.name)) && shown(t)).map((t) => this.engine.view(t))
      const others = pr ? [] : (this.peers?.list() ?? []).flatMap((l) => (l.snap?.tasks ?? []).filter(shown).map((t) => ({ ...t, machine: l.rec.machine })))
      const all = doneNewestFirst<(typeof ts)[number] | (typeof others)[number]>([...ts, ...others])
      if (p.flags.has('json')) return JSON.stringify(all.map((t) => ({ id: t.id, title: t.name, status: t.status, sub: statusLine(t), machine: 'machine' in t ? t.machine : undefined, archived: t.archived, pinned: t.pinned })), null, 2)
      const rows = all.map((t) => `${t.id.padEnd(8)} ${t.status.padEnd(5)} ${t.name}${t.pinned ? '  (pinned)' : ''}${statusLine(t) ? `  · ${statusLine(t)}` : ''}${'machine' in t ? `  (on ${t.machine})` : ''}`)
      const archived = p.flags.has('archived') ? 0 : this.engine.tasks.filter((t) => t.archived && (!pr || t.project === placeId.space(pr.name))).length
      const tail = archived ? `\n(${archived} archived: shepherdr task list --archived)` : ''
      return (rows.join('\n') || (p.flags.has('archived') ? 'No archived tasks.' : 'No tasks.')) + tail
    }
    if (sub === 'merge') return this.mergeCommand(rest[0], ctx)
    if (sub === 'delete') {
      if (ctx.chat?.includes('/')) throw new Error("A task's agent can't delete tasks; only a coordinator does, when the human plainly asks.")
      const t = this.engine.task(rest[0] ?? '')
      if (!t) throw new Error(`No task ${rest[0] ?? ''}; shepherdr task delete <id> [--force]`)
      const left = await this.deleteTask(t.id, p.flags.has('force'))
      return `Deleted ${t.id}: its agent, chat, working folder and branch are gone${left.length ? `, except ${left.join(', ')} (remove that by hand)` : ''}.${t.merged ? ` Its commits stay on ${t.base ?? 'main'}.` : ''}`
    }
    const t = this.engine.task(rest[0] ?? '')
    if (!t) throw new Error(`No task ${rest[0] ?? ''}`)
    switch (sub) {
      case 'show': {
        const v = this.engine.view(t)
        if (p.flags.has('json')) return JSON.stringify(v, null, 2)
        return [`${v.id} ${v.name}`, `State: ${v.state}${statusLine(v) ? ` · ${statusLine(v)}` : ''}${v.pinned ? ' · pinned' : ''}`, `Added: ${v.created}`, v.branch ? `Branch: ${v.branch}` : '', v.base ? `Merges into: ${v.base}` : '', v.desc ? `\n${v.desc}` : ''].filter(Boolean).join('\n')
      }
      case 'chat': {
        const c = this.chats.chat(`${t.id}/Agent`)
        if (!c?.messages.length) return `${t.id} has no messages yet.`
        return c.messages.slice(-12).map((m) => `${m.who === 'you' ? this.user : t.id}: ${excerpt(m.text ?? m.question?.title ?? '', 400)}`).join('\n')
      }
      case 'tell': {
        // a coordinator's go to a task that waits starts it only when this machine has room
        const r = await this.engine.tell(t.id, rest.slice(1).join(' '), { gate: !ctx.chat?.includes('/') })
        if (r.held) return `${t.id} is held: ${r.held === 'slots' ? `all ${this.settings.machine().max} slots are taken` : 'the machine is busy'} (${this.workingLine()}). It shows as Queued and gets your message when there's room, oldest first.`
        return `Told ${t.id}.`
      }
      case 'queue': {
        const refs = p.opts.after ?? []
        if (!refs.length) throw new Error('shepherdr task queue <id> --after SHE-12[,SHE-13]  (--after none clears it)')
        const none = refs.length === 1 && /^(none|nothing|-)$/i.test(refs[0].trim())
        const r = this.engine.queue(t.id, none ? [] : refs, { self: ctx.chat === `${t.id}/Agent` })
        if (r.queued.length) return `${t.id} is queued after ${r.queued.join(', ')}. ${ctx.chat === `${t.id}/Agent` ? 'Stop at a clean point, reply in one line and end your turn: Shepherdr tells you to go.' : 'Its agent is told to wait; Shepherdr tells it to go once they are done.'}`
        if (r.went) return t.held ? `${t.id} waits for no task now, but is held: ${t.held.why === 'slots' ? `all ${this.settings.machine().max} slots are taken` : 'the machine is busy'} (${this.workingLine()}). Its agent gets the go when there's room.` : `${t.id} waits for nothing more: its agent is told to go.`
        return none ? `${t.id} was not queued.` : `${t.id} isn't queued: what it would wait for is done already.`
      }
      case 'stop': {
        const kept = await this.engine.stopTask(t.id)
        return `Stopped ${t.id}: its agent is closed${kept.length ? `; kept ${kept.join(', ')}` : ''}. Writing to it starts it again.`
      }
      case 'close': {
        if (ctx.chat?.includes('/')) throw new Error(`Coordinators close tasks. A task's agent reports with shepherdr ready ${ctx.chat.split('/')[0]} (with no changes on its branch, that is Done at once).`)
        const { said, facts } = summaryOpts(p)
        const { kept } = await this.engine.close(t.id, said, facts)
        return `Closed ${t.id}: it is Done, with nothing to merge, and its agent is closed${kept.length ? `; kept ${kept.join(', ')}` : t.worktree ? '; its working folder and branch are gone' : ''}.`
      }
      case 'archive':
      case 'unarchive': {
        if (ctx.chat?.includes('/')) throw new Error(`Only a coordinator ${sub}s tasks, when the human asks.`)
        if (sub === 'unarchive') {
          if (!t.archived) return `${t.id} isn't archived.`
          this.engine.unarchive(t.id)
          this.emit('snapshot')
          return `Brought ${t.id} back: it shows in its lists again (${this.engine.view(t).state}).`
        }
        if (t.archived) return `${t.id} is archived already.`
        const r = await this.engine.archive(t.id)
        this.emit('snapshot')
        return `Archived ${t.id}${r.stopped ? `: its agent was stopped first${r.kept.length ? `; kept ${r.kept.join(', ')}` : ''}` : ''}. It is out of every list; search and Archived still find it, and shepherdr task unarchive ${t.id} brings it back.`
      }
      case 'pause': {
        if (ctx.chat?.includes('/')) throw new Error(`Only a coordinator pauses tasks, when the human asks. To wait yourself: shepherdr todo ${ctx.chat.split('/')[0]}.`)
        await this.engine.pause(t.id)
        this.emit('snapshot')
        return `Paused ${t.id}: its agent was interrupted and it is To do. Its work, worktree and chat stay; any message to it (task tell) is the go to go on.`
      }
      case 'pin':
      case 'unpin': {
        if (ctx.chat?.includes('/')) throw new Error(`Only a coordinator ${sub}s tasks, when the human asks.`)
        const on = sub === 'pin'
        if (!!t.pinned === on) return on ? `${t.id} is pinned already.` : `${t.id} isn't pinned.`
        this.engine.pin(t.id, on)
        this.emit('snapshot')
        return on ? `Pinned ${t.id}: it shows in Pinned at the top of its tasks.` : `Unpinned ${t.id}: it is back in its group (${this.engine.view(t).state}).`
      }
    }
    throw new Error('shepherdr task add|list|show|tell|queue|stop|close|archive|unarchive|pin|unpin|pause|merge|delete')
  }

  /** shepherdr restart <space|id> [--agent CLI] [--model ID] [--effort LEVEL] [--save]: a task's agent restarts only
   *  its own task's */
  private async restartCommand(target: string | undefined, p: Parsed, ctx: { chat?: string }) {
    const usage = 'shepherdr restart <space|task id> [--agent CLI] [--model ID] [--effort LEVEL] [--save]'
    const odd = [...Object.keys(p.opts), ...p.flags].filter((f) => !['agent', 'model', 'effort', 'save'].includes(f))
    if (!target || odd.length) throw new Error(odd.length ? `Restart takes no --${odd[0]}: ${usage}` : usage)
    const t = this.engine.task(target)
    const peer = t ? undefined : (this.peers?.list() ?? []).flatMap((l) => l.snap?.tasks ?? []).find((x) => x.id.toUpperCase() === target.toUpperCase())
    const place = t || peer ? undefined : this.placeList().find((x) => x.name === target || x.id === target)
    const key = t ? `${t.id}/Agent` : peer ? `${peer.id}/Agent` : place?.id
    if (!key) throw new Error(`No space or task ${target}; ${usage}`)
    if (ctx.chat?.includes('/') && ctx.chat !== key) throw new Error("A task's agent restarts only its own agent; ask the coordinator.")
    const cli = one(p, 'agent')
    const kind = cli === undefined ? undefined : kindOf(cli)
    if (cli !== undefined && !kind) throw new Error(`No CLI called ${cli}; herdr starts ${CLIS.join(', ')}`)
    const info = (await this.act({ type: 'restart-info', chat: key })) as { ok: boolean; error?: string; info?: RestartInfo; waiting?: boolean }
    if (info.waiting) throw new Error(`${target}'s machine is out of reach: restart it once it is back.`)
    if (!info.ok || !info.info) throw new Error(info.error ?? 'It could not be restarted.')
    const on = kind ?? info.info.want.kind
    // what Settings say unless named: the model and effort only where they fit the CLI it restarts on
    const keep = on === info.info.want.kind
    const opts = fit(p, '', on, keep ? info.info.want.model : undefined)
    const model = 'model' in opts ? opts.model || undefined : keep ? info.info.want.model : undefined
    const effort = 'effort' in opts ? opts.effort || undefined : keep ? info.info.want.effort : undefined
    const r = (await this.act({ type: 'restart', chat: key, kind: on, model, effort, save: p.flags.has('save') })) as { ok: boolean; error?: string; waiting?: boolean; on?: string }
    if (r.waiting) return `${target}'s machine is out of reach: it restarts once it is back.`
    if (!r.ok) throw new Error(r.error ?? 'It could not be restarted.')
    return `Restarted ${t?.id ?? peer?.id ?? place!.name} on ${r.on}${p.flags.has('save') ? `, now its space's Settings too` : ''}. A card in its chat says so.`
  }

  /** delete a task (its agent, herdr space, worktree, branch, chat and record) and what this side kept of its chat */
  private async deleteTask(id: string, force: boolean) {
    const key = `${id}/Agent`
    const left = await this.engine.deleteTask(id, { force })
    this.shares.forget(id)
    this.agents.dropWhere((o) => o.key === key && !!o.cid?.startsWith('guest:'))
    rmSync(join(HOME, 'inbox', chatDir(key)), { recursive: true, force: true })
    this.replyFns.delete(key)
    this.lastAgentMsg.delete(key)
    this.emit('snapshot')
    return left
  }

  /** a task's own agent merges its own task only; coordinators and you merge any */
  private async mergeCommand(id: string | undefined, ctx: { chat?: string }) {
    const t = this.engine.task(id ?? '')
    if (!t) throw new Error(`No task ${id ?? ''}; shepherdr merge <id>`)
    if (ctx.chat?.includes('/') && ctx.chat.split('/')[0].toUpperCase() !== t.id.toUpperCase()) throw new Error(`A task's agent merges only its own task, not ${t.id}.`)
    const r = await this.engine.merge(t.id, { self: ctx.chat === `${t.id}/Agent` })
    if (!r.ok) throw new Error(r.error)
    return `Merged ${t.id} into ${t.base}${r.note ? ` (${r.note})` : ''}.${ctx.chat === `${t.id}/Agent` ? ' Your worktree, branch and herdr space close once this turn ends: do nothing more in them.' : ''}`
  }
}

/** how long one line of another space's news may be for the main machine's home space */
const OVERVIEW_MAX = 240

/** how a coordinator answers news the human sees as a card: the card is never the chat's last word */
const REPLY_AFTER_CARD =
  'reply after it in one or two short lines of plain words: what it means here, what comes next, and whether the human needs to know or do anything (“Letter garden is live. TG-30 starts next, nothing needed from you.”). Never <no-reply> to it.'

/** what a task holds, in words for the screen without its path: "uncommitted changes" */
/** who added a task an automation added: "the automation “Nightly”" */
const BY_AUTOMATION = 'the automation'


const heldWords = (h: string) => /\(([^)]*)\)$/.exec(h)?.[1] ?? h

/** a time left as minutes: "5m", "5 min", "90", "1h", "1h20m", "1.5h"; null when it is none of those */
export function minutesOf(text: string): number | null {
  const m = text.trim().toLowerCase().match(/^(?:(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*(?:m|mins?|minutes?)?)?$/)
  if (!m || (m[1] === undefined && m[2] === undefined)) return null
  return Math.round(Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0))
}

/** a task's line in the CLI, as on screen: its agent's own line while it works, else its standard status line (never the brief) */
function statusLine(t: Task) {
  return t.status === 'work' && t.report && !t.report.paused ? t.report.msg : t.sub
}

/** a stopped task's Browser item */
const STOPPED = { ready: false, hint: 'The browser closed when the task was stopped. Write to the task to start it again.' }

/** a chat's own folder in the inbox: never "." or "..", so it can't lead out of it */
function chatDir(chat: string) {
  return chat.replace(/[^a-zA-Z0-9_.-]+/g, '_').replace(/^\.+/, '_')
}

function clock(t: number) {
  return new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
}

/** task add's --agent, --model and --effort: what it sets for this one task, refused when it makes no sense */
function harnessOf(p: Parsed, settings: Settings): { kind?: string; model?: string; effort?: string } {
  const cli = one(p, 'agent')
  const kind = cli === undefined ? undefined : kindOf(cli)
  if (cli !== undefined && !kind) throw new Error(`No CLI called ${cli}; herdr starts ${CLIS.join(', ')}`)
  if (kind) {
    const problem = harnessProblem({ kind })
    if (problem) throw new Error(problem)
  }
  const h = settings.harness('task')
  return { ...(kind ? { kind } : {}), ...fit(p, '', kind ?? h.kind, kind && kind !== h.kind ? undefined : h.model) }
}

/** task add's --reviewer, --reviewer-model and --reviewer-effort: who reviews this one task's change, refused when it
 *  makes no sense */
function reviewerOf(p: Parsed, settings: Settings): { kind?: string; model?: string; effort?: string } {
  const cli = one(p, 'reviewer')
  if (cli !== undefined && refuse('reviewer.agent', cli)) throw new Error(`--reviewer ${cli}: ${refuse('reviewer.agent', cli)}`)
  const kind = cli === undefined ? undefined : kindOf(cli)
  const h = settings.harness('reviewer')
  return { ...(kind ? { kind } : {}), ...fit(p, 'reviewer-', kind ?? h.kind, kind && kind !== h.kind ? undefined : h.model) }
}

/** a --model and --effort as this CLI takes them (a model by its id), refused when it has no such model, or the model
 *  (or else `model`, Settings') takes no such level; default: the CLI's own */
function fit(p: Parsed, flag: '' | 'reviewer-', kind: string, model?: string): { model?: string; effort?: string } {
  const m = one(p, `${flag}model`)?.trim()
  const e = one(p, `${flag}effort`)?.trim().toLowerCase()
  const name = CLI_NAME[kind] ?? kind
  const c = modelsOf(kind)
  if (((m && m !== 'default') || (e && e !== 'default')) && !c) throw new Error(`Shepherdr passes a model and effort to Claude Code, Codex and pi only; ${name} runs on its own`)
  if (m !== undefined && refuse(`task.model`, m)) throw new Error(`--${flag}model ${m}: ${refuse('task.model', m)}`)
  const found = m && m !== 'default' ? findModel(kind, m) : undefined
  if (m && m !== 'default' && knowsModels(kind) && !found) throw new Error(`--${flag}model ${m}: ${name} has no such model. It takes ${c!.models.map((x) => x.id).join(', ')}, or default`)
  const on = m === undefined ? model : m === 'default' ? undefined : (found?.id ?? m)
  if (e !== undefined && e !== 'default') {
    const levels = effortsOf(kind, on)
    if (!levels.includes(e)) throw new Error(levels.length ? `--${flag}effort takes default, ${levels.join(', ')}${on ? ` on ${findModel(kind, on)?.label ?? on}` : ` on ${name}`}` : `--${flag}effort: ${findModel(kind, on)?.label ?? on} takes no effort level`)
  }
  const pick = (v?: string) => (v === undefined ? undefined : v === 'default' ? '' : v)
  return Object.fromEntries(Object.entries({ model: pick(m === undefined ? undefined : (found?.id ?? m)), effort: pick(e) }).filter(([, v]) => v !== undefined))
}

/** a worker's shepherdr command run by the main machine's Shepherdr, as the main machine's own */
async function mainCli(args: string[]): Promise<{ out: string; code: number }> {
  try {
    const { port } = JSON.parse(readFileSync(join(process.env.SHEPHERDR_MAIN_HOME ?? '', 'server.json'), 'utf8')) as { port: number }
    const r = await fetch(`http://127.0.0.1:${port}/api/cli`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ args }) })
    return (await r.json()) as { out: string; code: number }
  } catch {
    return { out: "The main machine's Shepherdr can't be reached right now (it may be restarting): try again in a minute.", code: 1 }
  }
}

/** a worker's Everywhere defaults: the main machine's settings file, as it is now */
function sharedEverywhere(): Record<string, string> | null {
  const dir = process.env.SHEPHERDR_SHARED_HOME
  if (!dir) return null
  try {
    return (JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { everywhere?: Record<string, string> }).everywhere ?? null
  } catch {
    return null
  }
}

/** Preserve all task options when a helper asks for a task on another machine. */
function taskAddArgs(rest: string[], p: Parsed, space?: string): string[] {
  return ['task', 'add', ...rest, ...Object.entries(p.opts).flatMap(([key, values]) => (key === 'space' && space ? [space] : values).flatMap((value) => [`--${key}`, value])), ...[...p.flags].map((key) => `--${key}`)]
}
