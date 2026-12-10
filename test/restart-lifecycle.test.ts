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

function world(o: { refuseClose?: boolean; refuseTab?: boolean; refuseStart?: boolean; startLost?: boolean; extraPane?: boolean; wait?: () => Promise<void>; finished?: boolean; system?: string; atShell?: boolean; agentGetDown?: boolean } = {}) {
  const panes = new Set([old.pane_id, sibling.pane_id, ...(o.extraPane ? ['parent:human'] : [])])
  const agents = new Map([[name, { ...old }], ['someone-else', { ...sibling }]])
  const closed: string[] = []
  const started: { pane: string; args: string[] }[] = []
  const messages: { pane: string; text: string }[] = []
  const refused: string[] = []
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
        if (!panes.has(p.pane_id)) fail('pane_not_found', 'gone')
        const agent = [...agents.values()].find((a) => a.pane_id === p.pane_id)
        // No real PID: route provisioning must not bind a test to a host process. What herdr reports of a pane: a live pi
        // writes over its own command line as it starts, so it reads `pi` alone there whatever files it was started with;
        // a pane whose agent ended (`atShell`) or that holds none shows the shell at its prompt
        const info: ProcessInfo = (o.atShell && p.pane_id === old.pane_id) || !agent
          ? { shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [{ argv: ['/bin/sh'] }] }
          : { shell_pid: 100, foreground_process_group_id: 200, foreground_processes: [{ argv: ['pi'] }] }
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
  // (`o.finished`) reads true
  writeJson('agents.json', { [key]: { ...spec, ...(o.system ? { system: o.system } : {}), sessionId: 'saved-session', logs: [join(home, 'saved-session.jsonl')], started: 1, finished: !!o.finished } })
  writeJson('outbox.json', [])
  return { a: new Agents(), panes, agents, closed, started, messages, refused }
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
