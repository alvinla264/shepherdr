// Real LiveSource/Sleep/Engine/Agents send seams; only the terminal boundary is fake.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.SHEPHERDR_HOME = mkdtempSync(join(tmpdir(), 'shep-source-sleep-'))
process.env.HERDR_SOCKET_PATH = join(process.env.SHEPHERDR_HOME, 'no-herdr.sock')
delete process.env.SHEPHERDR_MAIN
const { LiveSource } = await import('../server/live/source.ts')
const { placeId } = await import('../server/live/places.ts')
const { herdr } = await import('../server/live/herdr.ts')
type Spec = import('../server/live/agents.ts').Spec

function setup() {
  const src = new LiveSource()
  // herdr always answers in this fixture (the stubs below do the talking). A source starts one real refresh of its own as it
  // is built, before those stubs exist; when that one fails on the absent socket it turns reachability off mid-test, and a
  // Sleep refusal ("herdr isn't answering") then depends on timing. Real reachability has its own tests elsewhere.
  Object.defineProperty(src.agents, 'reachable', { get: () => true, set: () => undefined, configurable: true })
  Object.defineProperty(src.agents, 'lastReach', { get: () => Date.now(), set: () => undefined, configurable: true })
  const path = mkdtempSync(join(tmpdir(), 'shep-sleep-repo-'))
  const id = placeId.space('group')
  src.places.spaces.splice(0, src.places.spaces.length, { name: 'group', path, key: 'GR', github: null, base: 'main', added: 1 })
  src.engine.tasks.splice(0)
  src.places.setAsleep(id, false)
  src.places.setUnsure(id, false)
  src.places.setRouteHold(id, undefined)
  src.places.setSleepingTasks(id, [])
  const t = { id: 'GR-1', n: 1, project: id, title: 'Keep edits', desc: 'Do the work', by: 'test', created: 1, updated: 1, worktree: path, branch: 'work/1-keep-edits', base: 'main' }
  src.engine.tasks.push(t)
  const key = `${t.id}/Agent`
  src.places.setRouteHold(key, undefined)
  writeFileSync(join(path, 'edit.txt'), 'uncommitted work')
  const typed: { key: string; text: string }[] = [], started: string[] = [], closed: string[] = []
  let failed = ''
  // every start is a run of its own, as a real launch is: its launch id changes, which is what a route gate is scoped to
  let launches = 0
  const seed = (key: string) => {
    const name = `fake-${key}`
    src.agents.records[key] ??= { key, name, kind: 'pi', cwd: path, workspace: 'group', logs: [], sessionId: `session-${key}`, started: 1 }
    src.agents.records[key].launchId = `launch-${key}-${++launches}`
    src.agents.live.set(name, { name, agent: 'pi', agent_status: 'idle', pane_id: `pane-${key}`, workspace_id: 'group', tab_id: 'agent', cwd: path })
  }
  seed(id); seed(key); seed('OTHER-1/Agent')
  src.agents.reachable = true
  // Successful fake launches include their process-route binding; no real helper process is contacted.
  src.agents.routed = key => !!src.agents.info(key)
  src.agents.lastReach = Date.now()
  src.agents.refresh = async () => { src.agents.lastReach = Date.now() }
  // A wake's readiness looks run on fake time: the fixture says how many looks a session needs, and no test waits.
  src.agents.resumeWait = async () => undefined
  src.agents.resumeWaits = [0, 0]
  src.agents.ensure = async (s: Spec) => {
    if (s.key === failed) throw Error('start refused')
    if (!src.agents.info(s.key)) { started.push(s.key); seed(s.key) }
    return src.agents.info(s.key) ?? null
  }
  src.agents.panes = {
    info: async () => ({ shell_pid: 100, foreground_process_group_id: 200, foreground_processes: [{ pid: 200, name: 'pi', argv: ['pi'] }] }),
    prompt: async (target, text) => { typed.push({ key: target, text }) },
    text: async () => undefined, keys: async () => undefined, run: async () => undefined,
  }
  const close = herdr.closePane, visible = herdr.visible, agent = herdr.agent
  herdr.visible = async () => ''
  // herdr's own answer for one agent, as a wake's readiness look asks for it: a snapshot of the live agent it lists. A
  // name it has no agent for is an answer too (its code says so), never the same as herdr not answering at all.
  herdr.agent = async target => {
    const listed = [...src.agents.live.values()].find(a => a.name === target)
    if (!listed) throw Object.assign(Error('no agent of that name'), { code: 'agent_not_found' })
    return { ...listed }
  }
  herdr.closePane = async pane => {
    closed.push(pane)
    for (const [name, agent] of src.agents.live) if (agent.pane_id === pane) src.agents.live.delete(name)
  }
  return { src, t, id, key, path, typed, started, closed, seed, fail: (key: string) => { failed = key }, cleanup: () => { src.stop(); herdr.closePane = close; herdr.visible = visible; herdr.agent = agent } }
}

describe('a human sending to a task suspended by its space', () => {
  test('wakes the exact group on existing sessions and delivers duplicate requests once to the intended task', async () => {
    const w = setup()
    try {
      const before = JSON.stringify(w.t)
      expect(await w.src.act({ type: 'sleep', place: w.id })).toEqual({ ok: true })
      expect(w.src.engine.view(w.t).sub).toBe('Sleeping with its space')
      expect(w.src.engine.view(w.t).report).toBeUndefined()
      expect(JSON.stringify(w.t)).toBe(before)
      expect(readFileSync(join(w.path, 'edit.txt'), 'utf8')).toBe('uncommitted work')
      expect(w.src.agents.record(w.key)?.sessionId).toBe(`session-${w.key}`)
      const send = { type: 'send' as const, chat: w.key, text: 'Continue with this edit', cid: 'one-task-send' }
      await Promise.all([w.src.act(send), w.src.act(send)])
      expect(w.started).toEqual([w.id, w.key])
      expect(w.typed).toEqual([{ key: `fake-${w.key}`, text: 'Continue with this edit' }])
      expect(w.closed).not.toContain('pane-OTHER-1/Agent')
      expect(w.src.places.sleepingTasks(w.id)).toEqual([])
      expect(w.src.agents.record(w.key)?.sessionId).toBe(`session-${w.key}`)
    } finally { w.cleanup() }
  })

  test('Wake rechecks only this space without replaying any previously sent go', async () => {
    const w = setup()
    try {
      Object.assign(w.t, { going: 'An already delivered go in this space' })
      const other = { ...w.t, id: 'OTHER-1', n: 2, project: placeId.space('other'), going: 'An already delivered go in another space' }
      w.src.engine.tasks.push(other)
      const before = JSON.stringify(other)
      await w.src.act({ type: 'sleep', place: w.id })
      expect(await w.src.act({ type: 'wake', place: w.id })).toEqual({ ok: true })
      expect(w.typed).toEqual([])
      expect(w.started).toEqual([w.id, w.key])
      expect(w.closed).not.toContain('pane-OTHER-1/Agent')
      expect(JSON.stringify(other)).toBe(before)
    } finally { w.cleanup() }
  })

  test('failed wake sends nothing, keeps its outstanding owner and a retry delivers once', async () => {
    const w = setup()
    try {
      await w.src.act({ type: 'sleep', place: w.id })
      w.fail(w.key)
      const send = { type: 'send' as const, chat: w.key, text: 'Please continue', cid: 'recover-task-send' }
      await expect(w.src.act(send)).rejects.toThrow('GR-1/Agent')
      expect(w.typed).toEqual([])
      expect(w.src.agents.waiting(w.key)).toEqual([])
      expect(w.src.places.sleepingTasks(w.id)).toEqual([w.key])
      w.fail('')
      await w.src.act(send)
      await w.src.act(send)
      expect(w.typed).toEqual([{ key: `fake-${w.key}`, text: 'Please continue' }])
      expect(w.started.filter(k => k === w.id)).toHaveLength(1)
    } finally { w.cleanup() }
  })

  test('an uncertain close with stale agent information keeps ownership until the real process can resume', async () => {
    const w = setup()
    const close = herdr.closePane, info = w.src.agents.panes.info
    let gone = false
    try {
      herdr.closePane = async pane => {
        if (pane === `pane-${w.key}`) { gone = true; throw Error('close response lost') }
        await close(pane)
      }
      w.src.agents.panes.info = async pane => {
        if (gone && pane === `pane-${w.key}`) throw Error('pane gone')
        return info(pane)
      }
      const refused = await w.src.act({ type: 'sleep', place: w.id }) as { ok: boolean; error: string }
      expect(refused.ok).toBe(false)
      expect(refused.error).toContain('Resume failed')
      expect(w.src.places.sleepingTasks(w.id)).toEqual([w.key])
      // The stale agent list is not evidence that its process survived the close.
      await w.src.sleep.tick()
      expect(w.src.places.sleepingTasks(w.id)).toEqual([w.key])
      w.src.agents.live.delete(`fake-${w.key}`)
      gone = false
      await w.src.act({ type: 'wake', place: w.id })
      expect(w.src.places.sleepingTasks(w.id)).toEqual([])
      expect(w.started.filter(key => key === w.key)).toHaveLength(1)
    } finally { herdr.closePane = close; w.cleanup() }
  })

  test('a start acknowledgement without a live task agent retains resume ownership and the unsent message', async () => {
    const w = setup()
    try {
      await w.src.act({ type: 'sleep', place: w.id })
      const ensure = w.src.agents.ensure
      w.src.agents.ensure = async spec => spec.key === w.key ? null : ensure(spec)
      const send = { type: 'send' as const, chat: w.key, text: 'Wait until ready', cid: 'unready-task-send' }
      await expect(w.src.act(send)).rejects.toThrow('did not become ready')
      expect(w.src.places.sleepingTasks(w.id)).toEqual([w.key])
      expect(w.typed).toEqual([])
      w.src.agents.ensure = ensure
      await w.src.act(send)
      expect(w.typed).toEqual([{ key: `fake-${w.key}`, text: 'Wait until ready' }])
    } finally { w.cleanup() }
  })

  test('a present but unready task remains owned across ticks and resumes exactly once when ready', async () => {
    const w = setup()
    try {
      await w.src.act({ type: 'sleep', place: w.id })
      const ensure = w.src.agents.ensure
      w.src.agents.ensure = async spec => {
        const agent = await ensure(spec)
        if (spec.key === w.key && agent) agent.interactive_ready = false
        return agent
      }
      const send = { type: 'send' as const, chat: w.key, text: 'Try after readiness', cid: 'present-unready-task' }
      await expect(w.src.act(send)).rejects.toThrow('did not become ready')
      await w.src.sleep.tick()
      expect(w.src.places.sleepingTasks(w.id)).toEqual([w.key])
      expect(w.typed).toEqual([])
      // A process alone also cannot prove its command route was bound successfully.
      w.src.agents.info(w.key)!.interactive_ready = true
      w.src.agents.routed = key => key !== w.key
      await w.src.sleep.tick()
      expect(w.src.places.sleepingTasks(w.id)).toEqual([w.key])
      w.src.agents.routed = key => !!w.src.agents.info(key)
      w.src.agents.ensure = ensure
      await w.src.act(send)
      await w.src.act(send)
      expect(w.src.places.sleepingTasks(w.id)).toEqual([])
      expect(w.started.filter(key => key === w.key)).toHaveLength(1)
      expect(w.typed).toEqual([{ key: `fake-${w.key}`, text: 'Try after readiness' }])
    } finally { w.cleanup() }
  })

  test('retrying a send to an already resumed task retries the other failed group member first', async () => {
    const w = setup()
    try {
      const other = { ...w.t, id: 'GR-2', n: 2 }
      const otherKey = `${other.id}/Agent`
      w.src.engine.tasks.push(other)
      w.seed(otherKey)
      await w.src.act({ type: 'sleep', place: w.id })
      w.fail(otherKey)
      const send = { type: 'send' as const, chat: w.key, text: 'Resume our work', cid: 'partial-group-send' }
      await expect(w.src.act(send)).rejects.toThrow(otherKey)
      expect(w.src.places.sleepingTasks(w.id)).toEqual([otherKey])
      expect(w.typed).toEqual([])
      w.fail('')
      await w.src.act(send)
      await w.src.act(send)
      expect(w.src.places.sleepingTasks(w.id)).toEqual([])
      expect(w.started).toEqual([w.id, w.key, otherKey])
      expect(w.typed).toEqual([{ key: `fake-${w.key}`, text: 'Resume our work' }])
    } finally { w.cleanup() }
  })

  test('a slow coordinator and a slow task are waited out on the sessions they kept, and duplicate sends go in once', async () => {
    const w = setup()
    const resumed = w.src.agents.resumeState.bind(w.src.agents)
    const looks = new Map<string, number>()
    const get = herdr.agent
    try {
      // four waits, five looks at most: enough for the three answers this fixture's herdr needs
      w.src.agents.resumeWaits = [0, 0, 0, 0]
      const ensure = w.src.agents.ensure
      const starting = new Set<string>()
      // both come back listed by herdr before they take input: Pi is still loading its session
      w.src.agents.ensure = async spec => {
        const agent = await ensure(spec)
        if (agent && (spec.key === w.id || spec.key === w.key)) {
          agent.interactive_ready = false
          starting.add(spec.key)
        }
        return agent
      }
      w.src.agents.resumeState = async (key, agent) => {
        const n = (looks.get(key) ?? 0) + 1
        looks.set(key, n)
        return resumed(key, agent)
      }
      // herdr's own answer, asked for by each look, each one a snapshot: still loading twice, ready on its third
      const answers = new Map<string, number>()
      herdr.agent = async target => {
        const agent = [...w.src.agents.live.values()].find(a => a.name === target)
        if (!agent) throw Object.assign(Error('no agent of that name'), { code: 'agent_not_found' })
        const n = (answers.get(target) ?? 0) + 1
        answers.set(target, n)
        if (n >= 3) agent.interactive_ready = true
        return { ...agent }
      }      // the task's own first wait is held open: nothing of the human's may go in while that agent still starts
      let release: () => void = () => undefined
      let held = false
      const taskWaiting = new Promise<void>(entered => {
        w.src.agents.resumeWait = () => {
          if (held || !starting.has(w.key)) return Promise.resolve()
          held = true
          entered()
          return new Promise<void>(done => { release = done })
        }
      })
      await w.src.act({ type: 'sleep', place: w.id })
      const send = { type: 'send' as const, chat: w.key, text: 'Carry on after the slow load', cid: 'slow-wake-send' }
      const sending = Promise.all([w.src.act(send), w.src.act(send)])
      await taskWaiting
      expect(w.typed).toEqual([])
      release()
      await sending
      // two answers of still loading, then the look that sees herdr's ready: past the old single check
      expect(looks.get(w.id)).toBe(3)
      expect(looks.get(w.key)).toBe(3)
      // one start each, on the sessions they kept: a slow look never becomes a second process
      expect(w.started).toEqual([w.id, w.key])
      expect(w.typed).toEqual([{ key: `fake-${w.key}`, text: 'Carry on after the slow load' }])
      expect(w.src.places.sleepingTasks(w.id)).toEqual([])
      expect(w.src.agents.record(w.key)?.sessionId).toBe(`session-${w.key}`)
    } finally { herdr.agent = get; w.cleanup() }
  })

  test('a coordinator herdr lists but that never takes input is awake after its bounded looks, with one line saying what is missing', async () => {
    const w = setup()
    const post = w.src.chats.post.bind(w.src.chats)
    const resumed = w.src.agents.resumeState.bind(w.src.agents)
    const said: string[] = []
    const looks = new Map<string, number>()
    let waits = 0
    try {
      w.src.chats.post = (key, p) => {
        const text = p.card?.text ?? p.text
        if (key === w.id && text) said.push(text)
        post(key, p)
      }
      await w.src.act({ type: 'sleep', place: w.id })
      w.src.agents.resumeState = async (key, agent) => {
        looks.set(key, (looks.get(key) ?? 0) + 1)
        return resumed(key, agent)
      }
      w.src.agents.resumeWait = async () => { waits++ }
      const ensure = w.src.agents.ensure
      w.src.agents.ensure = async spec => {
        const agent = await ensure(spec)
        if (spec.key === w.id && agent) agent.interactive_ready = false
        return agent
      }
      const send = { type: 'send' as const, chat: w.key, text: 'Go in once it takes input', cid: 'unready-coordinator-send' }
      // herdr verifies the run it started, so this is not a failed wake: the space is awake and the task's words go in once
      await w.src.act(send)
      expect(looks.get(w.id)).toBe(3)
      expect(waits).toBe(2)
      expect(said.filter(t => t.includes('not fully ready'))).toHaveLength(1)
      expect(said.find(t => t.includes('not fully ready'))).toContain('it is not taking input yet')
      expect(said.some(t => t.includes("Couldn't start its coordinator"))).toBe(false)
      expect(w.typed).toEqual([{ key: `fake-${w.key}`, text: 'Go in once it takes input' }])
      expect(w.started).toEqual([w.id, w.key])
      expect(w.src.places.asleep(w.id)).toBe(false)
      expect(w.src.places.sleepingTasks(w.id)).toEqual([])
      expect(w.src.agents.record(w.key)?.sessionId).toBe(`session-${w.key}`)
    } finally { w.cleanup() }
  })

  test('a start whose CLI is gone is one failure line, still asleep, and the same sessions resume on a retry', async () => {
    const w = setup()
    const post = w.src.chats.post.bind(w.src.chats)
    const info = w.src.agents.panes.info
    const said: string[] = []
    let gone = true
    try {
      w.src.chats.post = (key, p) => {
        const text = p.card?.text ?? p.text
        if (key === w.id && text) said.push(text)
        post(key, p)
      }
      await w.src.act({ type: 'sleep', place: w.id })
      const ensure = w.src.agents.ensure
      w.src.agents.ensure = async spec => {
        const agent = await ensure(spec)
        // its CLI exited at once: herdr answers for no agent of that name, and the pane is back at its shell
        if (gone && spec.key === w.id) w.src.agents.live.delete(`fake-${w.id}`)
        return agent
      }
      w.src.agents.panes.info = async pane =>
        gone && pane === `pane-${w.id}`
          ? { shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [{ argv: ['/bin/sh'] }] }
          : info(pane)
      const send = { type: 'send' as const, chat: w.key, text: 'Hold until it is really up', cid: 'gone-cli-send' }
      await expect(w.src.act(send)).rejects.toThrow("Couldn't start its coordinator")
      // one bounded line with what herdr found, and nothing sent: its session, ownership and message stay for a retry
      expect(said.filter(t => t.includes("Couldn't start its coordinator"))).toHaveLength(1)
      expect(said.find(t => t.includes("Couldn't start its coordinator"))).toContain('herdr does not list it')
      expect(w.typed).toEqual([])
      expect(w.started).toEqual([w.id])
      expect(w.src.places.asleep(w.id)).toBe(true)
      expect(w.src.places.sleepingTasks(w.id)).toEqual([w.key])
      expect(w.src.agents.record(w.key)?.sessionId).toBe(`session-${w.key}`)
      // the pane that failed to be verified is not the watchdog's to close, and the retry on the same sessions goes in once
      const slept = w.closed.length
      await w.src.sleep.tick()
      expect(w.closed).toHaveLength(slept)
      gone = false
      w.src.agents.ensure = ensure
      w.src.agents.panes.info = info
      await w.src.act(send)
      await w.src.act(send)
      expect(w.typed).toEqual([{ key: `fake-${w.key}`, text: 'Hold until it is really up' }])
      expect(w.src.places.sleepingTasks(w.id)).toEqual([])
      expect(w.src.agents.record(w.key)?.sessionId).toBe(`session-${w.key}`)
    } finally { w.src.agents.panes.info = info; w.cleanup() }
  })

  test('a session whose run already ended fails at once, without waiting for another look', async () => {
    const w = setup()
    let waits = 0
    try {
      await w.src.act({ type: 'sleep', place: w.id })
      // a run that ended (a refused launch, a stop that raced the wake) is definitive: no later look makes it ready
      w.src.agents.record(w.id)!.finished = true
      w.src.agents.resumeWait = async () => { waits++ }
      const ended = await w.src.agents.waitSleepResumed(w.id)
      expect(ended.state).toBe('absent')
      expect(ended.unmet).toEqual(['its run ended'])
      expect(waits).toBe(0)
    } finally { w.cleanup() }
  })

  test('a readiness look that cannot answer is looked at again, and bounded, instead of being believed', async () => {
    const w = setup()
    let looks = 0
    try {
      await w.src.act({ type: 'sleep', place: w.id })
      w.seed(w.id)
      const resumed = w.src.agents.resumeState.bind(w.src.agents)
      // the first two looks cannot tell (a pane read that failed): only the third answers
      w.src.agents.resumeState = async (key, agent) => {
        looks++
        if (looks <= 2) throw Error('pane read failed')
        return resumed(key, agent)
      }
      expect((await w.src.agents.waitSleepResumed(w.id)).state).toBe('ready')
      expect(looks).toBe(3)
      // one that never answers spends its bounded looks, and says herdr never answered rather than that the agent is gone
      looks = 0
      w.src.agents.resumeState = async () => {
        looks++
        throw Error('herdr is not answering')
      }
      const silent = await w.src.agents.waitSleepResumed(w.id)
      expect(silent.state).toBe('unknown')
      expect(looks).toBe(3)
    } finally { w.cleanup() }
  })

  test('the readiness budget counts what a look costs and what it waits, and starts no wait once spent', async () => {
    const w = setup()
    let now = 0, looks = 0, waits = 0
    try {
      await w.src.act({ type: 'sleep', place: w.id })
      w.seed(w.id)
      w.src.agents.resumeClock = () => now
      w.src.agents.resumeWaits = [1, 1, 1, 1]
      w.src.agents.resumeWithin = 15_000
      w.src.agents.resumeWait = async () => { waits++; now += 10_000 }
      // a look that itself costs more than the budget: nothing waits after it
      w.src.agents.resumeState = async () => { looks++; now += 20_000; return { state: 'absent' as const, unmet: [] } }
      expect((await w.src.agents.waitSleepResumed(w.id)).state).toBe('absent')
      expect([looks, waits]).toEqual([1, 0])
      // cheap looks, and the waits that spend the budget: the third wait is never started
      now = 0; looks = 0; waits = 0
      w.src.agents.resumeState = async () => { looks++; return { state: 'absent' as const, unmet: [] } }
      expect((await w.src.agents.waitSleepResumed(w.id)).state).toBe('absent')
      expect([looks, waits]).toEqual([3, 2])
    } finally { w.cleanup() }
  })

  test('a route that binds late is repaired by the wake\'s own look, on the same run and without a second start', async () => {
    const w = setup()
    let bound = false, waits = 0
    const binds: string[] = []
    try {
      await w.src.act({ type: 'sleep', place: w.id })
      // herdr lists the CLI it started, but its route is not bound yet: the timer would repair it only after its 30 s
      // throttle, and a look that waited for that would call a live session a failed wake
      w.src.agents.routed = key => bound && !!w.src.agents.info(key)
      w.src.agents.bindRouteNow = async key => {
        binds.push(key)
        bound = true
        return true
      }
      w.src.agents.resumeWait = async () => { waits++ }
      const send = { type: 'send' as const, chat: w.key, text: 'Go on after the late route', cid: 'late-route-send' }
      await w.src.act(send)
      // the look that found it unroutable bound that one route, and the next look was ready: no wait was spent
      expect(binds).toEqual([w.id])
      expect(waits).toBe(0)
      expect(w.started).toEqual([w.id, w.key])
      expect(w.typed).toEqual([{ key: `fake-${w.key}`, text: 'Go on after the late route' }])
      expect(w.src.places.sleepingTasks(w.id)).toEqual([])
      expect(w.src.places.asleep(w.id)).toBe(false)
    } finally { w.cleanup() }
  })

  test('a run herdr verifies but which stays unrouted is awake across a watchdog tick, and resumes once when the route binds', async () => {
    const w = setup()
    const post = w.src.chats.post.bind(w.src.chats)
    const said: string[] = []
    let bound = false
    const binds: string[] = []
    try {
      w.src.chats.post = (key, p) => {
        const text = p.card?.text ?? p.text
        if (key === w.id && text) said.push(text)
        post(key, p)
      }
      await w.src.act({ type: 'sleep', place: w.id })
      const slept = w.closed.length
      // the CLI is up and takes input (herdr lists it, its pane holds pi) but its route keeps failing to bind
      w.src.agents.routed = key => bound && !!w.src.agents.info(key)
      w.src.agents.bindRouteNow = async key => { binds.push(key); return false }
      w.src.agents.resumeWait = async () => undefined
      const wake = await w.src.act({ type: 'wake', place: w.id }) as { ok: boolean; error?: string }
      // the coordinator herdr verified is awake; the group's task keeps its ownership, since nothing of the human's goes
      // into an agent whose route and input readiness are not both confirmed
      expect(wake.ok).toBe(false)
      expect(wake.error).toContain(w.key)
      expect(w.src.places.asleep(w.id)).toBe(false)
      expect(w.src.places.sleepingTasks(w.id)).toEqual([w.key])
      // one bounded diagnostic line naming what was missing, and the wake's own look repairing that one route each time
      expect(said.filter(t => t.includes('not fully ready'))).toHaveLength(1)
      expect(said.find(t => t.includes('not fully ready'))).toContain('its command route is not bound')
      expect(binds).toContain(w.id)
      // the run the wake started is not stopped by the watchdog for the route its look could not bind
      await w.src.sleep.tick()
      expect(w.closed).toHaveLength(slept)
      expect(w.src.agents.info(w.id)).toBeDefined()
      // and once the route binds, the same sessions are ready: the task resumes and the message goes in once
      bound = true
      const send = { type: 'send' as const, chat: w.key, text: 'Send after the route binds', cid: 'route-later-send' }
      await w.src.act(send)
      await w.src.act(send)
      expect(w.typed).toEqual([{ key: `fake-${w.key}`, text: 'Send after the route binds' }])
      expect(w.started).toEqual([w.id, w.key])
      expect(w.src.places.sleepingTasks(w.id)).toEqual([])
      expect(w.closed).toHaveLength(slept)
    } finally { w.cleanup() }
  })

  test('a launch that fails after its CLI is up gets the same bounded check, not a failed start', async () => {
    const w = setup()
    const post = w.src.chats.post.bind(w.src.chats)
    const resumed = w.src.agents.resumeState.bind(w.src.agents)
    const said: string[] = []
    let looks = 0
    try {
      w.src.chats.post = (key, p) => {
        const text = p.card?.text ?? p.text
        if (key === w.id && text) said.push(text)
        post(key, p)
      }
      await w.src.act({ type: 'sleep', place: w.id })
      const ensure = w.src.agents.ensure
      // herdr took the launch and its answer was lost, while the CLI it started is up and still loading its session
      w.src.agents.ensure = async spec => {
        const agent = await ensure(spec)
        if (spec.key === w.id) {
          if (agent) agent.interactive_ready = false
          throw Error('the connection to herdr broke during agent.start')
        }
        return agent
      }
      w.src.agents.resumeState = async (key, agent) => {
        if (key === w.id) looks++
        return resumed(key, agent)
      }
      expect(await w.src.act({ type: 'wake', place: w.id })).toEqual({ ok: true })
      // the same bounded check as any other start looked at it again, and one start only
      expect(looks).toBeGreaterThanOrEqual(3)
      expect(w.started).toEqual([w.id, w.key])
      expect(w.src.places.asleep(w.id)).toBe(false)
      expect(said.filter(t => t.includes('not fully ready'))).toHaveLength(1)
      expect(said.some(t => t.includes("Couldn't start its coordinator"))).toBe(false)
    } finally { w.cleanup() }
  })

  test('a word already waiting for its chat is not typed while a wake is still looking at the run it started', async () => {
    const w = setup()
    let bound = false, during: { key: string; text: string }[] | undefined
    try {
      await w.src.act({ type: 'sleep', place: w.id })
      w.src.agents.routed = key => (key === w.id ? bound && !!w.src.agents.info(key) : !!w.src.agents.info(key))
      w.src.agents.bindRouteNow = async () => false
      // a word waiting for its coordinator, queued without waking anything
      await w.src.agents.send(w.id, 'Wait for the wake to finish', { cid: 'during-wake-send' })
      expect(w.typed).toEqual([])
      // the wake's first wait runs the delivery sweep: that is exactly where a word could slip into an unrouted run
      let swept = false
      w.src.agents.resumeWait = async () => {
        if (swept) return
        swept = true
        await w.src.agents.checkStranded()
        await w.src.agents.deliver(w.id)
        during = [...w.typed]
      }
      expect(await w.src.act({ type: 'wake', place: w.id })).toEqual({ ok: true })
      expect(during).toEqual([])
      expect(w.typed).toEqual([])
      // and once the route is bound, that one word goes in exactly once
      bound = true
      await w.src.agents.deliver(w.id)
      expect(w.typed).toEqual([{ key: `fake-${w.id}`, text: 'Wait for the wake to finish' }])
    } finally { w.cleanup() }
  })

  test('a word for the coordinator waits for the route its wake could not bind, and goes in exactly once when it does', async () => {
    const w = setup()
    let bound = false
    try {
      await w.src.act({ type: 'sleep', place: w.id })
      // its coordinator is up and takes input, but only its route is missing: the wake is awake, and words wait for it
      w.src.agents.routed = key => (key === w.id ? bound && !!w.src.agents.info(key) : !!w.src.agents.info(key))
      w.src.agents.bindRouteNow = async () => false
      w.src.agents.resumeWait = async () => undefined
      expect(await w.src.act({ type: 'wake', place: w.id })).toEqual({ ok: true })
      const send = { type: 'send' as const, chat: w.id, text: 'Say this once its route is back', cid: 'route-gate-send' }
      const sent = await w.src.act(send) as { waiting?: boolean; waitsFor?: string }
      expect(sent).toMatchObject({ waiting: true, waitsFor: 'route' })
      expect(w.typed).toEqual([])
      // the gate is kept with the space too, so a restart cannot open it before the route is bound
      expect(JSON.parse(readFileSync(join(process.env.SHEPHERDR_HOME!, 'sleep-route-holds.json'), 'utf8'))).toHaveProperty(w.id)
      // the same run, its route bound now: the words go in once, and a repeat of the same send types nothing again
      bound = true
      await w.src.agents.deliver(w.id)
      await w.src.act(send)
      expect(w.typed).toEqual([{ key: `fake-${w.id}`, text: 'Say this once its route is back' }])
      expect(JSON.parse(readFileSync(join(process.env.SHEPHERDR_HOME!, 'sleep-route-holds.json'), 'utf8'))).not.toHaveProperty(w.id)
    } finally { w.cleanup() }
  })

  test('a word herdr never routes is given back for Retry, never typed into an agent whose calls go nowhere', async () => {
    const w = setup()
    const given: string[] = []
    try {
      w.src.agents.on('failed', key => given.push(key))
      await w.src.act({ type: 'sleep', place: w.id })
      w.src.agents.routed = key => (key === w.id ? false : !!w.src.agents.info(key))
      w.src.agents.bindRouteNow = async () => false
      w.src.agents.resumeWait = async () => undefined
      await w.src.act({ type: 'wake', place: w.id })
      const send = { type: 'send' as const, chat: w.id, text: 'Never into an unrouted agent', cid: 'route-stuck-send' }
      expect(await w.src.act(send)).toMatchObject({ waiting: true, waitsFor: 'route' })
      // past the time anything may wait for a hold to lift, a screen's words are given back (Not sent, Retry) rather than
      // typed into an agent whose calls go nowhere
      w.src.agents.holdFor = 0
      await w.src.agents.checkStranded()
      expect(w.typed).toEqual([])
      expect(w.src.agents.waiting(w.id)).toEqual([])
      expect(given).toEqual([w.id])
      // the human's Retry, once the route is bound: it goes in exactly once, to the agent it was meant for
      w.src.agents.routed = key => !!w.src.agents.info(key)
      await w.src.act(send)
      expect(w.typed).toEqual([{ key: `fake-${w.id}`, text: 'Never into an unrouted agent' }])
      expect(w.src.agents.waiting(w.id)).toEqual([])
    } finally { w.cleanup() }
  })

  test('a word for a task herdr verifies but cannot route waits for its route, and goes in once when it does', async () => {
    const w = setup()
    let bound = false
    try {
      await w.src.act({ type: 'sleep', place: w.id })
      w.src.agents.routed = key => (key === w.key ? bound && !!w.src.agents.info(key) : !!w.src.agents.info(key))
      w.src.agents.bindRouteNow = async () => false
      w.src.agents.resumeWait = async () => undefined
      // the group's task comes up but its route never binds: the wake reports it and keeps its ownership
      await expect(w.src.act({ type: 'wake', place: w.id })).resolves.toMatchObject({ ok: false })
      expect(w.src.places.sleepingTasks(w.id)).toEqual([w.key])
      // words already waiting for that task are not typed into an agent whose calls go nowhere
      expect(await w.src.agents.send(w.key, 'Wait for the route', { cid: 'task-route-send' })).toMatchObject({ waiting: true, waitsFor: 'route' })
      expect(w.typed).toEqual([])
      // its route binds: in once, to that agent
      bound = true
      await w.src.agents.deliver(w.key)
      expect(w.typed).toEqual([{ key: `fake-${w.key}`, text: 'Wait for the route' }])
    } finally { w.cleanup() }
  })

  test('a pane read that cannot answer never turns the CLI herdr lists into a failed start that gets closed', async () => {
    const w = setup()
    const info = w.src.agents.panes.info
    const post = w.src.chats.post.bind(w.src.chats)
    const said: string[] = []
    let bound = false
    try {
      w.src.chats.post = (key, p) => {
        const text = p.card?.text ?? p.text
        if (key === w.id && text) said.push(text)
        post(key, p)
      }
      await w.src.act({ type: 'sleep', place: w.id })
      const slept = w.closed.length
      // herdr answers for the run it started, but reading that pane times out: an uncertain observation, not a gone CLI
      w.src.agents.panes.info = async pane => {
        if (pane === `pane-${w.id}`) throw Error('pane.process_info timed out')
        return info(pane)
      }
      w.src.agents.routed = key => bound && !!w.src.agents.info(key)
      w.src.agents.bindRouteNow = async () => false
      w.src.agents.resumeWait = async () => undefined
      const wake = await w.src.act({ type: 'wake', place: w.id }) as { ok: boolean; error?: string }
      expect(wake.ok).toBe(false)
      expect(w.src.places.asleep(w.id)).toBe(false)
      expect(said.find(t => t.includes('not fully ready'))).toContain('its pane could not be read')
      // nothing is closed, then or on the watchdog's next look: the pane may hold the very CLI this wake started
      expect(w.closed).toHaveLength(slept)
      await w.src.sleep.tick()
      expect(w.closed).toHaveLength(slept)
      expect(w.src.agents.info(w.id)).toBeDefined()
      // the pane is readable and its route bound: the same sessions are ready and the task resumes once
      w.src.agents.panes.info = info
      bound = true
      const send = { type: 'send' as const, chat: w.key, text: 'Send once the pane answers', cid: 'uncertain-pane-send' }
      await w.src.act(send)
      expect(w.typed).toEqual([{ key: `fake-${w.key}`, text: 'Send once the pane answers' }])
      expect(w.started).toEqual([w.id, w.key])
      expect(w.src.places.sleepingTasks(w.id)).toEqual([])
    } finally { w.src.agents.panes.info = info; w.cleanup() }
  })

  test('a wake herdr never verified is kept with the space, so a restart does not hand its CLI to the watchdog', async () => {
    const w = setup()
    const get = herdr.agent
    try {
      await w.src.act({ type: 'sleep', place: w.id })
      const slept = w.closed.length
      // its start is taken, but every look at it gets no answer from herdr: nothing was verified, so nothing may be closed.
      // A name herdr has no agent for is still an answer (herdr registers it when it takes the launch).
      herdr.agent = async target => {
        const listed = [...w.src.agents.live.values()].find(a => a.name === target)
        if (!listed) throw Object.assign(Error('no agent of that name'), { code: 'agent_not_found' })
        throw Error('herdr is not answering')
      }
      const wake = await w.src.act({ type: 'wake', place: w.id }) as { ok: boolean; error?: string }
      expect(wake.ok).toBe(false)
      expect(wake.error).toContain('herdr did not answer')
      expect(w.src.places.asleep(w.id)).toBe(true)
      expect(w.src.places.unsure(w.id)).toBe(true)
      // kept with the space, not in this run of Shepherdr: the file a restarted Shepherdr reads has it
      expect(JSON.parse(readFileSync(join(process.env.SHEPHERDR_HOME!, 'sleep-unverified.json'), 'utf8'))[w.id]).toBeNumber()
      // herdr answers again, with the CLI up and long since started: still nothing is closed on the start it never verified
      herdr.agent = get
      w.src.agents.record(w.id)!.started = 1
      await w.src.sleep.tick()
      expect(w.closed).toHaveLength(slept)
      expect(w.src.agents.info(w.id)).toBeDefined()
      // and a Wake that does verify it clears that, so the watchdog sees to the space again
      await w.src.act({ type: 'wake', place: w.id })
      expect(w.src.places.unsure(w.id)).toBe(false)
    } finally { herdr.agent = get; w.cleanup() }
  })

  test('a fresh native prompt blocks Sleep even when lifecycle still says idle and the menu is unparsed', async () => {
    const w = setup()
    try {
      herdr.visible = async pane => pane === `pane-${w.key}` ? 'A new confirmation screen\nPress enter to continue' : ''
      const refusal = await w.src.act({ type: 'sleep', place: w.id }) as { error: string }
      expect(refusal.error).toContain('GR-1')
      expect(refusal.error).toContain('terminal')
      expect(w.closed).toEqual([])
      expect(w.src.places.sleepingTasks(w.id)).toEqual([])
      expect(w.src.agents.status(w.key)).toBe('idle')
    } finally { w.cleanup() }
  })

  test('native task prompts block the whole transition and revive never restarts sleeping tasks', async () => {
    const w = setup()
    try {
      const agent = w.src.agents.info(w.key)!
      agent.agent_status = 'blocked'
      const refusal = await w.src.act({ type: 'sleep', place: w.id }) as { error: string }
      expect(refusal.error).toContain('GR-1')
      expect(w.closed).toEqual([])
      expect(w.src.places.sleepingTasks(w.id)).toEqual([])
      agent.agent_status = 'idle'
      await w.src.act({ type: 'sleep', place: w.id })
      let probed = false
      w.src.agents.wrong = async key => { if (key === w.key) probed = true; return 'gone' }
      await w.src.revive()
      expect(probed).toBe(false)
      expect(w.started).toEqual([])
      expect(w.src.engine.mayRetry(w.key)).toBe(false)
    } finally { w.cleanup() }
  })
})
