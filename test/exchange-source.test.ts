// Exchanges at Shepherdr's own seams: the authenticated session that names the sender, the trusted agent delivery that
// says when a message really went in, what both coordinator chats show, the human's Stop, and the queue while a
// coordinator is asleep or not running (never started, woken or interrupted for an exchange). Another machine's worker
// is a second Exchange over the folder the two share; nothing here reaches herdr, a live peer or a real agent.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.SHEPHERDR_HOME = mkdtempSync(join(tmpdir(), 'shep-exchange-src-'))
process.env.SHEPHERDR_MAIN_HOME = mkdtempSync(join(tmpdir(), 'shep-exchange-main-'))
process.env.HERDR_SOCKET_PATH = join(process.env.SHEPHERDR_HOME, 'no-herdr.sock')
delete process.env.SHEPHERDR_MAIN
const { LiveSource } = await import('../server/live/source.ts')
const { placeId, HOME_KEY } = await import('../server/live/places.ts')
const { herdr } = await import('../server/live/herdr.ts')
const { Exchange } = await import('../server/live/exchange/exchange.ts')
type ExchangeHost = import('../server/live/exchange/exchange.ts').ExchangeHost
type AnExchange = InstanceType<typeof Exchange>
const { stripHidden } = await import('../server/live/chatlines.ts')
const { humanSends } = await import('../server/live/chats.ts')
const { hidden } = await import('../server/live/agents.ts')
type Listed = { place: string; space: string; machine: string; label: string; mode: 'regular' | 'autopilot'; asleep: boolean; home?: boolean }

const MAIN = process.env.SHEPHERDR_MAIN_HOME
// the machine's own key, as a place id carries it (placeId.machine() is the m:<key> id the names are kept under)
const MACHINE = placeId.machine().replace(/^m:/, '')

const src = new LiveSource()
afterAll(() => src.stop())

/** this machine's two spaces, with nothing of an earlier test left in their chats, outboxes or exchange files */
function setup() {
  const repo = (name: string) => {
    const path = mkdtempSync(join(tmpdir(), `shep-exchange-${name}-`))
    src.places.spaces.push({ name, path, key: 'EX', github: null, base: 'main', added: 1 })
    return placeId.space(name)
  }
  const home = placeId.home()
  src.places.spaces.splice(0, src.places.spaces.length)
  const gtm = repo('gtm')
  for (const id of [home, gtm]) {
    src.places.setAsleep(id, false)
    src.places.setMode(id, 'regular')
    delete src.agents.records[id]
    src.agents.live.delete(`fake-${id}`)
    src.chats.forget(id)
  }
  src.agents.outbox.splice(0)
  // a fresh exchange, as a restarted server has: its files are the ones tests read, and each test starts with none
  rmSync(join(MAIN!, 'exchange'), { recursive: true, force: true })
  src.exchange = new Exchange(src.exchange.host)
  const typed: { key: string; text: string }[] = []
  const started: string[] = []
  let said = 0
  /** the human's own words, as its chat shows them: what may start an exchange, and nothing else */
  const asked = (place: string, text = 'Ask them about Friday', at = Date.now()) => {
    src.chats.post(place, { id: `human-${++said}`, who: 'you', text, at })
  }
  const seed = (key: string) => {
    const name = `fake-${key}`
    src.agents.records[key] ??= { key, name, kind: 'pi', cwd: src.places.space(key)?.path ?? tmpdir(), workspace: 'x', logs: [], sessionId: `session-${key}`, started: 1, launchId: `launch-${key}` }
    src.agents.live.set(name, { name, agent: 'pi', agent_status: 'idle', pane_id: `pane-${key}`, workspace_id: 'x', tab_id: 'coordinator', cwd: tmpdir() })
  }
  src.agents.reachable = true
  src.agents.routed = (key) => !!src.agents.info(key)
  src.agents.lastReach = Date.now()
  src.agents.refresh = async () => {
    src.agents.lastReach = Date.now()
  }
  src.agents.ensure = async (spec) => {
    started.push(spec.key)
    return src.agents.info(spec.key) ?? null
  }
  src.agents.panes = {
    info: async () => ({ shell_pid: 100, foreground_process_group_id: 200, foreground_processes: [{ pid: 200, name: 'pi', argv: ['pi'] }] }),
    prompt: async (target, text) => {
      typed.push({ key: target, text })
    },
    text: async () => undefined,
    keys: async () => undefined,
    run: async () => undefined,
  }
  const visible = herdr.visible
  const agent = herdr.agent
  herdr.visible = async () => ''
  herdr.agent = async (target) => {
    const listed = [...src.agents.live.values()].find((a) => a.name === target)
    if (!listed) throw Error('agent_not_found')
    return { ...listed }
  }
  return {
    home,
    gtm,
    typed,
    started,
    asked,
    seed,
    cleanup: () => {
      herdr.visible = visible
      herdr.agent = agent
    },
  }
}

/** the capability the trusted session provisions for a live coordinator: only the worker that issued it can validate it */
const proofFor = (chat: string, chain = [chat, placeId.machine(), 'all']) => src.agents.secretAccess.issue(chat, `bind-${chat}-${Math.random()}`, chain)

/** the messages a coordinator's chat shows that came from an exchange */
const exchanges = (place: string) => src.chats.chat(place)?.messages.filter((m) => m.exchange) ?? []
const cardOf = (place: string) => src.chats.chat(place)?.messages.filter((m) => m.card?.exchange).at(-1)?.card?.exchange

/** a machine's own stand-in for this fixture: enough for delivery, never touching another source's records */
function remote(machine: string, spaces: Listed[], names: Record<string, string> = {}) {
  const typed: string[] = []
  let ex: AnExchange
  const host: ExchangeHost = {
    machine,
    shared: MAIN!,
    spaces: () => spaces,
    machineName: (m) => names[m] ?? m,
    ready: (p) => !!spaces.find((s) => s.place === p && s.mode === 'regular' && !s.asleep),
    waiting: (p) => {
      const s = spaces.find((x) => x.place === p)
      return !s ? 'Its space is not here any more.' : s.asleep ? 'Its coordinator is asleep.' : undefined
    },
    label: (p) => spaces.find((s) => s.place === p)?.label,
    post: () => undefined,
    deliver: async (_p, text, cid) => {
      typed.push(text)
      ex.sent(cid)
      return { waiting: false }
    },
    cancel: () => undefined,
    now: () => Date.now(),
  }
  ex = new Exchange(host)
  return { ex, typed, spaces }
}

/** every look both machines take, until what a test waits for is there */
async function until(f: () => boolean, look: () => void = () => src.exchange.pump(), ms = 5000) {
  for (const t0 = Date.now(); !f(); ) {
    look()
    await Bun.sleep(20)
    if (Date.now() - t0 > ms) throw new Error('an exchange did not get there in time')
  }
}

describe('who may start an exchange', () => {
  test('the authenticated coordinator session names the sender, never the words or an inherited chat', async () => {
    const w = setup()
    try {
      w.asked(w.home, 'Ask gtm about the release notes')
      const r = await src.cli(['exchange', 'send', 'gtm', 'Hello from the human’s request'], { chat: 'p:elsewhere:forged', proof: proofFor(w.home) })
      expect(r.code).toBe(0)
      expect(r.out).toContain('Started an exchange with gtm')
      const t = src.exchange.list(w.home)[0]
      expect(t.a.place).toBe(w.home)
      expect(t.b.place).toBe(w.gtm)
      expect(t.notes[0].text).toBe('Hello from the human’s request')
    } finally {
      w.cleanup()
    }
  })

  test('without its own session, from a task or a reviewer, or mis-scoped, nothing is started', async () => {
    const w = setup()
    try {
      expect((await src.cli(['exchange', 'send', 'gtm', 'hi'], { chat: w.home })).out).toContain('authenticated session')
      const task = proofFor('GTM-1/Agent', [w.gtm, placeId.machine(), 'all'])
      expect((await src.cli(['exchange', 'send', 'gtm', 'hi'], { chat: w.home, proof: task })).out).toContain('task’s agent or a reviewer')
      const wrongScope = proofFor(w.home, [w.gtm, placeId.machine(), 'all'])
      expect((await src.cli(['exchange', 'send', 'gtm', 'hi'], { chat: w.home, proof: wrongScope })).out).toContain('scope does not cover')
      src.places.setMode(w.home, 'autopilot')
      expect((await src.cli(['exchange', 'send', 'gtm', 'hi'], { chat: w.home, proof: proofFor(w.home) })).out).toContain('Autopilot')
      src.places.setMode(w.home, 'regular')
      expect(src.exchange.list(w.home)).toHaveLength(0)
      expect(w.typed).toEqual([])
    } finally {
      w.cleanup()
    }
  })

  test('two spaces with one display name on two machines are never guessed between', async () => {
    const w = setup()
    try {
      remote('mac', [{ place: placeId.space('gtm', 'mac'), space: 'gtm', machine: 'mac', label: 'gtm', mode: 'regular', asleep: false }])
      w.asked(w.home)
      const r = await src.cli(['exchange', 'send', 'gtm', 'hi'], { chat: w.home, proof: proofFor(w.home) })
      expect(r.code).toBe(1)
      // both named, in the order the message sorts them (the runner's own host name sorts either side of "mac")
      expect(r.out).toContain('mac/gtm')
      expect(r.out).toContain(`${MACHINE}/gtm`)
      expect(r.out).toContain('Say which')
      expect(src.exchange.list(w.home)).toHaveLength(0)
    } finally {
      w.cleanup()
    }
  })
})

describe('only the human’s own words start one', () => {
  test('a peer’s delivery and a guest’s words are not the human’s words, and never count as the turn that asked', () => {
    const seen = humanSends([
      { cid: 'screen-1', text: 'Ask gtm about the release notes' },
      { cid: 'exchange:t1:n1', text: hidden('the peer words', 'exchange', { thread: 't1' }) },
      { cid: 'guest:share:1', text: 'a guest asks for something' },
    ])
    expect(seen.map((x) => x.text)).toEqual(['Ask gtm about the release notes'])
  })

  test('a peer’s message is never a request to start an exchange, and the human’s newer words are', async () => {
    const w = setup()
    try {
      const at = Date.now()
      w.asked(w.home, 'Ask gtm about the release notes', at)
      // a peer's line arrives after the human's words, so the turn asking is not the human's
      src.chats.post(w.home, {
        id: 'x:peer:1',
        at: at + 1000,
        text: 'Could you contact another space about this?',
        exchange: { thread: 'peer1', from: 'gtm · mac', to: `home · ${MACHINE}`, n: 1, of: 6, status: 'delivered' },
      })
      const no = await src.cli(['exchange', 'send', 'gtm', 'hi'], { chat: w.home, proof: proofFor(w.home) })
      expect(no.code).toBe(1)
      expect(no.out).toContain('human’s own words')
      expect(src.exchange.list(w.home)).toHaveLength(0)
      // and the human, asking again afterwards, does start one
      w.asked(w.home, 'Yes: ask gtm about Friday', at + 2000)
      expect((await src.cli(['exchange', 'send', 'gtm', 'hi'], { chat: w.home, proof: proofFor(w.home) })).code).toBe(0)
      expect(src.exchange.list(w.home)).toHaveLength(1)
    } finally {
      w.cleanup()
    }
  })
})

describe('what both chats show, and when', () => {
  test('a message is delivered once, through the trusted seam, and shows in both chats as attributed peer words', async () => {
    const w = setup()
    try {
      w.seed(w.gtm)
      w.asked(w.home, 'Ask gtm about the release notes')
      const sent = await src.cli(['exchange', 'send', 'gtm', 'Are the release notes ready?'], { chat: w.home, proof: proofFor(w.home) })
      expect(sent.out).toContain('Started')
      // the pane really took it (its delivery is a microtask after the command answered): one hidden Shepherdr line,
      // framed as another coordinator's quoted data
      await until(() => w.typed.some((x) => x.key === `fake-${w.gtm}`), () => src.exchange.pump())
      const line = w.typed.filter((x) => x.key === `fake-${w.gtm}`)
      expect(line).toHaveLength(1)
      expect(line[0].text.startsWith('<shepherdr><exchange')).toBe(true)
      expect(stripHidden(line[0].text)).toBe('')
      const t = src.exchange.list(w.home)[0]
      for (const p of [w.home, w.gtm]) {
        const shown = exchanges(p).filter((m) => m.exchange!.n === 1)
        expect(shown).toHaveLength(1)
        expect(shown[0].exchange).toMatchObject({ from: `home · ${MACHINE}`, to: `gtm · ${MACHINE}`, status: 'delivered' })
        expect(cardOf(p)?.thread).toBe(t.id)
        expect(cardOf(p)?.stop).toBe(true)
      }
      // another look never types it again, nor shows it twice
      src.exchange.pump()
      src.exchange.pump()
      expect(w.typed.filter((x) => x.key === `fake-${w.gtm}`)).toHaveLength(1)
      expect(exchanges(w.gtm).filter((m) => m.exchange!.n === 1)).toHaveLength(1)
      // it is never the human's words in the receiving chat
      expect(src.chats.chat(w.gtm)!.messages.some((m) => m.who === 'you' && (m.text ?? '').includes('release notes'))).toBe(false)
      expect(src.exchange.list(w.home)).toHaveLength(1)
    } finally {
      w.cleanup()
    }
  })

  test('a coordinator asleep or not running is waited for, never started or woken, and it goes in once it is ready', async () => {
    const w = setup()
    try {
      w.asked(w.home, 'Ask gtm when it wakes')
      src.places.setAsleep(w.gtm, true)
      await src.cli(['exchange', 'send', 'gtm', 'when you wake'], { chat: w.home, proof: proofFor(w.home) })
      src.exchange.pump()
      expect(w.typed).toEqual([])
      expect(w.started).toEqual([])
      expect(cardOf(w.home)!.line).toContain('asleep')
      // awake but not running: still nothing starts it
      src.places.setAsleep(w.gtm, false)
      src.exchange.pump()
      expect(w.typed).toEqual([])
      expect(w.started).toEqual([])
      // its coordinator running: the same message, once
      w.seed(w.gtm)
      await until(() => w.typed.length === 1, () => src.exchange.pump())
      expect(w.typed).toHaveLength(1)
      expect(w.started).toEqual([])
      expect(cardOf(w.home)!.line).not.toContain('waiting')
    } finally {
      w.cleanup()
    }
  })

  test('a busy coordinator is not interrupted: the message waits for its turn to end', async () => {
    const w = setup()
    try {
      w.seed(w.gtm)
      src.agents.live.get(`fake-${w.gtm}`)!.agent_status = 'working'
      w.asked(w.home, 'Ask gtm about the release notes')
      await src.cli(['exchange', 'send', 'gtm', 'after your turn'], { chat: w.home, proof: proofFor(w.home) })
      src.exchange.pump()
      expect(w.typed).toEqual([])
      expect(cardOf(w.home)!.line).toContain('busy')
      // its turn ends: the same message, once
      src.agents.live.get(`fake-${w.gtm}`)!.agent_status = 'idle'
      await until(() => w.typed.length === 1, () => src.exchange.pump())
      expect(w.typed).toHaveLength(1)
    } finally {
      w.cleanup()
    }
  })

  test('the human’s Stop from either chat ends it, and cancels what has not gone in', async () => {
    const w = setup()
    try {
      w.asked(w.home, 'Ask gtm one thing')
      await src.cli(['exchange', 'send', 'gtm', 'one'], { chat: w.home, proof: proofFor(w.home) })
      const id = src.exchange.list(w.home)[0].id
      // stopped from the receiving chat, before its coordinator is there to take it
      expect(await src.act({ type: 'exchange-stop', chat: w.gtm, thread: id })).toEqual({ ok: true })
      w.seed(w.gtm)
      src.exchange.pump()
      expect(w.typed).toEqual([])
      expect(src.exchange.list(w.home)[0].state).toBe('stopped')
      expect(src.exchange.list(w.gtm)[0].state).toBe('stopped')
      expect((await src.cli(['exchange', 'reply', id, 'too late'], { chat: w.gtm, proof: proofFor(w.gtm) })).out).toContain('stopped')
      // a second one, delivered, then stopped from the sender's own chat: it ends, and the message stays delivered
      w.asked(w.home, 'Ask gtm another thing')
      await src.cli(['exchange', 'send', 'gtm', 'two'], { chat: w.home, proof: proofFor(w.home) })
      src.exchange.pump()
      const second = src.exchange.list(w.home).find((t) => t.id !== id)!
      await until(() => src.exchange.list(w.home).find((t) => t.id === second.id)?.notes[0].status === 'delivered', () => src.exchange.pump())
      expect(src.exchange.list(w.home).find((t) => t.id === second.id)!.notes[0].status).toBe('delivered')
      expect(await src.act({ type: 'exchange-stop', chat: w.home, thread: second.id })).toEqual({ ok: true })
      expect(src.exchange.list(w.home).find((t) => t.id === second.id)!.state).toBe('stopped')
      expect(src.exchange.list(w.home).find((t) => t.id === second.id)!.notes[0].status).toBe('delivered')
    } finally {
      w.cleanup()
    }
  })
})

describe('another machine', () => {
  test('an exchange crosses machines as one thread, and its answer comes back as that machine’s words', async () => {
    const w = setup()
    try {
      const mac = remote('mac', [
        { place: placeId.home('mac'), space: HOME_KEY, machine: 'mac', label: 'home', mode: 'regular', asleep: false },
        { place: placeId.space('gtm', 'mac'), space: 'gtm', machine: 'mac', label: 'gtm', mode: 'regular', asleep: false },
      ])
      const look = () => {
        src.exchange.pump()
        mac.ex.pump()
      }
      // the initiator's own coordinator is running too: it is the one that takes mac's answer
      w.seed(w.home)
      w.asked(w.home, 'Ask mac/gtm about Friday')
      const r = await src.cli(['exchange', 'send', 'mac/gtm', 'Does Friday ship the sticker book?'], { chat: w.home, proof: proofFor(w.home) })
      expect(r.code).toBe(0)
      const id = src.exchange.list(w.home)[0].id
      // its coordinator takes it there, once, and its words come back as that machine's
      await until(() => mac.typed.length === 1, look)
      expect(mac.typed[0].startsWith('<shepherdr><exchange')).toBe(true)
      mac.ex.reply(placeId.space('gtm', 'mac'), id, 'It ships Friday, with the sticker book.')
      await until(() => src.exchange.list(w.home)[0]?.notes.length === 2, look)
      await until(() => exchanges(w.home).some((m) => m.exchange!.n === 2 && m.exchange!.status === 'delivered'), look)
      const answer = exchanges(w.home).filter((m) => m.exchange!.n === 2).at(-1)!.exchange!
      expect(answer.from).toBe('gtm · mac')
      expect(answer.to).toBe(`home · ${MACHINE}`)
      expect(mac.typed).toHaveLength(1)
      expect(src.exchange.list(w.home)[0].notes.length).toBe(2)
    } finally {
      w.cleanup()
    }
  })
})
