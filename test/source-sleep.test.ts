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
  const path = mkdtempSync(join(tmpdir(), 'shep-sleep-repo-'))
  const id = placeId.space('group')
  src.places.spaces.splice(0, src.places.spaces.length, { name: 'group', path, key: 'GR', github: null, base: 'main', added: 1 })
  src.engine.tasks.splice(0)
  src.places.setAsleep(id, false)
  src.places.setSleepingTasks(id, [])
  const t = { id: 'GR-1', n: 1, project: id, title: 'Keep edits', desc: 'Do the work', by: 'test', created: 1, updated: 1, worktree: path, branch: 'work/1-keep-edits', base: 'main' }
  src.engine.tasks.push(t)
  const key = `${t.id}/Agent`
  writeFileSync(join(path, 'edit.txt'), 'uncommitted work')
  const typed: { key: string; text: string }[] = [], started: string[] = [], closed: string[] = []
  let failed = ''
  const seed = (key: string) => {
    const name = `fake-${key}`
    src.agents.records[key] ??= { key, name, kind: 'pi', cwd: path, workspace: 'group', logs: [], sessionId: `session-${key}`, started: 1, launchId: `launch-${key}` }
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
  // herdr's own answer for one agent, as a wake's readiness look asks for it: a snapshot of the live agent it lists
  herdr.agent = async target => {
    const listed = [...src.agents.live.values()].find(a => a.name === target)
    if (!listed) throw Error('agent_not_found')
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
    const resumed = w.src.agents.sleepResumed.bind(w.src.agents)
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
      w.src.agents.sleepResumed = async key => {
        const n = (looks.get(key) ?? 0) + 1
        looks.set(key, n)
        return resumed(key)
      }
      // herdr's own answer, asked for by each look, each one a snapshot: still loading twice, ready on its third
      const answers = new Map<string, number>()
      herdr.agent = async target => {
        const agent = [...w.src.agents.live.values()].find(a => a.name === target)
        if (!agent) throw Error('agent_not_found')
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

  test('a session that never becomes ready is one failure after its bounded looks, and its owner and message stay for a retry', async () => {
    const w = setup()
    const post = w.src.chats.post.bind(w.src.chats)
    const resumed = w.src.agents.sleepResumed.bind(w.src.agents)
    const said: string[] = []
    let looks = 0, waits = 0
    try {
      w.src.chats.post = (key, p) => {
        const text = p.card?.text ?? p.text
        if (key === w.id && text) said.push(text)
        post(key, p)
      }
      await w.src.act({ type: 'sleep', place: w.id })
      w.src.agents.sleepResumed = async key => { looks++; return resumed(key) }
      w.src.agents.resumeWait = async () => { waits++ }
      const ensure = w.src.agents.ensure
      w.src.agents.ensure = async spec => {
        const agent = await ensure(spec)
        if (spec.key === w.id && agent) agent.interactive_ready = false
        return agent
      }
      const send = { type: 'send' as const, chat: w.key, text: 'Hold until it is ready', cid: 'never-ready-send' }
      await expect(w.src.act(send)).rejects.toThrow('did not become ready')
      // its two waits and three looks, then one failure line and nothing sent, and no agent started twice
      expect([looks, waits]).toEqual([3, 2])
      expect(said.filter(t => t.includes("Couldn't start its coordinator"))).toHaveLength(1)
      expect(w.typed).toEqual([])
      expect(w.started).toEqual([w.id])
      expect(w.src.places.sleepingTasks(w.id)).toEqual([w.key])
      // the same session is tried again when it is ready, and the waiting message goes in once
      w.src.agents.ensure = ensure
      w.src.agents.info(w.id)!.interactive_ready = true
      await w.src.act(send)
      await w.src.act(send)
      expect(w.typed).toEqual([{ key: `fake-${w.key}`, text: 'Hold until it is ready' }])
      expect(w.started).toEqual([w.id, w.key])
      expect(said.filter(t => t.includes("Couldn't start its coordinator"))).toHaveLength(1)
    } finally { w.cleanup() }
  })

  test('a session whose run already ended fails at once, without waiting for another look', async () => {
    const w = setup()
    let waits = 0
    try {
      await w.src.act({ type: 'sleep', place: w.id })
      // a run that ended (a refused launch, a stop that raced the wake) is definitive: no later look makes it ready
      w.src.agents.record(w.id)!.finished = true
      w.src.agents.resumeWait = async () => { waits++ }
      expect(await w.src.agents.waitSleepResumed(w.id)).toBe(false)
      expect(waits).toBe(0)
    } finally { w.cleanup() }
  })

  test('a readiness look that cannot answer is looked at again, and bounded, instead of being believed', async () => {
    const w = setup()
    let looks = 0
    try {
      await w.src.act({ type: 'sleep', place: w.id })
      w.seed(w.id)
      const resumed = w.src.agents.sleepResumed.bind(w.src.agents)
      // the first two looks cannot tell (a pane read that failed): only the third answers
      w.src.agents.sleepResumed = async key => {
        looks++
        if (looks <= 2) throw Error('pane read failed')
        return resumed(key)
      }
      expect(await w.src.agents.waitSleepResumed(w.id)).toBe(true)
      expect(looks).toBe(3)
      // one that never answers spends its bounded looks and is not called ready
      looks = 0
      w.src.agents.sleepResumed = async () => {
        looks++
        throw Error('herdr is not answering')
      }
      expect(await w.src.agents.waitSleepResumed(w.id)).toBe(false)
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
      w.src.agents.sleepResumed = async () => { looks++; now += 20_000; return false }
      expect(await w.src.agents.waitSleepResumed(w.id)).toBe(false)
      expect([looks, waits]).toEqual([1, 0])
      // cheap looks, and the waits that spend the budget: the third wait is never started
      now = 0; looks = 0; waits = 0
      w.src.agents.sleepResumed = async () => { looks++; return false }
      expect(await w.src.agents.waitSleepResumed(w.id)).toBe(false)
      expect([looks, waits]).toEqual([3, 2])
    } finally { w.cleanup() }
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
