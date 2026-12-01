// Starting an agent in herdr: the prompt has to be there before herdr is asked, `agent_not_ready` is a launch that is
// starting (not a failure to swallow), and the launch is only over once herdr has watched it settle — otherwise it
// stays launch pending for good, which herdr's TUI reads as "not started yet" and which refuses to close the pane.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.SHEPHERDR_HOME = mkdtempSync(join(tmpdir(), 'shep-launch-'))
const { startAgent } = await import('../server/live/agents.ts')
const { settleLaunch } = await import('../server/live/herdr.ts')
type AgentInfo = import('../server/live/herdr.ts').AgentInfo

const code = (c: string) => Object.assign(new Error(c), { code: c })

/** what startAgent did, in order: a prompt check, a start, a wait on the agent */
function launch(o: { prompt?: boolean | boolean[]; start?: (i: number) => void; ready?: 'unreachable'; tries?: number } = {}) {
  const did: string[] = []
  // no list at all: the pane is at its prompt at once
  const answers = o.prompt === undefined ? [true] : typeof o.prompt === 'boolean' ? [o.prompt] : [...o.prompt]
  let started = 0
  const run = startAgent({
    name: 'shep-x',
    kind: 'pi',
    pane: 'w1:p2',
    args: ['--session-id', 'abc'],
    atPrompt: async (pane) => {
      did.push(`prompt ${pane}`)
      // a list runs out on its last answer: a pane that never reaches its prompt stays that way
      return answers.length > 1 ? !!answers.shift() : !!answers[0]
    },
    start: async (_name, _kind, pane, args) => {
      did.push(`start ${pane} ${args.join(' ')}`)
      o.start?.(started++)
    },
    ready: async (name) => {
      did.push(`ready ${name}`)
      if (o.ready) throw code(o.ready)
    },
    pause: async () => void did.push('pause'),
    ...(o.tries === undefined ? {} : { tries: o.tries }),
  })
  return { run, did, started: () => started }
}

describe("waiting for the pane's shell", () => {
  test('herdr is asked only once the shell is at its prompt', async () => {
    const { run, did } = launch({ prompt: [false, false, true] })
    await run
    expect(did).toEqual(['prompt w1:p2', 'pause', 'prompt w1:p2', 'pause', 'prompt w1:p2', 'start w1:p2 --session-id abc', 'ready shep-x'])
  })

  test('a pane that never reaches its prompt fails, and no agent is started in it', async () => {
    const { run, did, started } = launch({ prompt: false, tries: 2 })
    await expect(run).rejects.toThrow('never reached its shell prompt')
    expect(started()).toBe(0)
    expect(did.filter((d) => d.startsWith('start'))).toEqual([])
  })
})

describe("herdr's own launch bookkeeping", () => {
  test('agent_not_ready is waited out, not swallowed: the launch is finished by waiting on the agent', async () => {
    const { run, did, started } = launch({ start: () => { throw code('agent_not_ready') } })
    await run
    // asked once: herdr took the launch and keeps the name, so starting it again would only race it
    expect(started()).toBe(1)
    expect(did.at(-1)).toBe('ready shep-x')
  })

  test("the launch isn't over before herdr has settled it", async () => {
    let settles: () => void = () => undefined
    let done = false
    const run = startAgent({
      name: 'shep-x',
      kind: 'pi',
      pane: 'w1:p2',
      atPrompt: async () => true,
      start: async () => undefined,
      ready: () => new Promise<void>((resolve) => (settles = resolve)),
      pause: async () => undefined,
    }).then(() => (done = true))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(done).toBe(false)
    settles()
    await run
    expect(done).toBe(true)
  })

  test('an agent herdr still calls pending is said aloud, not passed off as finished', async () => {
    const said: string[] = []
    const error = console.error
    console.error = (line: string) => void said.push(line)
    try {
      await startAgent({
        name: 'shep-x',
        kind: 'pi',
        pane: 'w1:p2',
        atPrompt: async () => true,
        start: async () => undefined,
        ready: async () => ({ launch_pending: true }),
        pause: async () => undefined,
      })
    } finally {
      console.error = error
    }
    expect(said).toEqual(['shepherdr: herdr still reports the launch of shep-x pending'])
  })

  test('a wait that never reached herdr is asked again rather than leaving the launch pending quietly', async () => {
    let asked = 0
    const run = startAgent({
      name: 'shep-x',
      kind: 'pi',
      pane: 'w1:p2',
      atPrompt: async () => true,
      start: async () => undefined,
      ready: async () => {
        // the socket refuses twice, then herdr settles the launch
        if (++asked < 3) throw code('unreachable')
      },
      pause: async () => undefined,
    })
    await run
    expect(asked).toBe(3)
  })

  test('a wait that never reaches herdr at all still leaves an agent started, and says so', async () => {
    const said: string[] = []
    const error = console.error
    console.error = (line: string) => void said.push(line)
    try {
      const run = startAgent({
        name: 'shep-x',
        kind: 'pi',
        pane: 'w1:p2',
        atPrompt: async () => true,
        start: async () => undefined,
        ready: async () => {
          throw code('unreachable')
        },
        pause: async () => undefined,
      })
      await run
    } finally {
      console.error = error
    }
    expect(said).toEqual(['shepherdr: herdr did not settle the launch of shep-x: unreachable'])
  })

  test('any other refusal is asked again, and reported when it keeps refusing', async () => {
    const { run, did } = launch({ start: () => { throw code('unreachable') }, tries: 1 })
    await expect(run).rejects.toMatchObject({ code: 'unreachable' })
    expect(did.filter((d) => d.startsWith('start')).length).toBe(2)
    expect(did.some((d) => d.startsWith('ready'))).toBe(false)
  })
})

/** herdr's own answer during the wait: a launched agent, settled or not, as AgentInfo carries it */
const agent = (o: { status?: string; pending?: boolean } = {}) =>
  ({ agent: 'pi', name: 'shep-x', pane_id: 'w1:p2', launch_pending: o.pending, agent_status: o.status ?? 'idle' }) as unknown as AgentInfo

describe("herdr's own launch bookkeeping, as shepherdr asks for it", () => {
  test('a settling delay is waited out: the launch is over when herdr stops calling it pending', async () => {
    const asked: string[] = []
    const answers = [agent({ pending: true }), agent({ pending: true }), agent({ pending: false })]
    const settled = await settleLaunch('shep-x', {
      wait: async () => agent({ pending: true }),
      get: async () => {
        asked.push('get')
        return answers.shift()!
      },
      pause: async () => undefined,
    })
    expect(settled.launch_pending).toBe(false)
    expect(asked).toEqual(['get', 'get', 'get'])
  })

  test('a wait herdr gives up on (a menu is up) still says what the pane holds, and is not polled forever', async () => {
    const asked: string[] = []
    const settled = await settleLaunch('shep-x', {
      wait: async () => {
        throw code('timeout')
      },
      get: async () => {
        asked.push('get')
        return agent({ status: 'blocked', pending: true })
      },
      pause: async () => undefined,
      polls: 2,
    })
    expect(settled).toMatchObject({ agent_status: 'blocked', launch_pending: true })
    expect(asked.length).toBe(3)
  })

  test('a wait that never reached herdr is not papered over', async () => {
    await expect(
      settleLaunch('shep-x', {
        wait: async () => {
          throw code('unreachable')
        },
        get: async () => agent(),
        pause: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: 'unreachable' })
  })

  test('a settled agent leaves nothing to poll', async () => {
    let asked = 0
    const settled = await settleLaunch('shep-x', {
      wait: async () => agent({ pending: false }),
      get: async () => {
        asked++
        return agent()
      },
      pause: async () => undefined,
    })
    expect(settled.launch_pending).toBe(false)
    expect(asked).toBe(0)
  })
})
