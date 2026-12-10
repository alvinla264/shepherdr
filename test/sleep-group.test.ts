// Group sleep's public lifecycle seam, with terminal operations supplied by a bounded host.
import { describe, expect, test } from 'bun:test'
import { Sleep, type SleepHost } from '../server/live/sleep.ts'

const ID = 'p:test:repo'
function group() {
  const alive = new Set([ID, 'T-1/Agent', 'T-2/Agent', 'other/Agent'])
  const saved: Record<string, string[]> = {}
  const busy = new Map<string, string>()
  const stopped: string[] = [], started: string[] = [], said: string[] = []
  let asleep = false
  let failStop = '', failStart = ''
  const host: SleepHost = {
    places: () => [ID], ready: () => true, refused: () => undefined,
    busy: () => busy.values().next().value,
    timeout: () => 60_000, asleep: () => asleep, setAsleep: (_, on) => { asleep = on },
    running: () => alive.has(ID),
    stop: async () => { if (failStop === ID) throw Error('close failed'); alive.delete(ID); stopped.push(ID) },
    start: async () => { if (failStart === ID) throw Error('start failed'); alive.add(ID); started.push(ID); return { state: 'ready' as const, unmet: [] } },
    post: (_, text) => { said.push(text) }, changed: () => undefined,
    tasks: {
      candidates: () => ['T-1/Agent', 'T-2/Agent'].filter(k => alive.has(k)),
      owned: () => saved[ID] ?? [],
      save: (_, keys) => { saved[ID] = [...keys] },
      running: k => alive.has(k),
      stop: async k => { if (failStop === k) throw Error('close failed'); alive.delete(k); stopped.push(k) },
      resume: async k => { if (failStart === k) throw Error('start failed'); alive.add(k); started.push(k) },
    },
  }
  return { host, sleep: new Sleep(host), alive, saved, busy, stopped, started, said, failClose: (k: string) => { failStop = k }, failWake: (k: string) => { failStart = k } }
}

describe('a space and its task agents sleep together', () => {
  test('manual Sleep owns exactly its running task agents, and a new lifecycle resumes that set once', async () => {
    const w = group()
    await w.sleep.sleep(ID, true)
    expect([...w.alive]).toEqual(['other/Agent'])
    expect(w.saved[ID]).toEqual(['T-1/Agent', 'T-2/Agent'])
    const reboot = new Sleep(w.host)
    await Promise.all([reboot.wake(ID), reboot.wake(ID)])
    expect(w.started).toEqual([ID, 'T-1/Agent', 'T-2/Agent'])
    expect(w.saved[ID]).toEqual([])
    expect([...w.alive].sort()).toEqual(['T-1/Agent', 'T-2/Agent', ID, 'other/Agent'].sort())
  })

  test('reboot between ownership intent and the asleep write recovers awake without closing live agents', async () => {
    const w = group()
    w.host.tasks!.save(ID, ['T-1/Agent', 'T-2/Agent'])
    const reboot = new Sleep(w.host)
    await reboot.tick(0)
    expect(w.saved[ID]).toEqual([])
    expect(reboot.isAsleep(ID)).toBe(false)
    expect(w.stopped).toEqual([])
    expect(w.started).toEqual([])
    expect([...w.alive]).toContain('other/Agent')
  })

  test('one busy task blocks manual and automatic sleep without changing any agent or ownership', async () => {
    const w = group()
    for (const reason of ['working', 'native prompt', 'background work', 'pending input', 'starting', 'merging']) {
      w.busy.set('T-2/Agent', `T-2: ${reason}`)
      await expect(w.sleep.sleep(ID, true)).rejects.toThrow(`T-2: ${reason}`)
      await w.sleep.tick(0)
      await w.sleep.tick(120_000)
      expect(w.stopped).toEqual([])
      expect(w.saved[ID]).toBeUndefined()
    }
    w.busy.clear()
    await w.sleep.tick(180_000)
    await w.sleep.tick(240_000)
    expect([...w.alive]).toEqual(['other/Agent'])
  })

  test('a task becoming busy at the recheck blocks the first close', async () => {
    const w = group()
    let checks = 0
    w.host.recheck = async () => { if (++checks === 2) w.busy.set('T-2/Agent', 'T-2: working') }
    await expect(w.sleep.sleep(ID, true)).rejects.toThrow('T-2: working')
    expect(w.stopped).toEqual([])
    expect(w.sleep.isAsleep(ID)).toBe(false)
  })

  test('a partial close rolls back just the agents that closed, preserving unrelated terminals', async () => {
    const w = group()
    w.failClose('T-2/Agent')
    await expect(w.sleep.sleep(ID, true)).rejects.toThrow('close failed')
    expect(w.stopped).toEqual(['T-1/Agent'])
    expect(w.started).toEqual(['T-1/Agent'])
    expect(w.saved[ID]).toEqual([])
    expect(w.alive.has('other/Agent')).toBe(true)
    expect(w.sleep.isAsleep(ID)).toBe(false)
  })

  test('a partial wake reports the failed task and persists only outstanding ownership across reboot', async () => {
    const w = group()
    await w.sleep.sleep(ID, true)
    w.failWake('T-2/Agent')
    await expect(w.sleep.wake(ID)).rejects.toThrow('T-2/Agent')
    expect(w.saved[ID]).toEqual(['T-2/Agent'])
    expect(w.said.at(-1)).toContain('choose Wake')
    // A later tick does not re-close the successfully resumed agents.
    await w.sleep.tick(300_000)
    expect(w.stopped).toEqual(['T-1/Agent', 'T-2/Agent', ID])
    const reboot = new Sleep(w.host)
    expect(reboot.mayStartTask(ID, 'T-2/Agent')).toBe(false)
    w.failWake('')
    await reboot.wake(ID)
    expect(w.started.filter(k => k === 'T-1/Agent')).toHaveLength(1)
    expect(w.started.filter(k => k === 'T-2/Agent')).toHaveLength(1)
    expect(w.saved[ID]).toEqual([])
  })

  test('a failed rollback retains ownership and can be safely retried', async () => {
    const w = group()
    w.failClose(ID)
    w.failWake('T-1/Agent')
    await expect(w.sleep.sleep(ID, true)).rejects.toThrow('Resume failed')
    expect(w.saved[ID]).toEqual(['T-1/Agent'])
    w.failWake('')
    await w.sleep.wake(ID)
    expect(w.saved[ID]).toEqual([])
    expect(w.alive.has('other/Agent')).toBe(true)
  })

  test('a coordinator wake failure starts no task and keeps the exact ownership for a retry', async () => {
    const w = group()
    await w.sleep.sleep(ID, true)
    w.failWake(ID)
    await expect(w.sleep.wake(ID)).rejects.toThrow('still asleep')
    expect(w.started).toEqual([])
    expect(w.saved[ID]).toEqual(['T-1/Agent', 'T-2/Agent'])
    w.failWake('')
    await w.sleep.wake(ID)
    expect(w.started).toEqual([ID, 'T-1/Agent', 'T-2/Agent'])
  })
})
