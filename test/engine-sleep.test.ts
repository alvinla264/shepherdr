import { describe, expect, test } from 'bun:test'
import { world, repo, started, until } from './engine-world.ts'

describe('task eligibility while its repository space sleeps', () => {
  test('dependency release and automatic additions wait without changing queue policy, then recheck after wake', async () => {
    const w = world(undefined, { plainWorktrees: true })
    try {
      const { p, t, key } = await started(w, repo(), 'sleep-queue')
      w.brief(key)
      const queued = w.engine.add({ project: p.name, title: 'After first', by: 'test', after: [t.id] })
      await until(() => w.started.some(s => s.key === `${queued.id}/Agent`))
      w.brief(`${queued.id}/Agent`)
      w.places.setAsleep(t.project, true)
      t.closed = true
      const before = w.sent.length
      w.engine.recheck()
      expect(queued.after).toEqual([t.id])
      expect(() => w.engine.queue(queued.id, [])).toThrow('choose Wake before changing its queue')
      expect(queued.after).toEqual([t.id])
      expect(w.sent).toHaveLength(before)
      // Automations use the same public add/start seam, with no special policy flag.
      const auto = w.engine.add({ project: p.name, title: 'Timed automation', by: 'the automation “Nightly”' })
      await Bun.sleep(20)
      expect(auto.worktree).toBeUndefined()
      expect(w.engine.mayRetry(`${queued.id}/Agent`)).toBe(false)
      await expect(w.engine.resume(queued.id)).rejects.toThrow('asleep')
      w.places.setAsleep(t.project, false)
      w.engine.resumeQueue()
      await until(() => !!auto.worktree)
      expect(queued.after).toBeUndefined()
      expect(w.sent.filter(s => s.key === `${queued.id}/Agent` && s.text.includes('<go>'))).toHaveLength(1)
    } finally { w.engine.stop() }
  })

  test('an explicit task stop in flight blocks group sleep before its pane closes', async () => {
    const w = world(undefined, { plainWorktrees: true })
    let release = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    try {
      const { t, key } = await started(w, repo(), 'sleep-stop-transition')
      w.brief(key)
      w.agents.interrupt = async () => { await gate; return undefined }
      const stopping = w.engine.stopTask(t.id)
      expect(w.engine.sleepBusy(t.project)).toContain(t.id)
      release()
      await stopping
    } finally { release(); w.engine.stop() }
  })

  test('resuming sleep ownership leaves paused, stopped, queued, archived and done task policy intact', async () => {
    const w = world(undefined, { plainWorktrees: true })
    try {
      const { t, key } = await started(w, repo(), 'sleep-policy')
      w.brief(key)
      w.status[key] = 'gone'
      for (const policy of [{ paused: 'idle' as const }, { stopped: true }, { todo: true }, { held: { why: 'slots' as const, since: 1 } }, { after: ['MISSING-1'] }, { archived: 1 }, { closed: true }]) {
        Object.assign(t, policy)
        const saved = JSON.stringify(t), n = w.started.length
        await w.engine.resumeSleeping(key)
        expect(w.started).toHaveLength(n)
        expect(JSON.stringify(t)).toBe(saved)
        for (const k of Object.keys(policy)) delete t[k as keyof typeof t]
      }
      w.settings.set('machine.max', '1', 'machine')
      w.engine.machine = () => ({ herdr: false })
      await expect(w.engine.resumeSleeping(key)).rejects.toThrow('machine')
      expect(t.held).toBeUndefined()
      expect(t.stopped).toBeUndefined()
      expect(t.paused).toBeUndefined()
    } finally { w.engine.stop() }
  })
})
