// Restart through Agents and the socket boundary, never a real herdr or CLI. The close refusal models herdr's
// close_pane guard: the parent's last pane must not implicitly close its linked-worktree group.
import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentInfo, ProcessInfo } from '../server/live/herdr.ts'

const home = mkdtempSync(join(tmpdir(), 'shep-restart-'))
process.env.SHEPHERDR_HOME = home
process.env.HERDR_SOCKET_PATH = join(home, 'herdr.sock')
delete process.env.SHEPHERDR_BOX
const { Agents } = await import('../server/live/agents.ts')
const { Revivals } = await import('../server/live/revive.ts')
const { writeJson } = await import('../server/store.ts')

const key = 'p:test:repo'
const name = 'shep-repo'
const cwd = join(home, 'repo')
mkdirSync(cwd)
const spec = { key, name, kind: 'pi', cwd, workspace: 'repo', tab: 'Coordinator' }
// a second chat of the same space, in herdr's own workspace: what a repair pass must not hold up for another agent
const peerKey = 'p:test:repo-peer'
const peerSpec = { key: peerKey, name: 'someone-else', kind: 'pi', cwd, workspace: 'child', tab: 'Agent' }
/** the scope a coordinator's scoped credential proof is issued for */
const chain = ['p:test:repo', 'm:test', 'all']
const old: AgentInfo = { name, agent: 'pi', agent_status: 'idle', pane_id: 'parent:old', workspace_id: 'parent', tab_id: 'old', cwd, interactive_ready: true }
const sibling: AgentInfo = { ...old, name: 'someone-else', pane_id: 'child:agent', workspace_id: 'child', tab_id: 'child' }
const sockets = new Set<Socket>()
let answer: (method: string, params: Record<string, any>) => unknown
const server = createServer((socket) => {
  sockets.add(socket)
  socket.on('close', () => sockets.delete(socket))
  let buffer = ''
  socket.on('data', async (data) => {
    buffer += data
    const end = buffer.indexOf('\n')
    if (end < 0) return
    const { id, method, params } = JSON.parse(buffer.slice(0, end))
    buffer = buffer.slice(end + 1)
    try {
      const result = await answer(method, params)
      // A subscription stays open until Agents.stop; no events are needed for these explicit refreshes.
      if (method === 'events.subscribe') socket.write(`${JSON.stringify({ id, result })}\n`)
      else socket.end(`${JSON.stringify({ id, result })}\n`)
    } catch (error) {
      const e = error as { code?: string; message: string }
      socket.end(`${JSON.stringify({ id, error: { code: e.code ?? 'test_error', message: e.message } })}\n`)
    }
  })
})
await new Promise<void>((resolve) => server.listen(process.env.HERDR_SOCKET_PATH, resolve))
afterAll(() => { for (const socket of sockets) socket.destroy(); server.close() })

function world(o: { refuseClose?: boolean; refuseTab?: boolean; refuseStart?: boolean; startLost?: boolean; extraPane?: boolean; wait?: () => Promise<void>; finished?: boolean; system?: string; atShell?: boolean; agentGetDown?: boolean; routing?: boolean; peer?: boolean; paneUnrecorded?: boolean } = {}) {
  const panes = new Set([old.pane_id, sibling.pane_id, ...(o.extraPane ? ['parent:human'] : [])])
  const agents = new Map([[name, { ...old }], ['someone-else', { ...sibling }]])
  const closed: string[] = []
  const started: { pane: string; args: string[] }[] = []
  const messages: { pane: string; text: string }[] = []
  const refused: string[] = []
  // what a route attempt really asks herdr and the provisioning command, when a test wants to see it (`routing`): a pane
  // herdr answers for holds one Pi with a pid of its own, and every pane keeps the same one. Two panes a test can make
  // herdr slow to answer for, or say are gone, without touching anything real.
  const pids = new Map<string, number>()
  const pidOf = (pane: string) => {
    if (!pids.has(pane)) pids.set(pane, 4000 + pids.size)
    return pids.get(pane)!
  }
  // what the pane reports after the helper's write: a pid that exited while it wrote, and something else took its place
  const swaps = new Map<string, number>()
  const reads = new Map<string, number>()
  const hang = new Set<string>()
  /** the panes herdr has not answered for yet: a pass that came back while these are still open did not wait on them */
  const open = new Set<string>()
  const gone = new Set<string>()
  const binds: { pid: number; route: Record<string, any> }[] = []
  let next = 0
  const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }) }
  answer = (method, p) => {
    switch (method) {
      case 'agent.list': return { agents: [...agents.values()] }
      case 'agent.get': return o.agentGetDown ? fail('timeout', 'herdr agent.get timed out') : { agent: agents.get(p.target) }
      case 'agent.wait': return (o.wait?.() ?? Promise.resolve()).then(() => {
        const agent = agents.get(p.target)!
        agent.interactive_ready = true
        agent.launch_pending = false
        return { agent }
      })
      case 'workspace.list': return { workspaces: [
        { workspace_id: 'parent', label: 'repo', worktree: { checkout_path: cwd, repo_root: cwd, is_linked_worktree: false } },
        { workspace_id: 'child', label: 'task', worktree: { checkout_path: join(home, 'worktree'), repo_root: cwd, is_linked_worktree: true } },
      ] }
      case 'tab.create': {
        if (o.refuseTab) fail('unavailable', 'could not create a replacement tab')
        if (p.workspace_id !== 'parent') fail('wrong_workspace', 'must preserve the agent workspace')
        const pane = `parent:new-${++next}`
        panes.add(pane)
        return { tab: { tab_id: `new-${next}` }, root_pane: { pane_id: pane } }
      }
      case 'pane.close': {
        if (o.refuseClose && p.pane_id === old.pane_id) fail('confirmation_required', 'closing this pane would close a worktree group')
        if (p.pane_id.startsWith('parent:') && [...panes].filter((id) => id.startsWith('parent:')).length === 1) {
          refused.push(p.pane_id)
          fail('confirmation_required', 'closing this pane would close a worktree group')
        }
        closed.push(p.pane_id)
        panes.delete(p.pane_id)
        for (const [name, agent] of agents) if (agent.pane_id === p.pane_id) agents.delete(name)
        return {}
      }
      case 'agent.start': {
        if (o.refuseStart) fail('launch_failed', 'could not start the replacement')
        // herdr took the launch and its answer was lost on the way back: the CLI is up in that pane all the same
        if (o.startLost) {
          if (!agents.has(p.name)) agents.set(p.name, { ...old, agent: p.kind, pane_id: p.pane_id, interactive_ready: true })
          fail('lost', 'the connection to herdr broke during agent.start')
        }
        if (agents.has(p.name)) fail('duplicate_agent_name', 'old agent still owns the name')
        started.push({ pane: p.pane_id, args: p.args })
        const agent = { ...old, agent: p.kind, pane_id: p.pane_id, interactive_ready: !o.wait, launch_pending: !!o.wait }
        agents.set(p.name, agent)
        return { agent }
      }
      case 'pane.process_info': {
        if (!panes.has(p.pane_id) || gone.has(p.pane_id)) fail('pane_not_found', 'gone')
        // herdr answers for this pane late: an attempt that waits for it is over before the answer arrives
        if (hang.has(p.pane_id)) {
          open.add(p.pane_id)
          return new Promise<void>((resolve) => setTimeout(resolve, 1_500)).then(() => {
            open.delete(p.pane_id)
            return { process_info: { shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [{ argv: ['/bin/sh'] }] } }
          })
        }
        const agent = [...agents.values()].find((a) => a.pane_id === p.pane_id)
        // No real PID: route provisioning must not bind a test to a host process. What herdr reports of a pane: a live pi
        // writes over its own command line as it starts, so it reads `pi` alone there whatever files it was started with;
        // a pane whose agent ended (`atShell`) or that holds none shows the shell at its prompt
        const read = (reads.get(p.pane_id) ?? 0) + 1
        reads.set(p.pane_id, read)
        const swapped = swaps.get(p.pane_id)
        const pid = swapped !== undefined && read > 1 ? swapped : pidOf(p.pane_id)
        const info: ProcessInfo = (o.atShell && p.pane_id === old.pane_id) || !agent
          ? { shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [{ argv: ['/bin/sh'] }] }
          : { shell_pid: 100, foreground_process_group_id: 200, foreground_processes: [{ argv: ['pi'], ...(o.routing ? { pid } : {}) }] }
        return { process_info: info }
      }
      case 'agent.prompt': {
        const agent = agents.get(p.target)
        if (!agent) return fail('agent_not_found', 'gone')
        messages.push({ pane: agent.pane_id, text: p.text })
        return {}
      }
      case 'events.subscribe':
      case 'pane.read': return {}
      default: fail('unexpected_request', method)
    }
  }
  // a record Shepherdr launched: it writes `finished` on every launch, so a live one reads false, and only a stopped one
  // (`o.finished`) reads true. It knows the pane it was started in, as every launch records.
  writeJson('agents.json', {
    [key]: { ...spec, ...(o.system ? { system: o.system } : {}), sessionId: 'saved-session', logs: [join(home, 'saved-session.jsonl')], started: 1, finished: !!o.finished, ...(o.paneUnrecorded ? {} : { startedPane: old.pane_id }) },
    ...(o.peer ? { [peerKey]: { ...peerSpec, sessionId: 'peer-session', logs: [], started: 1, finished: false, startedPane: sibling.pane_id } } : {}),
  })
  writeJson('outbox.json', [])
  return { a: new Agents(), panes, agents, closed, started, messages, refused, binds, hang, open, gone, swaps, pidOf }
}

test('restart preserves a parent worktree group, its other agent, and the coordinator session', async () => {
  const w = world()
  try {
    await w.a.refresh()
    const restarted = await w.a.restart(spec)
    expect(restarted?.pane_id).not.toBe(old.pane_id)
    expect(w.refused).toEqual([])
    expect(w.closed).toEqual([old.pane_id])
    expect(w.panes.has(sibling.pane_id)).toBe(true)
    expect(w.agents.get('someone-else')).toEqual(sibling)
    expect(w.started).toEqual([{ pane: restarted!.pane_id, args: ['--session-id', 'saved-session'] }])
    expect(w.a.record(key)?.logs).toEqual([join(home, 'saved-session.jsonl')])
    expect(w.a.record(key)?.finished).toBe(false)
  } finally { w.a.stop() }
})

test('a refused close does not mark the surviving agent finished or strand its waiting message', async () => {
  const w = world({ refuseClose: true })
  let prepared = false
  w.a.prepare = async (input) => { prepared = true; return input }
  try {
    await w.a.refresh()
    w.a.pauseDelivery(key, true)
    const queued = await w.a.send(key, 'Keep my queued words', { cid: 'close-refused' })
    await expect(w.a.restart(spec)).rejects.toThrow('closing this pane would close a worktree group')
    // No refresh-based repair is needed: a failed close never ended this run.
    expect(w.a.record(key)?.finished).not.toBe(true)
    expect(w.a.record(key)?.sessionId).toBe('saved-session')
    expect(w.started).toEqual([])
    expect(w.closed).toEqual([])
    expect(prepared).toBe(false)
    expect(w.a.waiting(key)).toEqual([queued.item])
    const delivered = new Promise<void>((resolve) => w.a.on('sent', (item) => { if (item.cid === 'close-refused') resolve() }))
    w.a.pauseDelivery(key, false)
    await delivered
    expect(w.messages).toEqual([{ pane: old.pane_id, text: 'Keep my queued words' }])
    expect(w.a.holdOf(key)).toBeUndefined()
  } finally { w.a.stop() }
})

test('queued, mid-restart and subsequent messages go to the replacement once it is ready, once each', async () => {
  let waiting!: () => void, ready!: () => void
  const entered = new Promise<void>((resolve) => (waiting = resolve))
  const release = new Promise<void>((resolve) => (ready = resolve))
  const w = world({ wait: async () => { waiting(); await release } })
  try {
    await w.a.refresh()
    w.a.pauseDelivery(key, true)
    const before = await w.a.send(key, 'Before restart', { cid: 'before' })
    const restarting = w.a.restart(spec)
    await entered
    w.a.pauseDelivery(key, false)
    const during = await w.a.send(key, 'During restart', { cid: 'during' })
    expect(during).toMatchObject({ waiting: true, waitsFor: 'start' })
    expect(w.messages).toEqual([])
    expect(w.a.waiting(key).map((item) => item.id)).toEqual([before.item.id, during.item.id])
    const cids: string[] = []
    const delivered = new Promise<void>((resolve) => w.a.on('sent', (item) => {
      if (item.cid) cids.push(item.cid)
      if (cids.length === 3) resolve()
    }))
    ready()
    const replacement = await restarting
    await w.a.send(key, 'After restart', { cid: 'after' })
    await delivered
    expect(cids).toEqual(['before', 'during', 'after'])
    expect(w.messages).toEqual(['Before restart', 'During restart', 'After restart'].map((text) => ({ pane: replacement!.pane_id, text })))
    expect(w.a.waiting(key)).toEqual([])
    expect(w.a.holdOf(key)).toBeUndefined()
    expect(w.a.record(key)?.sessionId).toBe('saved-session')
  } finally { ready(); w.a.stop() }
}, 10_000)

test('a replacement-tab failure leaves the old run and its messages usable', async () => {
  const w = world({ refuseTab: true })
  let prepared = false
  w.a.prepare = async (input) => { prepared = true; return input }
  try {
    await w.a.refresh()
    await expect(w.a.restart(spec)).rejects.toThrow('could not create a replacement tab')
    expect(prepared).toBe(false)
    expect(w.closed).toEqual([])
    expect(w.started).toEqual([])
    expect(w.a.record(key)?.finished).not.toBe(true)
    expect(w.a.record(key)?.sessionId).toBe('saved-session')
    expect((await w.a.send(key, 'Still here', { cid: 'tab-failed' })).waiting).toBe(false)
    expect(w.messages).toEqual([{ pane: old.pane_id, text: 'Still here' }])
  } finally { w.a.stop() }
})

test('a restart does not close an unrelated pane in the same workspace', async () => {
  const w = world({ extraPane: true })
  try {
    await w.a.refresh()
    await w.a.restart(spec)
    expect(w.closed).toEqual([old.pane_id])
    expect(w.panes.has('parent:human')).toBe(true)
    expect(w.panes.has(sibling.pane_id)).toBe(true)
  } finally { w.a.stop() }
})

test('a failed replacement start retains the reserved shell and worktree workspace', async () => {
  const w = world({ refuseStart: true })
  try {
    await w.a.refresh()
    w.a.pauseDelivery(key, true)
    const queued = await w.a.send(key, 'Keep this after a failed start', { cid: 'start-failed' })
    await expect(w.a.restart(spec)).rejects.toThrow('could not start the replacement')
    expect(w.closed).toEqual([old.pane_id])
    expect(w.panes.has('parent:new-1')).toBe(true)
    expect(w.panes.has(sibling.pane_id)).toBe(true)
    expect(w.a.waiting(key)).toEqual([queued.item])
    expect(w.a.record(key)?.sessionId).toBe('saved-session')
    expect(w.a.record(key)?.logs).toEqual([join(home, 'saved-session.jsonl')])
  } finally { w.a.stop() }
}, 15_000)

test('preparation runs only after the old pane closes, and its failure keeps the reserved shell', async () => {
  const w = world()
  w.a.prepare = async () => {
    expect(w.closed).toEqual([old.pane_id])
    throw new Error('could not prepare isolation')
  }
  try {
    await w.a.refresh()
    await expect(w.a.restart(spec)).rejects.toThrow('could not prepare isolation')
    expect(w.closed).toEqual([old.pane_id])
    expect(w.panes.has('parent:new-1')).toBe(true)
    expect(w.panes.has(sibling.pane_id)).toBe(true)
    expect(w.started).toEqual([])
    expect(w.a.record(key)?.sessionId).toBe('saved-session')
  } finally { w.a.stop() }
})

test('refresh takes back a finished record whose agent is still present, so sends need not wait for another start', async () => {
  const w = world({ finished: true })
  try {
    await w.a.refresh()
    expect(w.a.record(key)?.finished).toBe(false)
    expect((await w.a.send(key, 'Recovered', { cid: 'recovered' })).waiting).toBe(false)
    expect(w.messages).toEqual([{ pane: old.pane_id, text: 'Recovered' }])
    expect(w.started).toEqual([])
  } finally { w.a.stop() }
})

// Shepherdr restarted; its coordinator keeps running in herdr's pane. A live pi writes over its own command line as it
// starts, so the pane reads `pi` and no option at all: nothing says which files it runs on, and it must not be called
// outdated from that (a start nobody needed, then a card saying so when it did not help).
test('a running coordinator whose CLI hides its own command line is never called outdated nor started again', async () => {
  const w = world({ system: 'You are the coordinator of this space.' })
  // the tries the source's revival loop spends: the ones that ended in "and starting it again didn't help"
  const revivals = new Revivals()
  try {
    await w.a.refresh()
    const decisions: string[] = []
    for (let t = 0; t <= 10 * 60_000; t += 15_000) {
      const why = await w.a.wrong(key)
      if (!why) { revivals.fine(key, t); continue }
      const go = revivals.seen(key, t)
      if (go) decisions.push(go)
    }
    expect(decisions).toEqual([])
    // nothing is closed or started, and the chat's session, record and what waits stay as they were
    expect(w.closed).toEqual([])
    expect(w.started).toEqual([])
    expect(w.a.record(key)?.sessionId).toBe('saved-session')
    expect(w.a.record(key)?.finished).toBe(false)
  } finally { w.a.stop() }
})

// The same after a relaunch it did need: its CLI exited, so it is started again on its session, what waited goes in, and
// the agent that comes back is not judged outdated either. Judging it so is what left the chat saying its agent kept
// running on outdated settings and that starting it again did not help.
test('a coordinator started again after its CLI exited is not judged outdated once it is back, and what waited goes in', async () => {
  const system = 'You are the coordinator of this space.'
  const w = world({ system, atShell: true, extraPane: true })
  try {
    await w.a.refresh()
    expect(await w.a.wrong(key)).toBe('exited')
    w.a.pauseDelivery(key, true)
    const queued = await w.a.send(key, 'Carry on where you left off', { cid: 'relaunch-wait' })
    expect(queued).toMatchObject({ waiting: true })
    const delivered = new Promise<void>((resolve) => w.a.on('sent', (item) => { if (item.cid === 'relaunch-wait') resolve() }))
    await w.a.relaunch(key, true, () => w.a.ensure({ ...spec, system }))
    expect(w.started).toHaveLength(1)
    // the launch really named the file it starts on, while what runs in the pane still shows no option at all
    expect(w.started[0]!.args).toContain('--append-system-prompt')
    expect(w.a.record(key)?.system).toBe(system)
    expect(w.a.record(key)?.sessionId).toBe('saved-session')
    expect(await w.a.wrong(key)).toBeUndefined()
    w.a.pauseDelivery(key, false)
    await delivered
    expect(w.messages).toEqual([{ pane: w.started[0]!.pane, text: 'Carry on where you left off' }])
    expect(w.a.waiting(key)).toEqual([])
  } finally { w.a.stop() }
}, 20_000)

// What a wake's bounded look at one session decides: a routed, ready CLI is ready; the same CLI herdr answers for with its
// route still unbound is running, not failed (and the look asks for that one route itself); a pane read that timed out is
// not evidence the CLI went away; and a pane whose shell is back in the foreground means the run is over. Nothing here
// starts, closes or renames anything.
test("a wake's look calls a routed CLI ready and an unrouted one running, repairing only that one route", async () => {
  const w = world()
  try {
    await w.a.refresh()
    w.a.resumeWaits = [0, 0]
    w.a.resumeWait = async () => undefined
    const binds: string[] = []
    w.a.bindRouteNow = async (target) => {
      binds.push(target)
      return false
    }
    const unrouted = await w.a.waitSleepResumed(key)
    expect(unrouted.state).toBe('running')
    expect(unrouted.unmet).toEqual(['its command route is not bound'])
    // one bind each look that found it unrouted, on that one agent, and never a start or a close
    expect(binds.length).toBeGreaterThanOrEqual(2)
    expect(binds.every((target) => target === key)).toBe(true)
    expect(w.started).toEqual([])
    expect(w.closed).toEqual([])
    // the same session, once its route is bound, is ready
    w.a.routed = () => true
    const ready = await w.a.waitSleepResumed(key)
    expect(ready).toMatchObject({ state: 'ready', unmet: [] })
    expect(w.started).toEqual([])
    expect(w.closed).toEqual([])
  } finally { w.a.stop() }
})

test("a pane read that timed out is not evidence that the CLI herdr answers for went away", async () => {
  const w = world()
  try {
    await w.a.refresh()
    w.a.panes.info = async () => {
      throw Error('pane.process_info timed out')
    }
    w.a.resumeWaits = [0]
    w.a.resumeWait = async () => undefined
    w.a.bindRouteNow = async () => false
    const look = await w.a.waitSleepResumed(key)
    expect(look.state).toBe('running')
    expect(look.unmet).toContain('its pane could not be read')
    expect(w.closed).toEqual([])
    expect(w.started).toEqual([])
  } finally { w.a.stop() }
})

test('a run whose CLI exited is not running, so only a real failure keeps it asleep for a retry', async () => {
  const w = world({ atShell: true })
  try {
    await w.a.refresh()
    w.a.resumeWaits = []
    const look = await w.a.waitSleepResumed(key)
    expect(look.state).toBe('absent')
    expect(look.unmet).toContain('its pane no longer holds it')
    expect(w.closed).toEqual([])
    expect(w.started).toEqual([])
    // and no later look makes it ready: its run is over, so its session waits for another Wake
    expect(await w.a.resumeNow(key)).toMatchObject({ state: 'absent' })
  } finally { w.a.stop() }
})

// A start whose answer never came back is not a start that never happened: herdr takes a launch by queueing it, so the pane
// may hold the CLI within the moment, or very soon. Closing it there loses the agent the human just asked for (and its
// session's work with it), so a failed launch closes nothing and its record is not called finished.
test('a start whose answer was lost does not close its pane or finish the run', async () => {
  const w = world({ startLost: true })
  try {
    // its CLI is not running now (the record is, its session too): this start is no replacement, so nothing reserves a pane
    w.agents.delete(name)
    await w.a.refresh()
    const failure = await w.a.ensure(spec).then(() => undefined, (e: Error) => e)
    expect(failure).toBeInstanceOf(Error)
    // the pane that start was given is still there, and the run keeps its session for the next start
    expect(w.closed).toEqual([])
    expect([...w.panes].some((pane) => pane.startsWith('parent:new-'))).toBe(true)
    expect(w.a.record(key)?.finished).toBe(false)
    expect(w.a.record(key)?.sessionId).toBe('saved-session')
  } finally { w.a.stop() }
}, 25_000)

// A herdr that does not answer says nothing about one run: that is unknown, never absent, so nothing is closed or started
// on it and its session, ownership and messages wait for a retry.
test('a herdr that does not answer is unknown, never absent', async () => {
  const w = world({ agentGetDown: true })
  try {
    await w.a.refresh()
    w.a.resumeWaits = [0]
    w.a.resumeWait = async () => undefined
    const look = await w.a.waitSleepResumed(key)
    expect(look.state).toBe('unknown')
    expect(look.unmet).toContain('herdr did not answer')
    expect(w.closed).toEqual([])
    expect(w.started).toEqual([])
    // the one look a failed start makes says the same, so its caller keeps the session instead of calling it gone
    expect(await w.a.resumeNow(key)).toMatchObject({ state: 'unknown' })
  } finally { w.a.stop() }
})

// herdr takes a launch by queueing it, so a moment can pass with the agent named and its pane still showing the shell the
// CLI is about to replace. That is a starting run, not one that is gone: nothing of the wake's own lines may call it absent.
test('a launch herdr has taken but not settled yet is running, not absent', async () => {
  const w = world({ atShell: true })
  try {
    await w.a.refresh()
    w.agents.get(name)!.launch_pending = true
    w.a.resumeWaits = []
    const look = await w.a.waitSleepResumed(key)
    expect(look.state).toBe('running')
    expect(look.unmet).toContain('its CLI is still starting')
    expect(look.unmet).not.toContain('its pane no longer holds it')
    expect(w.closed).toEqual([])
    expect(w.started).toEqual([])
    expect(w.a.record(key)?.finished).toBe(false)
  } finally { w.a.stop() }
})

// The run this chat started lives in the pane it started it in. herdr answering for that name in another pane is not that
// run (a leftover registration, or someone else's agent), so it is not called ready or running, and nothing is closed.
test('an agent herdr names in another pane is not the run this chat started', async () => {
  const w = world()
  try {
    await w.a.refresh()
    const started = await w.a.restart(spec)
    w.agents.set(name, { ...w.agents.get(name)!, pane_id: sibling.pane_id })
    await w.a.refresh()
    w.a.resumeWaits = []
    w.a.bindRouteNow = async () => false
    const look = await w.a.waitSleepResumed(key)
    expect(look.state).toBe('absent')
    expect(look.unmet).toContain('the agent herdr names is not in the pane it was started in')
    expect(w.closed).toEqual([old.pane_id])
    expect(w.started).toHaveLength(1)
    expect(w.panes.has(started!.pane_id)).toBe(true)
  } finally { w.a.stop() }
})

/* ---------- the route a run's own commands reach Shepherdr through ---------- */

// A route is bound to one verified process: the Pi herdr reports in the pane that run was started in. A restart and a
// relaunch make a new run and bind it in that same launch; the one before it is revoked as it starts. Herdr's answer for
// a pane and the provisioning write are each bounded, so a pane herdr is slow or silent about ends an attempt instead of
// pinning a launch or a repair pass, and nothing is granted by one that did not finish.
/** a world that really provisions routes, with the write faked: what the route carries is asserted, perl is not run */
function routing(w: ReturnType<typeof world>) {
  // every test drives its own pass: no timer pass lands in the middle of it
  w.a.routesEvery = Infinity
  w.a.routesRetry = Infinity
  w.a.secretScope = () => chain
  w.a.routeProvision = async (argv, o) => {
    // the helper's own command line: bind this pid to the route on stdin, and never a test's own process
    expect(argv[2]).toBe('--bind')
    w.binds.push({ pid: Number(argv[3]), route: JSON.parse(o.stdin!) })
    return { code: 0, out: '', err: '' }
  }
}

test('a restart binds the route of the replacement run, and the run it replaced keeps no authority', async () => {
  const w = world({ routing: true })
  routing(w)
  try {
    await w.a.refresh()
    // the run up now, bound the way a wake's look binds it
    expect(await w.a.bindRouteNow(key)).toBe(true)
    const replaced = w.binds.at(-1)!
    expect(replaced.pid).toBe(w.pidOf(old.pane_id))
    const replacedProof = replaced.route.capability
    expect(w.a.secretAccess.authenticate(replacedProof)).toEqual({ chat: key, chain })
    const restarted = await w.a.restart(spec)
    // the replacement is bound in its own launch, to the Pi herdr reports in the pane it started in
    const bound = w.binds.at(-1)!
    expect(bound.pid).toBe(w.pidOf(restarted!.pane_id))
    expect(bound.route).toMatchObject({ chat: key })
    expect(w.a.routed(key)).toBe(true)
    // what the route carries is the scoped proof the coordinator's own exchange and secret commands authenticate through
    expect(w.a.secretAccess.authenticate(bound.route.capability)).toEqual({ chat: key, chain })
    // and the run it replaced holds nothing any more
    expect(w.a.secretAccess.authenticate(replacedProof)).toBeUndefined()
  } finally { w.a.stop() }
}, 20_000)

test('a relaunch binds the route of the run it starts, on that run own Pi', async () => {
  const w = world({ routing: true, atShell: true, extraPane: true, system: 'You are the coordinator of this space.' })
  routing(w)
  try {
    await w.a.refresh()
    expect(await w.a.wrong(key)).toBe('exited')
    await w.a.relaunch(key, true, () => w.a.ensure({ ...spec, system: 'You are the coordinator of this space.' }))
    expect(w.started).toHaveLength(1)
    const bound = w.binds.at(-1)!
    expect(bound.pid).toBe(w.pidOf(w.started[0]!.pane))
    expect(bound.route.chat).toBe(key)
    expect(w.a.routed(key)).toBe(true)
    expect(w.a.secretAccess.authenticate(bound.route.capability)).toEqual({ chat: key, chain })
  } finally { w.a.stop() }
}, 20_000)

test('a pane herdr is slow to answer for ends its attempt without holding up another agent or the next pass', async () => {
  const w = world({ routing: true, peer: true })
  routing(w)
  w.a.routeWithin = 50
  try {
    await w.a.refresh()
    // the coordinator's pane: herdr answers it only long after any attempt may wait
    w.hang.add(old.pane_id)
    await w.a.repairRoutes()
    // the pass came back while herdr still owed an answer for that pane, and the other agent was bound in it
    expect(w.open.has(old.pane_id)).toBe(true)
    expect(w.a.routed(key)).toBe(false)
    expect(w.a.routed(peerKey)).toBe(true)
    expect(w.binds.map((b) => b.pid)).toEqual([w.pidOf(sibling.pane_id)])
    // and the next pass, once the pane answers, binds that run: a slow answer costs one attempt, not the route
    w.hang.delete(old.pane_id)
    await w.a.repairRoutes()
    expect(w.a.routed(key)).toBe(true)
    expect(w.binds.at(-1)!.route.chat).toBe(key)
  } finally { w.a.stop() }
}, 20_000)

test('a pane herdr says is gone ends that attempt, and a later pass binds the run that is back', async () => {
  const w = world({ routing: true })
  routing(w)
  try {
    await w.a.refresh()
    w.gone.add(old.pane_id)
    // nothing throws and nothing is granted: herdr's answer about the pane says nothing about the run
    await w.a.repairRoutes()
    expect(w.binds).toEqual([])
    expect(w.a.routed(key)).toBe(false)
    // pane_not_found is transient: the next pass asks again and binds it
    w.gone.delete(old.pane_id)
    await w.a.repairRoutes()
    expect(w.a.routed(key)).toBe(true)
    expect(w.binds.at(-1)!.route.chat).toBe(key)
  } finally { w.a.stop() }
}, 20_000)

test('a stop ends the attempt in flight, and the proof it minted authenticates nothing', async () => {
  const w = world({ routing: true })
  routing(w)
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let writing!: () => void
  const reached = new Promise<void>((resolve) => (writing = resolve))
  let proof = ''
  w.a.routeProvision = async (argv, o) => {
    const route = JSON.parse(o.stdin!)
    w.binds.push({ pid: Number(argv[3]), route })
    proof = route.capability
    writing()
    await held
    return { code: 0, out: '', err: '' }
  }
  try {
    await w.a.refresh()
    const inFlight = w.a.bindRouteNow(key)
    await reached
    // the genuine stop: this run is over while the write is still out
    await w.a.finish(key)
    release()
    expect(await inFlight).toBe(false)
    expect(w.a.routed(key)).toBe(false)
    // what that attempt minted proves no chat and no scope, so a command of the run it was for gets nothing
    expect(proof).toMatch(/^[a-f0-9]{64}$/)
    expect(w.a.secretAccess.authenticate(proof)).toBeUndefined()
  } finally { release(); w.a.stop() }
}, 20_000)

test('a late write from the run before cannot take the new run route or proof away', async () => {
  const w = world({ routing: true })
  routing(w)
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let writing!: () => void
  const reached = new Promise<void>((resolve) => (writing = resolve))
  let staleFirst = true
  w.a.routeProvision = async (argv, o) => {
    const route = JSON.parse(o.stdin!)
    w.binds.push({ pid: Number(argv[3]), route })
    if (staleFirst) { staleFirst = false; writing(); await held }
    return { code: 0, out: '', err: '' }
  }
  try {
    await w.a.refresh()
    const inFlight = w.a.bindRouteNow(key)
    await reached
    // a new run of the same chat, made and bound while that write is still out
    const reloaded = await w.a.restart(spec)
    const current = w.binds.at(-1)!
    expect(current.pid).toBe(w.pidOf(reloaded!.pane_id))
    const newerProof = current.route.capability
    release()
    // the chat has a bound route: the one its new run got, which the attempt that came back did not touch
    expect(await inFlight).toBe(true)
    // the new run keeps its route: asking again finds it bound as it is, and writes nothing
    const writes = w.binds.length
    expect(await w.a.bindRouteNow(key)).toBe(true)
    expect(w.binds).toHaveLength(writes)
    expect(w.a.routed(key)).toBe(true)
    // and its proof still authenticates that chat and scope
    expect(w.a.secretAccess.authenticate(newerProof)).toEqual({ chat: key, chain })
  } finally { release(); w.a.stop() }
}, 20_000)

test('an agent herdr names in another pane is not this chat run, so its route is never bound', async () => {
  const w = world({ routing: true })
  routing(w)
  try {
    await w.a.refresh()
    // herdr has that name in a pane this chat never started it in
    w.agents.set(name, { ...w.agents.get(name)!, pane_id: sibling.pane_id })
    await w.a.refresh()
    await w.a.repairRoutes()
    expect(w.binds).toEqual([])
    expect(w.a.routed(key)).toBe(false)
    // nothing was closed, started or taken over either
    expect(w.closed).toEqual([])
    expect(w.started).toEqual([])
  } finally { w.a.stop() }
}, 20_000)

test('a bind begun while the chat is being stopped is refused, and a restart crosses its own stop', async () => {
  const w = world({ routing: true })
  routing(w)
  try {
    await w.a.refresh()
    // a relaunch whose start does nothing leaves the chat mid-stop: a pass begun there may not grant its run anything,
    // because that run is the one being stopped (the one a new launch makes is a different run, and is bound in its launch)
    await w.a.relaunch(key, false, async () => {
      await w.a.repairRoutes()
      expect(w.binds).toEqual([])
      expect(w.a.routed(key)).toBe(false)
    })
    // and once the stop is over, the same pass binds that run
    expect(w.a.routed(key)).toBe(false)
    await w.a.repairRoutes()
    expect(w.a.routed(key)).toBe(true)
  } finally { w.a.stop() }
}, 20_000)

test('a provisioning write that never ends is over at its budget, so it cannot pin a pass', async () => {
  const w = world({ routing: true })
  routing(w)
  w.a.routeWithin = 100
  try {
    await w.a.refresh()
    let attempted!: () => void
    const tried = new Promise<void>((resolve) => (attempted = resolve))
    // the write is taken and never answers: only the attempt's own budget ends it
    w.a.routeProvision = async (argv) => {
      w.binds.push({ pid: Number(argv[3]), route: {} })
      attempted()
      return new Promise(() => undefined)
    }
    const pass = w.a.repairRoutes()
    await tried
    await pass
    expect(w.a.routed(key)).toBe(false)
    // and the chat is left alone, not finished or closed by an attempt that granted nothing
    expect(w.a.record(key)?.finished).toBe(false)
    expect(w.closed).toEqual([])
    expect(w.started).toEqual([])
  } finally { w.a.stop() }
}, 20_000)

test('a record from before runs kept their pane learns it from herdr once, and is routed', async () => {
  const w = world({ routing: true, paneUnrecorded: true })
  routing(w)
  try {
    expect(w.a.record(key)?.startedPane).toBeUndefined()
    await w.a.refresh()
    // herdr's own answer for that name pins the pane it was found in, once
    expect(w.a.record(key)?.startedPane).toBe(old.pane_id)
    await w.a.repairRoutes()
    expect(w.a.routed(key)).toBe(true)
    expect(w.binds.at(-1)!.pid).toBe(w.pidOf(old.pane_id))
    // and from then on only that pane is its run: another pane herdr names is never bound to it
    w.binds.length = 0
    w.agents.set(name, { ...w.agents.get(name)!, pane_id: sibling.pane_id })
    await w.a.refresh()
    await w.a.repairRoutes()
    expect(w.binds).toEqual([])
  } finally { w.a.stop() }
}, 20_000)

test('a record from before runs kept their pane is not pinned to a pane herdr has in another folder', async () => {
  const w = world({ routing: true, paneUnrecorded: true })
  routing(w)
  try {
    // herdr has that name in a pane working somewhere else: a name alone says nothing about where this run was started
    w.agents.set(name, { ...w.agents.get(name)!, cwd: join(home, 'elsewhere') })
    await w.a.refresh()
    expect(w.a.record(key)?.startedPane).toBeUndefined()
    await w.a.repairRoutes()
    expect(w.binds).toEqual([])
    expect(w.a.routed(key)).toBe(false)
  } finally { w.a.stop() }
}, 20_000)

test('one failed attempt does not take the proof a concurrent attempt of the same run installs', async () => {
  const w = world({ routing: true })
  routing(w)
  let releaseA!: () => void, releaseB!: () => void, bWriting!: () => void
  const gateA = new Promise<void>((resolve) => (releaseA = resolve))
  const gateB = new Promise<void>((resolve) => (releaseB = resolve))
  const writingB = new Promise<void>((resolve) => (bWriting = resolve))
  let calls = 0
  let proof = ''
  w.a.routeProvision = async (argv, o) => {
    const route = JSON.parse(o.stdin!)
    w.binds.push({ pid: Number(argv[3]), route })
    // the first attempt of this run answers last, and fails; the second is in its write when that happens
    if (++calls === 1) {
      await gateA
      return { code: 1, out: '', err: 'refused' }
    }
    proof = route.capability
    bWriting()
    await gateB
    return { code: 0, out: '', err: '' }
  }
  try {
    await w.a.refresh()
    const failed = w.a.bindRouteNow(key)
    const pass = w.a.repairRoutes()
    await writingB
    releaseA()
    expect(await failed).toBe(false)
    releaseB()
    await pass
    // the proof the attempt that did finish installed still authenticates this chat and scope
    expect(proof).toMatch(/^[a-f0-9]{64}$/)
    expect(w.a.routed(key)).toBe(true)
    expect(w.a.secretAccess.authenticate(proof)).toEqual({ chat: key, chain })
  } finally {
    releaseA()
    releaseB()
    w.a.stop()
  }
}, 20_000)

test('a write that fails takes back the proof it minted, so the run is left with none rather than a dead file', async () => {
  const w = world({ routing: true })
  routing(w)
  let proof = ''
  w.a.routeProvision = async (argv, o) => {
    const route = JSON.parse(o.stdin!)
    w.binds.push({ pid: Number(argv[3]), route })
    proof = route.capability
    return { code: 1, out: '', err: 'refused' }
  }
  try {
    await w.a.refresh()
    await w.a.repairRoutes()
    expect(w.a.routed(key)).toBe(false)
    // the attempt's own proof proves nothing now, and the run's record is untouched for the next pass
    expect(proof).toMatch(/^[a-f0-9]{64}$/)
    expect(w.a.secretAccess.authenticate(proof)).toBeUndefined()
    expect(w.a.record(key)?.finished).toBe(false)
    expect(w.closed).toEqual([])
  } finally { w.a.stop() }
}, 20_000)

test('a write the helper says a newer one overtook installs nothing, and its own proof is taken back', async () => {
  const w = world({ routing: true })
  routing(w)
  let proof = ''
  // the helper kept another attempt's files as the newest: this attempt's route is not the one on disk
  w.a.routeProvision = async (argv, o) => {
    const route = JSON.parse(o.stdin!)
    w.binds.push({ pid: Number(argv[3]), route })
    proof = route.capability
    return { code: 0, out: 'superseded\n', err: '' }
  }
  try {
    await w.a.refresh()
    await w.a.repairRoutes()
    expect(w.a.routed(key)).toBe(false)
    expect(w.a.record(key)?.finished).toBe(false)
    // the proof this attempt minted does not authenticate, so nothing of it is believed later
    expect(w.a.secretAccess.authenticate(proof)).toBeUndefined()
  } finally { w.a.stop() }
}, 20_000)

test('a process that exited while its route was written is not bound, and nothing of that write is believed', async () => {
  const w = world({ routing: true })
  routing(w)
  let proof = ''
  w.a.routeProvision = async (argv, o) => {
    const route = JSON.parse(o.stdin!)
    w.binds.push({ pid: Number(argv[3]), route })
    proof = route.capability
    return { code: 0, out: 'bound\n', err: '' }
  }
  try {
    await w.a.refresh()
    // the verified pid is gone after the write, and another process has its place in that pane
    w.swaps.set(old.pane_id, 9999)
    await w.a.repairRoutes()
    expect(w.binds.at(-1)!.pid).toBe(w.pidOf(old.pane_id))
    expect(w.a.routed(key)).toBe(false)
    // the proof minted for that pid does not authenticate, and the run is left for the next pass
    expect(proof).toMatch(/^[a-f0-9]{64}$/)
    expect(w.a.secretAccess.authenticate(proof)).toBeUndefined()
    expect(w.a.record(key)?.finished).toBe(false)
    // the pane answers with that run's own pid again: the next pass binds it
    w.swaps.delete(old.pane_id)
    await w.a.repairRoutes()
    expect(w.a.routed(key)).toBe(true)
  } finally { w.a.stop() }
}, 20_000)
