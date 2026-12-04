// What a pane holds, and what Shepherdr types into it: words meant for an agent only go into a pane that holds that
// agent's CLI. An agent whose CLI exited leaves its shell at the prompt, where a chat message, a tell or a go would run
// as a shell command (SHEP-324): the classifier says what is there, and every send path goes by it before typing.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { paneProgram, paneState } from '../server/live/pane.ts'

process.env.SHEPHERDR_HOME = mkdtempSync(join(tmpdir(), 'shep-pane-'))
const { Agents, hidden, launchItems, launchOpening } = await import('../server/live/agents.ts')
const { HerdrError, herdr } = await import('../server/live/herdr.ts')
type ProcessInfo = import('../server/live/herdr.ts').ProcessInfo

/** a process in the pane's foreground, as herdr reports it */
const proc = (argv: string[], name = argv[0].split('/').pop()!) => ({ pid: 200, name, argv })

/** the shell sitting at its prompt: nothing runs in the foreground */
const shellAtPrompt = (): ProcessInfo => ({ shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [proc(['/bin/zsh'], 'zsh')] })

/** each CLI herdr starts, in the shape its pane reports it: a native binary, or npm's node/bun entry point */
const clis: [string, ProcessInfo][] = [
  ['claude', { shell_pid: 100, foreground_process_group_id: 400, foreground_processes: [proc(['claude', '--resume', 'abc', '--settings', '/x.json'])] }],
  ['claude', { shell_pid: 100, foreground_process_group_id: 400, foreground_processes: [proc(['node', '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js'])] }],
  ['codex', { shell_pid: 100, foreground_process_group_id: 400, foreground_processes: [proc(['codex', 'resume', 'id'])] }],
  ['codex', { shell_pid: 100, foreground_process_group_id: 400, foreground_processes: [proc(['node', '/usr/local/lib/node_modules/@openai/codex/bin/codex.js', 'resume', 'id'])] }],
  ['pi', { shell_pid: 100, foreground_process_group_id: 400, foreground_processes: [proc(['pi'])] }],
  ['pi', { shell_pid: 100, foreground_process_group_id: 400, foreground_processes: [proc(['bun', '/home/u/.bun/install/global/node_modules/@mariozechner/pi-coding-agent/dist/cli.js'])] }],
]

describe('what a pane holds', () => {
  test("each supported CLI, in the foreground, is the agent its chat expects", () => {
    for (const [kind, info] of clis) expect([kind, paneState(kind, info)]).toEqual([kind, 'agent'])
  })

  test('the agent it does not expect is another program, not the agent', () => {
    const codex = clis.filter(([kind]) => kind === 'codex')[0][1]
    expect(paneState('claude', codex)).toBe('other')
    expect(paneProgram(codex)).toBe('codex')
  })

  test('a shell at its prompt is a shell: what ran in it has ended', () => {
    expect(paneState('claude', shellAtPrompt())).toBe('shell')
    expect(paneState('pi', shellAtPrompt())).toBe('shell')
  })

  test('an editor, a pager or a test is something else, named for the words that say why', () => {
    const vim: ProcessInfo = { shell_pid: 100, foreground_process_group_id: 300, foreground_processes: [proc(['vim', 'a.ts'])] }
    expect(paneState('claude', vim)).toBe('other')
    expect(paneProgram(vim)).toBe('vim')
    const test34: ProcessInfo = { shell_pid: 100, foreground_process_group_id: 300, foreground_processes: [proc(['/usr/bin/bun', 'test'], 'bun')] }
    expect(paneState('codex', test34)).toBe('other')
    expect(paneProgram(test34)).toBe('bun')
  })

  test('no pane at all is gone', () => {
    expect(paneState('claude', undefined)).toBe('gone')
    expect(paneState('claude', null)).toBe('gone')
    expect(paneProgram(undefined)).toBeUndefined()
  })
})

/** an Agents with one Claude Code agent herdr says runs in pane p1, and a pane whose foreground `info` reports */
function oneAgent(info: () => Promise<ProcessInfo>) {
  const a = new Agents()
  const key = 'SHE-20/Agent'
  a.records[key] = { key, name: 'shep-she-20', kind: 'claude', cwd: '/x', workspace: 'w', logs: [], started: 0, launchId: 'L1' }
  a.live.set('shep-she-20', { agent: 'claude', agent_status: 'idle', cwd: '/x', name: 'shep-she-20', pane_id: 'p1', tab_id: 't', workspace_id: 'w' })
  // no herdr here: the pane is the fake above, and a look is all that refresh would do
  a.outbox = []
  a.refresh = async () => undefined
  const typed: string[] = []
  a.panes = {
    info,
    prompt: async (_target, text) => void typed.push(`message: ${text}`),
    text: async (_pane, text) => void typed.push(`text: ${text}`),
    keys: async (_pane, keys) => void typed.push(`keys: ${keys.join(' ')}`),
    run: async (pane, text) => void typed.push(`run ${pane}: ${text}`),
  }
  return { a, key, typed }
}

const claude: ProcessInfo = { shell_pid: 100, foreground_process_group_id: 400, foreground_processes: [proc(['claude'])] }
const vim: ProcessInfo = { shell_pid: 100, foreground_process_group_id: 300, foreground_processes: [proc(['vim', 'a.ts'])] }

describe('sleep closes only a safely idle agent pane', () => {
  test('an editor, a shell, a terminal prompt or a newly working agent is never closed', async () => {
    const close = herdr.closePane
    const closed: string[] = []
    herdr.closePane = async pane => { closed.push(pane) }
    try {
      for (const foreground of [vim, shellAtPrompt()]) {
        const { a, key } = oneAgent(async () => foreground)
        try { await expect(a.sleepStop(key)).rejects.toThrow('left alone') }
        finally { a.stop() }
      }
      const { a, key } = oneAgent(async () => {
        a.live.get('shep-she-20')!.agent_status = 'working'
        return claude
      })
      try { await expect(a.sleepStop(key)).rejects.toThrow('safely idle') }
      finally { a.stop() }
      const prompt = oneAgent(async () => claude)
      prompt.a.menuUp = () => true
      try { await expect(prompt.a.sleepStop(prompt.key)).rejects.toThrow('safely idle') }
      finally { prompt.a.stop() }
      expect(closed).toEqual([])
    } finally { herdr.closePane = close }
  })

  test('sleep retains the session and record, and the whole group is rechecked after reserving a shell', async () => {
    const close = herdr.closePane, tab = herdr.createTab
    const closed: string[] = []
    let reserved = false
    const { a, key } = oneAgent(async () => claude)
    const before = JSON.stringify(a.record(key))
    herdr.closePane = async pane => {
      if (!reserved) throw new HerdrError('confirmation_required', 'linked group')
      closed.push(pane)
    }
    herdr.createTab = async () => { reserved = true; return { tab: { tab_id: 'spare-tab' }, root_pane: { pane_id: 'spare' } } }
    try {
      await expect(a.sleepStop(key, () => reserved ? 'T-2 is working' : undefined)).rejects.toThrow('T-2 is working')
      expect(closed).toEqual([])
      expect(JSON.stringify(a.record(key))).toBe(before)
      // Retry reuses the reserved shell and still closes only this agent's pane.
      await a.sleepStop(key)
      expect(closed).toEqual(['p1'])
      expect(JSON.stringify(a.record(key))).toBe(before)
    } finally { a.stop(); herdr.closePane = close; herdr.createTab = tab }
  })
})

describe('nothing is typed into a pane that is not the agent', () => {
  /** the next agent, on its own conversation: a new launch holds what waited for it (outbox.json, carried over) */
  function nextAgent(waited: { id: string; key: string; text: string; at: number }[]) {
    const b = new Agents()
    const key = 'SHE-20/Agent'
    b.records[key] = { key, name: 'shep-she-20', kind: 'claude', cwd: '/x', workspace: 'w', logs: [], started: 2, launchId: 'L2' }
    b.live.set('shep-she-20', { agent: 'claude', agent_status: 'idle', cwd: '/x', name: 'shep-she-20', pane_id: 'p1', tab_id: 't', workspace_id: 'w' })
    b.outbox = waited.map((o) => ({ ...o }))
    b.refresh = async () => undefined
    const typed: string[] = []
    b.panes = {
      info: async () => claude,
      prompt: async (_target, text) => void typed.push(`message: ${text}`),
      text: async (_pane, text) => void typed.push(`text: ${text}`),
      keys: async (_pane, keys) => void typed.push(`keys: ${keys.join(' ')}`),
      run: async (pane, text) => void typed.push(`run ${pane}: ${text}`),
    }
    return { b, key, typed }
  }

  test('a message to an agent whose pane shows a shell is not typed, and waits for the next agent', async () => {
    const { a, key, typed } = oneAgent(async () => shellAtPrompt())
    const sent = await a.send(key, 'Rename it to boards.')
    expect(typed).toEqual([])
    expect(sent).toMatchObject({ waiting: true, waitsFor: 'start' })
    const waited = a.waiting(key)
    expect(waited.map((o) => o.text)).toEqual(['Rename it to boards.'])
    // it waits for the pane; after holdFor without one it is given back to the screen, with Retry
    expect(waited[0].awaitsAgent).toBe(true)
    // the next launch: what waited is read before what the launch itself tells it, after the instructions a CLI takes
    // no flag for, and it keeps its own bubble
    expect(launchOpening('<instructions>', waited, 'Carrying on.').map((o) => (typeof o === 'string' ? o : o.text))).toEqual([
      '<instructions>',
      'Rename it to boards.',
      'Carrying on.',
    ])
    const next = nextAgent(waited)
    await next.b.deliver(next.key)
    expect(next.typed).toEqual(['message: Rename it to boards.'])
  }, 20_000)

  test('words meant for the agent are held, the next run gets them; a keypress is refused', async () => {
    const { a, key, typed } = oneAgent(async () => shellAtPrompt())
    expect(await a.text(key, 'boards', 'hold')).toBe('held')
    expect(typed).toEqual([])
    expect(a.waiting(key).map((o) => o.text)).toEqual(['boards'])
    await expect(a.keys(key, ['1'])).rejects.toThrow("SHE-20/Agent's terminal is at a shell, not the agent.")
    expect(typed).toEqual([])
    const next = nextAgent(a.waiting(key))
    await next.b.deliver(next.key)
    expect(next.typed).toEqual(['message: boards'])
  }, 20_000)

  test("another program in the pane is refused, and the words say which one, not the agent", async () => {
    const { a, key, typed } = oneAgent(async () => vim)
    await expect(a.text(key, 'hello', 'refuse')).rejects.toThrow("SHE-20/Agent's terminal is running vim, not the agent.")
    await expect(a.keys(key, ['1'])).rejects.toThrow('running vim, not the agent')
    await expect(a.send(key, 'hello', { cid: 'c1' })).rejects.toThrow('running vim, not the agent')
    expect(typed).toEqual([])
  })

  test('out of reach, herdr did not say: the message is refused, not typed blind', async () => {
    const { a, key, typed } = oneAgent(async () => {
      throw new Error('pane.process_info: no such socket')
    })
    a.reachable = false
    a.lastReach = 0
    await expect(a.send(key, 'hello', { cid: 'c1' })).rejects.toThrow("didn't say what runs in it")
    expect(typed).toEqual([])
  })

  test('a pane herdr answers about and no longer has is gone: what you sent waits for the next agent', async () => {
    const { a, key, typed } = oneAgent(async () => {
      throw new Error('pane.process_info: no such pane')
    })
    expect(await a.send(key, 'hello')).toMatchObject({ waiting: true, waitsFor: 'start' })
    expect(typed).toEqual([])
    expect(a.waiting(key)[0]).toMatchObject({ text: 'hello', awaitsAgent: true })
  })

  test('what waited for an agent whose pane lost it goes in once it is back, however long it waited', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.outbox = [{ id: 'waited', key, cid: 'w1', text: 'Rename it to boards.', at: Date.now() - a.holdFor - 60_000, awaitsAgent: true }]
    // the pane holds the agent again: the next sweep sees that and it goes in, not skipped as stuck for good
    for (let i = 0; i < 50 && !typed.length; i++) {
      a.checkStranded()
      await Bun.sleep(20)
    }
    expect(typed).toEqual(['message: Rename it to boards.'])
    expect(a.waiting(key)).toHaveLength(0)
  })

  test('an old answer kept for an absent agent never makes your new message fail on its behalf', async () => {
    const { a, key } = oneAgent(async () => shellAtPrompt())
    a.outbox = [
      { id: 'old', key, text: 'the answer typed on a card', at: Date.now() - a.holdFor - 60_000, awaitsAgent: true },
      { id: 'new', key, cid: 'c2', text: 'Ship it', at: Date.now(), awaitsAgent: true },
    ]
    for (let i = 0; i < 5; i++) {
      a.checkStranded()
      await Bun.sleep(20)
    }
    // its own ten minutes are not up: it keeps waiting, and is not reported as not sent for the old one's sake
    expect(a.waiting(key).map((o) => o.id)).toEqual(['old', 'new'])
    expect(a.failedLately(key)).toEqual([])
  })

  test('what the sweep gives back while a menu is being read is not typed after all', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.status = (() => 'blocked') as typeof a.status
    // a moment short of the bound when it is picked up
    a.outbox = [{ id: 'soon', key, cid: 'c1', text: 'Ship it', at: Date.now() - a.holdFor + 5 }]
    let read!: () => void
    a.beforeInput = () => new Promise<void>((r) => (read = r))
    const p = a.deliver(key)
    await Bun.sleep(20)
    // the ten minutes pass while the menu is read, and the sweep gives it back
    a.checkStranded(Date.now())
    expect(a.waiting(key)).toHaveLength(0)
    // the menu cleared as the read came back: still nothing is typed, so it is not given back and typed as well
    a.status = (() => 'idle') as typeof a.status
    read()
    await p
    expect(typed).toEqual([])
  })

  test('what waits for a pane has no short deadline, and is given back after holdFor rather than held forever', async () => {
    const { a, key } = oneAgent(async () => shellAtPrompt())
    a.unreadyFor = 0
    await a.send(key, 'still here', { cid: 'c12' })
    await a.deliver(key)
    a.checkStranded(Date.now())
    expect(a.waiting(key).some((o) => o.cid === 'c12')).toBe(true)
    expect(a.failedLately(key)).toEqual([])
    // ten minutes on: given back, its words kept for Retry, and never typed into that shell (the pane is read first)
    a.holdFor = 0
    for (let i = 0; i < 50 && a.waiting(key).length; i++) {
      a.checkStranded()
      await Bun.sleep(20)
    }
    expect(a.waiting(key).some((o) => o.cid === 'c12')).toBe(false)
    expect(a.failedLately(key)).toEqual([{ cid: 'c12', error: 'Waited too long for the agent. Retry sends it now.' }])
  })

  test('a tell meant for an agent whose pane runs another program is refused, not queued for later', async () => {
    const { a, key } = oneAgent(async () => vim)
    await expect(a.send(key, hidden('SHE-9 is ready.', 'news'))).rejects.toThrow('running vim, not the agent')
    expect(a.waiting(key)).toEqual([])
  })

  test('as before, an agent in its pane takes what is meant for it', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    expect(await a.text(key, 'hello', 'refuse')).toBe('typed')
    await a.keys(key, ['1'])
    await a.send(key, 'and this')
    expect(typed).toEqual(['text: hello', 'keys: 1', 'message: and this'])
  })

  test("the app's own terminal types blind: a human drives the pane and sees what it holds", async () => {
    const { a, key, typed } = oneAgent(async () => shellAtPrompt())
    await a.typeText(key, 'ls')
    await a.typeKeys(key, ['enter'])
    expect(typed).toEqual(['text: ls', 'keys: enter'])
  })
})

// A task's agent starts with its brief as the first thing it reads. herdr keeps an agent it started "launch pending"
// until it has seen it ready, and refuses to prompt it (agent_not_ready) while its pane holds it and it takes typed
// input: waiting that out left task agents with an empty session for minutes (SHEP-2). The brief is typed into the pane
// itself once herdr has refused for a full minute while its own status says the agent is idle, and a launch that is
// replaced before it goes in cannot lose it.
describe('a launch’s brief reaches the agent even when herdr will not prompt it yet', () => {
  const brief = 'Deliver launch briefs\n\nFix lost task briefs at launch: diagnose empty agent sessions.'

  /** what herdr answers while it still counts the agent as starting, though the pane holds it */
  const notReady = () => {
    throw new HerdrError('agent_not_ready', 'agent shep-she-20 is not ready')
  }

  test('once refused for longer than a CLI takes to start, the words go in as typed input, once only', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.panes.prompt = async () => notReady()
    a.paneFallbackFor = 0
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    await a.deliver(key)
    expect(typed).toEqual([`run p1: ${brief}`])
    expect(a.waiting(key)).toEqual([])
    // it went in once: nothing types it again
    await a.deliver(key)
    expect(typed).toEqual([`run p1: ${brief}`])
  })

  test('not during a CLI’s startup: the first minute is waited out', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.panes.prompt = async () => notReady()
    expect(a.paneFallbackFor).toBe(60_000)
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    await a.deliver(key)
    expect(typed).toEqual([])
    expect(a.waiting(key).map((o) => o.text)).toEqual([brief])
  })

  test('never into another program holding the pane, however long herdr refuses', async () => {
    const { a, key, typed } = oneAgent(async () => vim)
    a.panes.prompt = async () => notReady()
    a.paneFallbackFor = 0
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    // the words are refused, as any message to a pane running an editor is: what matters is that nothing is typed
    await a.deliver(key)
    expect(typed).toEqual([])
  })

  test('an agent mid-turn is left alone: the pane is not a way around what herdr holds', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.live.set('shep-she-20', { agent: 'claude', agent_status: 'working', cwd: '/x', name: 'shep-she-20', pane_id: 'p1', tab_id: 't', workspace_id: 'w' })
    a.panes.prompt = async () => notReady()
    a.paneFallbackFor = 0
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    await a.deliver(key)
    expect(typed).toEqual([])
    expect(a.waiting(key).map((o) => o.text)).toEqual([brief])
  })

  test('an agent herdr calls working while its log shows no turn open takes the words', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.live.set('shep-she-20', { agent: 'claude', agent_status: 'working', cwd: '/x', name: 'shep-she-20', pane_id: 'p1', tab_id: 't', workspace_id: 'w' })
    // herdr calls a CLI working for as long as it runs where it reports no state: its own log says the turn is over
    a.turnOver = () => true
    a.panes.prompt = async () => notReady()
    a.paneFallbackFor = 0
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    await a.deliver(key)
    expect(typed).toEqual([`run p1: ${brief}`])
    expect(a.waiting(key)).toEqual([])
  })

  test('a working agent whose log still shows its turn open is left alone', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.live.set('shep-she-20', { agent: 'claude', agent_status: 'working', cwd: '/x', name: 'shep-she-20', pane_id: 'p1', tab_id: 't', workspace_id: 'w' })
    a.turnOver = () => false
    a.panes.prompt = async () => notReady()
    a.paneFallbackFor = 0
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    await a.deliver(key)
    expect(typed).toEqual([])
    expect(a.waiting(key).map((o) => o.text)).toEqual([brief])
  })

  test('the pane it types into is the one it just checked, even when the agent moves meanwhile', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.panes.prompt = async () => {
      // herdr's refusal, and the agent is in another pane by the time the words are typed
      a.live.set('shep-she-20', { agent: 'claude', agent_status: 'idle', cwd: '/x', name: 'shep-she-20', pane_id: 'p2', tab_id: 't', workspace_id: 'w' })
      throw new HerdrError('agent_not_ready', 'agent shep-she-20 is not ready')
    }
    a.paneFallbackFor = 0
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    await a.deliver(key)
    expect(typed).toEqual([`run p2: ${brief}`])
  })

  test('an agent that starts working while its pane is read is left for the next look', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.panes.prompt = async () => notReady()
    let looks = 0
    a.panes.info = async (_pane) => {
      // the pane is read as an idle agent's, and a turn starts before the look comes back
      if (++looks > 1) a.live.set('shep-she-20', { agent: 'claude', agent_status: 'working', cwd: '/x', name: 'shep-she-20', pane_id: 'p1', tab_id: 't', workspace_id: 'w' })
      return claude
    }
    a.paneFallbackFor = 0
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    await a.deliver(key)
    expect(typed).toEqual([])
    expect(a.waiting(key).map((o) => o.text)).toEqual([brief])
  })

  test('an input herdr refused before queueing it typed nothing: the words wait', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.panes.prompt = async () => notReady()
    a.panes.run = async (pane, text) => {
      typed.push(`run ${pane}: ${text}`)
      throw new HerdrError('pane_send_failed', 'input queue is full')
    }
    a.paneFallbackFor = 0
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    await a.deliver(key)
    expect(a.waiting(key).map((o) => o.text)).toEqual([brief])
    expect(a.sentLately(key)).toEqual([])
  })

  test('a connection that broke after the words were sent counts as gone in, never typed twice', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.panes.prompt = async () => notReady()
    a.panes.run = async (pane, text) => {
      typed.push(`run ${pane}: ${text}`)
      throw new HerdrError('lost', 'the connection to herdr broke during pane.send_input')
    }
    a.paneFallbackFor = 0
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    await a.deliver(key)
    expect(a.waiting(key)).toEqual([])
    await a.deliver(key)
    expect(typed).toEqual([`run p1: ${brief}`])
  })

  test('an agent that moves while its pane is being read is left for the next look', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.panes.prompt = async () => notReady()
    let looks = 0
    a.panes.info = async (_pane) => {
      // the pane is read as the agent's, and the agent is somewhere else by the time the look comes back
      if (++looks > 1) a.live.set('shep-she-20', { agent: 'claude', agent_status: 'idle', cwd: '/x', name: 'shep-she-20', pane_id: 'p2', tab_id: 't', workspace_id: 'w' })
      return claude
    }
    a.paneFallbackFor = 0
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    await a.deliver(key)
    expect(typed).toEqual([])
    expect(a.waiting(key).map((o) => o.text)).toEqual([brief])
  })

  test('an answer lost after herdr took the words is never typed a second time', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.panes.prompt = async () => notReady()
    a.panes.run = async (pane, text) => {
      typed.push(`run ${pane}: ${text}`)
      // admitted, and the answer never comes back
      throw new HerdrError('closed', 'herdr closed the connection during pane.send_input')
    }
    a.paneFallbackFor = 0
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    await a.deliver(key)
    expect(a.waiting(key)).toEqual([])
    // and it is not typed again: saying the brief twice is worse than a dropped answer
    await a.deliver(key)
    expect(typed).toEqual([`run p1: ${brief}`])
  })

  test('a request that never reached herdr typed nothing: the words wait, and go in later', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.panes.prompt = async () => notReady()
    a.panes.run = async (pane, text) => {
      typed.push(`run ${pane}: ${text}`)
      throw new HerdrError('unreachable', "herdr isn't answering")
    }
    a.paneFallbackFor = 0
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    await a.deliver(key)
    // nothing was taken, so it is not counted as gone in
    expect(a.waiting(key).map((o) => o.text)).toEqual([brief])
    expect(a.sentLately(key)).toEqual([])
  })

  test('a pane that was not there took nothing: the words wait, and a later pane gets them once', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.panes.prompt = async () => notReady()
    a.panes.run = async (pane, text) => {
      typed.push(`run ${pane}: ${text}`)
      throw new HerdrError('pane_not_found', 'pane not found')
    }
    a.paneFallbackFor = 0
    a.outbox = [{ id: 'brief', key, text: brief, at: Date.now() }]
    await a.deliver(key)
    expect(a.waiting(key).map((o) => o.text)).toEqual([brief])
    // the pane is back and herdr still refuses: the words are typed there, once
    a.panes.run = async (pane, text) => void typed.push(`run ${pane}: ${text}`)
    await a.deliver(key)
    expect(a.waiting(key)).toEqual([])
    expect(typed).toEqual([`run p1: ${brief}`, `run p1: ${brief}`])
  })

  test('a brief a replaced launch never typed in is not lost, while its instructions stay with that launch', async () => {
    const { a, key, typed } = oneAgent(async () => claude)
    a.records[key].launchId = 'L2'
    a.outbox = [
      { id: 'old-instructions', key, launchId: 'L1', text: '<shepherdr>private instructions</shepherdr>', at: Date.now() },
      { id: 'brief', key, text: brief, at: Date.now() },
    ]
    await a.deliver(key)
    expect(typed).toEqual([`message: ${brief}`])
    expect(a.waiting(key)).toEqual([])
  })

  test('what a launch queues: its instructions for this launch, the human’s words for the chat', () => {
    const held = { id: 'h', key: 'SHE-20/Agent', text: 'Rename it to boards.', at: 1, awaitsAgent: true }
    const items = launchItems(launchOpening('<instructions>', [held], brief), 'L1', 'SHE-20/Agent', brief, 5)
    expect(items.map((o) => [o.text, o.launchId, o.awaitsAgent])).toEqual([
      ['<instructions>', 'L1', undefined],
      ['Rename it to boards.', undefined, undefined],
      [brief, undefined, undefined],
    ])
    // a later launch says its own instructions, and never replays an earlier launch's
    expect(launchItems(['<instructions>'], 'L2', 'SHE-20/Agent').map((o) => o.launchId)).toEqual(['L2'])
    // no launch's own words (an empty note) leaves the instructions with the launch they belong to
    expect(launchItems(launchOpening('<instructions>', [], ''), 'L3', 'SHE-20/Agent', '').map((o) => [o.text, o.launchId])).toEqual([['<instructions>', 'L3']])
  })
})
