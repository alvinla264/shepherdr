// Sleeping a coordinator: who may, when it is safely idle, the space's own timeout, waking exactly once, and what a
// failed close or start leaves behind. The seams here are the rules themselves (server/live/sleep.ts), its kept state
// (sleep.json, places.ts) and the space-only setting (settings.ts), with a stand-in for the rest of Shepherdr.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.SHEPHERDR_HOME = mkdtempSync(join(tmpdir(), 'shep-sleep-'))
const { Sleep, idleWords } = await import('../server/live/sleep.ts')
const { Places, placeId } = await import('../server/live/places.ts')
const { Settings } = await import('../server/live/settings.ts')
const { readJson } = await import('../server/store.ts')

const ID = 'p:test:repo'

type World = {
  ready?: boolean
  refused?: string
  busy?: string
  timeout?: number | null
  running?: boolean
  asleep?: boolean
  failStop?: string
  /** the close reached herdr and its answer was lost: herdr may have closed the pane all the same */
  stopLost?: boolean
  failStart?: string
  /** what a restart answers: herdr verified the run it started, unless a test says what it still lacked */
  startLook?: { state: 'ready' | 'running' | 'absent' | 'unknown'; unmet: string[] }
}

/** the rules over a stand-in for the rest of Shepherdr: nothing here starts, stops or posts by itself */
function world(o: World = {}) {
  const said: string[] = []
  const calls = { stop: 0, start: 0, changed: 0, asleep: [] as boolean[] }
  const w = { o, asleep: !!o.asleep }
  // what herdr answers for its agent: a close that went through takes it with it
  let alive = o.running ?? true
  const host = {
    places: () => [ID],
    ready: () => w.o.ready !== false,
    refused: () => w.o.refused,
    busy: () => w.o.busy,
    timeout: () => w.o.timeout ?? null,
    asleep: () => w.asleep,
    setAsleep: (_id: string, on: boolean) => {
      w.asleep = on
      calls.asleep.push(on)
    },
    running: () => alive,
    stop: async () => {
      calls.stop++
      if (w.o.failStop) {
        if (w.o.stopLost) alive = false
        throw new Error(w.o.failStop)
      }
      alive = false
    },
    start: async () => {
      calls.start++
      if (w.o.failStart) throw new Error(w.o.failStart)
      alive = true
      // herdr verifies the run it started: ready, unless a test says what it still lacked
      return w.o.startLook ?? { state: 'ready' as const, unmet: [] }
    },
    post: (_id: string, text: string) => said.push(text),
    changed: () => {
      calls.changed++
    },
  }
  return { sleep: new Sleep(host), said, calls, state: () => w.asleep, set: (x: World) => Object.assign(w.o, x) }
}

const MIN = 60_000

describe('who may sleep, and when', () => {
  test('every space is asked, and one that never sleeps says why', async () => {
    const w = world({ refused: "home is a home space: its coordinator keeps the machine, so it never sleeps." })
    await expect(w.sleep.sleep(ID, true)).rejects.toThrow('home space')
    await w.sleep.tick(0)
    expect(w.state()).toBe(false)
    expect(w.calls.stop).toBe(0)
    expect(w.sleep.mayStartOnItsOwn(ID)).toBe(true)
  })

  test('a turn, a prompt, background work, a waiting message or a change under way: auto-sleep waits, manual Sleep says why', async () => {
    const w = world({ timeout: 30 * MIN })
    for (const busy of [
      'It is working: wait for its turn to end, then sleep it.',
      'It is waiting for an answer in its terminal: answer it, then sleep it.',
      'Something it started is still running in the background: wait for it to end, then sleep it.',
      'A message is still waiting to go in: it goes in first, then it can sleep.',
      'Its coordinator is changing: try again in a moment.',
    ]) {
      w.set({ busy })
      await expect(w.sleep.sleep(ID, true)).rejects.toThrow(busy)
      expect(w.state()).toBe(false)
      // auto-sleep does not stop it and does not mark it asleep: it looks again later
      await w.sleep.tick(0)
      await w.sleep.tick(31 * MIN)
      expect(w.state()).toBe(false)
      expect(w.calls.stop).toBe(0)
    }
    w.set({ busy: undefined })
    expect(await w.sleep.sleep(ID, true)).toBe(true)
    expect(w.calls.stop).toBe(1)
  })

  test('the space’s timeout is what makes it sleep by itself, and only after that long idle', async () => {
    const w = world({ timeout: 30 * MIN })
    await w.sleep.tick(1000)
    await w.sleep.tick(1000 + 29 * MIN)
    expect(w.state()).toBe(false)
    await w.sleep.tick(1000 + 30 * MIN)
    expect(w.state()).toBe(true)
    expect(w.calls.stop).toBe(1)
    expect(w.said.at(-1)).toContain('idle for 30 min')
  })

  test('a turn or a message starts its idle count again', async () => {
    const w = world({ timeout: 30 * MIN })
    await w.sleep.tick(0)
    expect(w.sleep.mayStartOnItsOwn(ID)).toBe(false)
    w.set({ busy: 'It is working: wait for its turn to end, then sleep it.' })
    await w.sleep.tick(20 * MIN)
    w.set({ busy: undefined })
    await w.sleep.tick(25 * MIN)
    // it was idle from 25 min, not from 0
    await w.sleep.tick(50 * MIN)
    expect(w.state()).toBe(false)
    await w.sleep.tick(55 * MIN)
    expect(w.state()).toBe(true)
  })

  test('a reset (its timeout was just set) starts the count from now', async () => {
    const w = world({ timeout: 30 * MIN })
    await w.sleep.tick(0)
    w.sleep.reset()
    await w.sleep.tick(30 * MIN)
    expect(w.state()).toBe(false)
    await w.sleep.tick(60 * MIN)
    expect(w.state()).toBe(true)
  })

  test('one space reset (a turn or a message it took) starts its count again, the others untouched', async () => {
    const w = world({ timeout: 30 * MIN })
    await w.sleep.tick(0)
    w.sleep.reset(ID)
    await w.sleep.tick(30 * MIN)
    expect(w.state()).toBe(false)
    await w.sleep.tick(60 * MIN)
    expect(w.state()).toBe(true)
  })

  test('off by default: without a timeout nothing ever sleeps by itself, and Shepherdr may still start it', async () => {
    const w = world({ timeout: null })
    for (const t of [0, 60 * MIN, 24 * 60 * MIN]) await w.sleep.tick(t)
    expect(w.state()).toBe(false)
    expect(w.calls.stop).toBe(0)
    expect(w.sleep.mayStartOnItsOwn(ID)).toBe(true)
  })

  test('opted in, a space’s coordinator that is not running is asleep, and Shepherdr never starts it by itself', async () => {
    const w = world({ timeout: 30 * MIN, running: false })
    expect(w.sleep.mayStartOnItsOwn(ID)).toBe(false)
    await w.sleep.tick(0)
    expect(w.state()).toBe(true)
    // nothing to close, nothing started
    expect(w.calls.stop).toBe(0)
    expect(w.calls.start).toBe(0)
  })
})

describe('sleeping, waking and failing safely', () => {
  test('manual Sleep stops only its coordinator and says so in its chat', async () => {
    const w = world()
    expect(await w.sleep.sleep(ID, true)).toBe(true)
    expect(w.calls.stop).toBe(1)
    expect(w.state()).toBe(true)
    expect(w.said).toEqual(['Its coordinator is asleep. It starts again when you write to it, or with Wake.'])
  })

  test('sleeping one that is not running closes nothing, and still keeps the state', async () => {
    const w = world({ running: false })
    expect(await w.sleep.sleep(ID, true)).toBe(true)
    expect(w.calls.stop).toBe(0)
    expect(w.state()).toBe(true)
  })

  test('a close herdr refused changes nothing, and a manual Sleep says why', async () => {
    const w = world({ failStop: 'closing this pane would close a worktree group' })
    await expect(w.sleep.sleep(ID, true)).rejects.toThrow('still awake, and nothing else changed')
    expect(w.state()).toBe(false)
    // no card claiming it sleeps
    expect(w.said).toEqual([])
    // auto-sleep says nothing and tries again at its next look
    const a = world({ timeout: MIN, failStop: 'closing this pane would close a worktree group' })
    await a.sleep.tick(0)
    expect(await a.sleep.sleep(ID, false)).toBe(false)
    expect(a.state()).toBe(false)
    expect(a.said).toEqual([])
    expect(a.sleep.mayStartOnItsOwn(ID)).toBe(false)
  })

  test('a rollback whose restart herdr never verified keeps the space asleep and says why', async () => {
    // the close reached herdr and its answer was lost: the agent is gone, so Sleep starts it again on the session it kept
    const w = world({
      failStop: 'the connection to herdr broke during pane.close',
      stopLost: true,
      startLook: { state: 'absent', unmet: ['herdr does not list it'] },
    })
    // a coordinator on its own is answered with its own words: its restart did not come up, and its session is kept
    await expect(w.sleep.sleep(ID, true)).rejects.toThrow('Its restart did not come up: coordinator: herdr does not list it')
    expect(w.calls.start).toBe(1)
    // nothing claims it sleeps, and its session and ownership stay for another Wake
    expect(w.state()).toBe(true)
    expect(w.said).toEqual([expect.stringContaining('Its restart did not come up')])
    // a restart herdr does verify is the ordinary rollback: awake again, and it says so
    const ok = world({ failStop: 'the connection to herdr broke during pane.close', stopLost: true })
    await expect(ok.sleep.sleep(ID, true)).rejects.toThrow('It is awake again, and nothing else changed')
    expect(ok.state()).toBe(false)
    // a coordinator on its own has no agents to speak of: the words go back to the screen that asked, not to its chat
    expect(ok.said).toEqual([])
  })

  test('it stays asleep, and takes nothing automatic, until the start is really done', async () => {
    let release: (v: unknown) => void = () => undefined
    let started = false
    const said: string[] = []
    let on = true
    const s = new Sleep({
      places: () => [ID],
      ready: () => true,
      refused: () => undefined,
      busy: () => undefined,
      timeout: () => null,
      asleep: () => on,
      setAsleep: (_id, v) => (on = v),
      running: () => started,
      stop: async () => undefined,
      start: async () => {
        await new Promise((r) => (release = r))
        started = true
        return { state: 'ready' as const, unmet: [] }
      },
      post: (_id, text) => said.push(text),
      changed: () => undefined,
    })
    const waking = s.wake(ID)
    await Bun.sleep(5)
    // the launch is still on its way: it counts as asleep, so no automatic line can reach it and none is queued
    expect(on).toBe(true)
    expect(s.mayTake(ID)).toBe(false)
    release(undefined)
    await waking
    expect(on).toBe(false)
    expect(said).toEqual(['Its coordinator is awake.'])
  })

  test('automatic lines may reach it while it is awake and running, but never start an opted-in one', () => {
    const awake = world({ timeout: null })
    expect(awake.sleep.mayTake(ID)).toBe(true)
    const opted = world({ timeout: MIN, running: true })
    expect(opted.sleep.mayTake(ID)).toBe(true)
    // opted in, not running: the half-minute look has not called it asleep yet, and it still takes nothing
    expect(world({ timeout: MIN, running: false }).sleep.mayTake(ID)).toBe(false)
    expect(world({ asleep: true }).sleep.mayTake(ID)).toBe(false)
  })

  test('wake starts it once, on its session, and says it is awake', async () => {
    const w = world({ asleep: true })
    await w.sleep.wake(ID)
    expect(w.calls.start).toBe(1)
    expect(w.state()).toBe(false)
    expect(w.said).toEqual(['Its coordinator is awake.'])
  })

  test('two wakes at once are one start', async () => {
    const w = world({ asleep: true })
    await Promise.all([w.sleep.wake(ID), w.sleep.wake(ID), w.sleep.wake(ID)])
    expect(w.calls.start).toBe(1)
    expect(w.said).toEqual(['Its coordinator is awake.'])
  })

  test('a start that failed leaves it asleep, says why, and can be tried again', async () => {
    const w = world({ asleep: true, failStart: "herdr isn't answering" })
    await expect(w.sleep.wake(ID)).rejects.toThrow("Couldn't start its coordinator")
    expect(w.state()).toBe(true)
    expect(w.said.at(-1)).toBe("Couldn't start its coordinator: herdr isn't answering. It is still asleep: choose Wake again, or write to it.")
    w.set({ failStart: undefined })
    await w.sleep.wake(ID)
    expect(w.state()).toBe(false)
    expect(w.calls.start).toBe(2)
  })

  test('waking for your own message says nothing of the waking itself, only of a failure', async () => {
    const w = world({ asleep: true })
    await w.sleep.wake(ID, { quiet: true })
    expect(w.said).toEqual([])
    const f = world({ asleep: true, failStart: 'it did not start' })
    await expect(f.sleep.wake(ID, { quiet: true })).rejects.toThrow('still asleep')
    expect(f.said).toHaveLength(1)
  })

  test('a wake waits for a sleep on its way, so a close and a start never interleave', async () => {
    const order: string[] = []
    const asleep = { on: false }
    let release: () => void = () => undefined
    const race = new Sleep({
      places: () => [ID],
      ready: () => true,
      refused: () => undefined,
      busy: () => undefined,
      timeout: () => null,
      asleep: () => asleep.on,
      setAsleep: (_id, on) => (asleep.on = on),
      running: () => true,
      stop: async () => {
        order.push('stop')
        await new Promise<void>((r) => (release = r))
        order.push('stopped')
      },
      start: async () => {
        order.push('start')
        return { state: 'ready' as const, unmet: [] }
      },
      post: () => undefined,
      changed: () => undefined,
    })
    const sleeping = race.sleep(ID, true)
    const waking = race.wake(ID)
    await Bun.sleep(5)
    // the close is still on its way: the start has not begun
    expect(order).toEqual(['stop'])
    release()
    await Promise.all([sleeping, waking])
    expect(order).toEqual(['stop', 'stopped', 'start'])
    expect(asleep.on).toBe(false)
  })

  test('after a reboot herdr may bring a sleeping coordinator’s pane back: it sleeps again, its own pane alone', async () => {
    const w = world({ asleep: true, running: true })
    await w.sleep.tick(0)
    expect(w.calls.stop).toBe(1)
    expect(w.state()).toBe(true)
    // not while it is starting, stopping or changing for another reason
    const b = world({ asleep: true, running: true, busy: 'Its coordinator is changing: try again in a moment.' })
    await b.sleep.tick(0)
    expect(b.calls.stop).toBe(0)
    expect(b.state()).toBe(true)
  })

  test('herdr out of reach: it looks again later, stopping nothing and calling nothing asleep', async () => {
    const w = world({ timeout: MIN, running: true, ready: false })
    await w.sleep.tick(0)
    await w.sleep.tick(60 * MIN)
    expect(w.calls.stop).toBe(0)
    expect(w.state()).toBe(false)
    // and one that is not running is not called asleep by its absence either
    const b = world({ timeout: MIN, running: false, ready: false })
    await b.sleep.tick(0)
    expect(b.state()).toBe(false)
  })

  test('a timeout in the human’s words', () => {
    expect(idleWords(5 * MIN)).toBe('5 min')
    expect(idleWords(30 * MIN)).toBe('30 min')
    expect(idleWords(60 * MIN)).toBe('1 hour')
    expect(idleWords(150 * MIN)).toBe('2.5 hours')
  })
})

describe('the kept state and the space’s setting', () => {
  test('a manual Sleep outlasts Shepherdr: sleep.json has it, and a new Places reads it back', () => {
    const places = new Places()
    expect(places.asleep(ID)).toBe(false)
    places.setAsleep(ID, true)
    expect(typeof readJson<Record<string, number>>('sleep.json', {})[ID]).toBe('number')
    expect(new Places().asleep(ID)).toBe(true)
    places.setAsleep(ID, false)
    expect(new Places().asleep(ID)).toBe(false)
    expect(readJson<Record<string, number>>('sleep.json', {})[ID]).toBeUndefined()
  })

  test('task resume ownership alone survives reboot, retaining only outstanding agents', () => {
    const places = new Places()
    places.setSleepingTasks(ID, ['T-1/Agent', 'T-2/Agent'])
    expect(new Places().sleepingTasks(ID)).toEqual(['T-1/Agent', 'T-2/Agent'])
    places.setSleepingTasks(ID, ['T-2/Agent'])
    expect(new Places().sleepingTasks(ID)).toEqual(['T-2/Agent'])
    places.setSleepingTasks(ID, [])
    expect(new Places().sleepingTasks(ID)).toEqual([])
    expect(readJson<Record<string, string[]>>('sleep-tasks.json', {})[ID]).toBeUndefined()
  })

  test('a space forgotten is not kept asleep for when it is added again', () => {
    const places = new Places()
    places.spaces = [{ name: 'repo', path: '/tmp/repo', key: 'REP', github: null, base: 'main', added: 1 }]
    places.setAsleep(placeId.space('repo'), true)
    places.remove('repo')
    expect(places.asleep(placeId.space('repo'))).toBe(false)
    expect(new Places().asleep(placeId.space('repo'))).toBe(false)
  })

  test('the timeout is off by default, one space’s own, and never Everywhere or a machine’s', () => {
    const settings = new Settings()
    expect(settings.sleepAfter({ space: 'repo' })).toBeNull()
    expect(settings.get('coordinator.sleepAfter', 'repo')).toBe('off')
    expect(settings.set('coordinator.sleepAfter', '30 min', { space: 'repo' })).toEqual({ ok: true })
    expect(settings.sleepAfter({ space: 'repo' })).toBe(30 * MIN)
    // another space keeps its own default
    expect(settings.sleepAfter({ space: 'other' })).toBeNull()
    const at = settings.set('coordinator.sleepAfter', '30 min', 'machine')
    expect(at.ok).toBe(false)
    expect(at.error).toContain('one space only')
    // and it is kept with its unit, however it was written
    expect(settings.set('coordinator.sleepAfter', '45', { space: 'repo' })).toEqual({ ok: true })
    expect(settings.get('coordinator.sleepAfter', 'repo')).toBe('45 min')
    expect(settings.sleepAfter({ space: 'repo' })).toBe(45 * MIN)
    expect(settings.set('coordinator.sleepAfter', 'off', { space: 'repo' })).toEqual({ ok: true })
    expect(settings.sleepAfter({ space: 'repo' })).toBeNull()
  })
})
