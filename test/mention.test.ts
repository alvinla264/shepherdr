// Picking a task agent in a repository space's message box: the pairs its machine offers come from the same catalog the
// restart sheet and `shepherdr task add` use, nothing starts from picking one, and Send hands the human's words and the
// exact pair to its coordinator once, as its task add flags. A pick that no longer fits is refused there, never swapped
// for another.
import { afterAll, describe, expect, test } from 'bun:test'
import { execSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TaskAgentChoice } from '../shared/types.ts'

process.env.SHEPHERDR_HOME = mkdtempSync(join(tmpdir(), 'shep-mention-'))
process.env.HERDR_SOCKET_PATH = join(process.env.SHEPHERDR_HOME, 'no-herdr.sock')
delete process.env.SHEPHERDR_MAIN
const { LiveSource } = await import('../server/live/source.ts')
const { placeId } = await import('../server/live/places.ts')
const { stripHidden } = await import('../server/live/agents.ts')
const { setModels, setPending, TABLE } = await import('../server/live/models.ts')
const { parseMentionIn, line } = await import('../server/live/chatlines.ts')
const { Worktrees } = await import('../server/live/engine/worktrees.ts')
const { fakeHerdr } = await import('./fake-herdr.ts')

const src = new LiveSource()
// herdr makes task worktrees: a stand-in on real git; no terminal opens for their agents (no herdr is there)
const fake = fakeHerdr()
fake.h.createTab = async () => {
  throw new Error('herdr is not here')
}
Object.assign(src.engine, { wt: new Worktrees(fake.h as never) })
afterAll(() => src.stop())

/** a repository space, as a folder of its own */
async function space(name: string) {
  const dir = mkdtempSync(join(tmpdir(), 'shep-mention-repo-'))
  execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
  const p = await src.places.add(dir, name)
  return { dir, place: placeId.space(p.name) }
}

/** the agent's state for a while, as herdr would say it: what you send waits, and the test can read what it was */
async function as<T>(st: string, fn: () => Promise<T>): Promise<T> {
  const status = src.agents.status
  src.agents.status = () => st as ReturnType<typeof status>
  try {
    return await fn()
  } finally {
    src.agents.status = status
  }
}

/** what went in for a chat, waiting to be typed */
const waiting = (place: string) =>
  src.agents.waiting(place).map((o) => ({ cid: o.cid, text: o.text }))
const forget = (place: string) => (src.agents.outbox = src.agents.outbox.filter((o) => o.key !== place))

describe('the task agents a coordinator chat offers', () => {
  test("pairs come from this machine's catalog, and only a regular repository space asks for them", async () => {
    const installed = src.engine.installed
    src.engine.installed = () => true
    try {
      const { place } = await space('offer')
      const r = (await src.act({ type: 'agent-choices', chat: place })) as { ok: boolean; choices: TaskAgentChoice[] }
      expect(r.ok).toBe(true)
      // one pair per model the CLI lists, as the restart sheet and task add take them
      expect(r.choices.filter((c) => c.agent === 'codex').map((c) => c.model)).toEqual(TABLE.codex!.models.map((m) => m.id))
      expect(r.choices.filter((c) => c.agent === 'claude')).toHaveLength(TABLE.claude!.models.length)
      // the pair shows the CLI and the model's own name, and a model with a provider names it
      expect(r.choices.find((c) => c.model === 'gpt-6.1-sol')).toMatchObject({ agent: 'codex', name: 'Codex', label: 'GPT-6.1-Sol' })
      expect(r.choices.find((c) => c.model === 'gpt-6.1-sol')?.provider).toBeUndefined()
      // pi's own models are only there once pi said them: none are invented
      expect(r.choices.some((c) => c.agent === 'pi')).toBe(false)
      // reading what it offers starts and queues nothing
      expect(waiting(place)).toEqual([])
      // Home, a task's chat and Autopilot get none
      expect(await src.act({ type: 'agent-choices', chat: placeId.home() })).toEqual({ ok: true, choices: [] })
      expect(await src.act({ type: 'agent-choices', chat: 'HP-1/Agent' })).toEqual({ ok: true, choices: [] })
      src.places.setMode(place, 'autopilot')
      try {
        expect(await src.act({ type: 'agent-choices', chat: place })).toEqual({ ok: true, choices: [] })
      } finally {
        src.places.setMode(place, 'regular')
      }
      // pi reaches many providers: two models of one name are told apart by theirs
      setModels('pi', {
        models: [
          { id: 'openai/gpt-6.1-terra', label: 'gpt-6.1-terra', efforts: ['low', 'medium', 'high'] },
          { id: 'azure/gpt-6.1-terra', label: 'gpt-6.1-terra', efforts: ['low', 'medium', 'high'] },
        ],
        efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      })
      const again = (await src.act({ type: 'agent-choices', chat: place })) as { choices: TaskAgentChoice[] }
      expect(again.choices.filter((c) => c.agent === 'pi').map((c) => [c.model, c.label, c.provider])).toEqual([
        ['openai/gpt-6.1-terra', 'gpt-6.1-terra', 'openai'],
        ['azure/gpt-6.1-terra', 'gpt-6.1-terra', 'azure'],
      ])
    } finally {
      setModels('pi', undefined)
      src.engine.installed = installed
    }
  })
})

describe("sending the pick to the coordinator", () => {
  test("the human's words and the exact pair go in once, as shepherdr task add's flags beside them", async () => {
    const { place } = await space('handoff')
    // whether these CLIs are installed here is not what this tests: the pair is the one its box offers
    const installed = src.engine.installed
    src.engine.installed = () => true
    try {
      await sends(place)
    } finally {
      src.engine.installed = installed
      forget(place)
    }
  })

  async function sends(place: string) {
    const r = (await as('blocked', () => src.act({ type: 'send', chat: place, text: 'Add a small task', target: { agent: 'codex', model: 'gpt-6-luna' }, mentionAt: 5, cid: 'pick-1' }))) as { waiting?: boolean }
    expect(r.waiting).toBe(true)
    const went = waiting(place).find((o) => o.cid === 'pick-1')!
    expect(went.text).toBe('Add a small task\n<shepherdr><mention agent="codex" model="gpt-6-luna" label="GPT-6-Luna" at="5"/></shepherdr>')
    // the chat shows the words alone, with the label's place beside them, drawn inline where the box had it
    expect(stripHidden(went.text)).toBe('Add a small task')
    const ev = (src.chats as unknown as { events: Map<string, unknown[]> }).events
    ev.set(place, [...(ev.get(place) ?? []), { kind: 'user', id: 'pick-log-1', at: Date.now() + 10, text: went.text }])
    expect(src.chats.chat(place).messages.find((m) => m.id === 'pick-log-1')).toMatchObject({ who: 'you', text: 'Add a small task', mention: { at: 5, label: 'GPT-6-Luna' } })
    // sent again (a screen heard no answer): still once
    await as('blocked', () => src.act({ type: 'send', chat: place, text: 'Add a small task', target: { agent: 'codex', model: 'gpt-6-luna' }, mentionAt: 5, cid: 'pick-1' }))
    expect(waiting(place).filter((o) => o.cid === 'pick-1')).toHaveLength(1)
    // without a pick those words are ordinary chat, and an @ typed in them stays a word
    await as('blocked', () => src.act({ type: 'send', chat: place, text: 'Ask @codex about it', cid: 'plain-1' }))
    expect(waiting(place).find((o) => o.cid === 'plain-1')?.text).toBe('Ask @codex about it')
    // an older screen's send says nothing about where a label sat: the line is the pair alone, no place invented
    await as('blocked', () => src.act({ type: 'send', chat: place, text: 'Add one more', target: { agent: 'codex', model: 'gpt-6-luna' }, cid: 'plain-2' }))
    expect(waiting(place).find((o) => o.cid === 'plain-2')?.text).toBe('Add one more\n<shepherdr><mention agent="codex" model="gpt-6-luna" label="GPT-6-Luna"/></shepherdr>')
    // an older message's line (no place in it) draws nothing: it stays the plain words it was
    expect(parseMentionIn(waiting(place).find((o) => o.cid === 'plain-2')!.text)).toBeNull()
    // a pair on a CLI's own model is a pair without a model, and its label is the one its box offered: the chat draws it
    // back after the message comes from the log, as it did while it was on its way
    expect(parseMentionIn(line.mention({ agent: 'gemini', label: 'Its own model', at: 3 }))).toEqual({ at: 3, label: 'Its own model' })
    // a CLI that lists models is only ever a pair with one: no model is not a pair its box offered
    await expect(src.act({ type: 'send', chat: place, text: 'Add another', target: { agent: 'codex' }, cid: 'pick-2' })).rejects.toThrow(/takes one of its models/)
    expect(waiting(place).some((o) => o.cid === 'pick-2')).toBe(false)
  }

  test('a pick that no longer fits is refused at Send, with why, and never swapped for another', async () => {
    const { place } = await space('stale')
    // whether these CLIs are installed here is not what this tests
    const installed = src.engine.installed
    src.engine.installed = () => true
    try {
      // the exact model id, never an alias that happens to name one now
      await expect(src.act({ type: 'send', chat: place, text: 'Add a task', target: { agent: 'claude', model: 'sonnet' }, cid: 'a1' })).rejects.toThrow(/has no model sonnet any more/)
      await expect(src.act({ type: 'send', chat: place, text: 'Add a task', target: { agent: 'nope-cli' }, cid: 'a2' })).rejects.toThrow(/No agent called nope-cli/)
      // a CLI that isn't installed here
      src.engine.installed = () => false
      try {
        await expect(src.act({ type: 'send', chat: place, text: 'Add a task', target: { agent: 'codex', model: 'gpt-6-luna' }, cid: 'a3' })).rejects.toThrow(/isn't installed on this machine/)
      } finally {
        src.engine.installed = () => true
      }
      // the catalog moved on since the box offered it
      setModels('codex', { ...TABLE.codex!, models: TABLE.codex!.models.filter((m) => m.id !== 'gpt-6-luna') })
      try {
        await expect(src.act({ type: 'send', chat: place, text: 'Add a task', target: { agent: 'codex', model: 'gpt-6-luna' }, cid: 'a4' })).rejects.toThrow(/has no model gpt-6-luna any more/)
      } finally {
        setModels('codex', undefined)
      }
      // a model that moved out of the list it offered (still known by id, as an older one is) is not offered any more
      const luna = TABLE.codex!.models.find((m) => m.id === 'gpt-6-luna')!
      setModels('codex', { ...TABLE.codex!, models: TABLE.codex!.models.filter((m) => m.id !== 'gpt-6-luna'), others: [luna] })
      try {
        await expect(src.act({ type: 'send', chat: place, text: 'Add a task', target: { agent: 'codex', model: 'gpt-6-luna' }, cid: 'a4b' })).rejects.toThrow(/has no model gpt-6-luna any more/)
      } finally {
        setModels('codex', undefined)
      }
      // one the catalog can't vouch for at all (pi before it says, or while it can't be read)
      setModels('pi', { models: [], efforts: ['low', 'medium', 'high'] })
      try {
        await expect(src.act({ type: 'send', chat: place, text: 'Add a task', target: { agent: 'pi', model: 'openai/gpt-6.1-terra' }, cid: 'a5' })).rejects.toThrow(/isn't saying which models/)
      } finally {
        setModels('pi', undefined)
      }
      // only a regular repository space takes one: Home and a task's own chat take plain words
      await expect(src.act({ type: 'send', chat: placeId.home(), text: 'Add a task', target: { agent: 'codex', model: 'gpt-6-luna' }, cid: 'a6' })).rejects.toThrow(/Only a repository space/)
      await expect(src.act({ type: 'send', chat: 'HP-1/Agent', text: 'Add a task', target: { agent: 'codex', model: 'gpt-6-luna' }, cid: 'a7' })).rejects.toThrow(/Only a repository space/)
      src.places.setMode(place, 'autopilot')
      try {
        await expect(src.act({ type: 'send', chat: place, text: 'Add a task', target: { agent: 'codex', model: 'gpt-6-luna' }, cid: 'a8' })).rejects.toThrow(/Autopilot/)
      } finally {
        src.places.setMode(place, 'regular')
      }
    } finally {
      src.engine.installed = installed
    }
    // nothing of any of that went in, and no task was added
    expect(waiting(place)).toEqual([])
  })

  test('a picked task agent wakes a sleeping coordinator once, and the words and pair go in once', async () => {
    const { place } = await space('sleepy')
    const installed = src.engine.installed
    src.engine.installed = () => true
    // its coordinator starting is not this test's: only that Send asks for it, and clears the sleeping state as it does
    const host = src as unknown as { startCoordinator(key: string): Promise<void> }
    const real = host.startCoordinator
    const starts: string[] = []
    host.startCoordinator = async (key) => {
      starts.push(key)
      src.places.setAsleep(key, false)
    }
    try {
      src.places.setAsleep(place, true)
      const r = (await as('blocked', () => src.act({ type: 'send', chat: place, text: 'Add a small task', target: { agent: 'codex', model: 'gpt-6-luna' }, cid: 'wake-1' }))) as { waiting?: boolean }
      expect(r.waiting).toBe(true)
      // woken before its words were typed, then typed with the pair beside them
      expect(starts).toEqual([place])
      expect(waiting(place).find((o) => o.cid === 'wake-1')?.text).toBe('Add a small task\n<shepherdr><mention agent="codex" model="gpt-6-luna" label="GPT-6-Luna"/></shepherdr>')
      // the same send again (a screen heard no answer) wakes nothing again, and stays one message
      await as('blocked', () => src.act({ type: 'send', chat: place, text: 'Add a small task', target: { agent: 'codex', model: 'gpt-6-luna' }, cid: 'wake-1' }))
      expect(starts).toEqual([place])
      expect(waiting(place).filter((o) => o.cid === 'wake-1')).toHaveLength(1)
    } finally {
      host.startCoordinator = real
      src.places.setAsleep(place, false)
      src.engine.installed = installed
      forget(place)
    }
  })

  test('a catalog still being read refuses the pick rather than vouching for an old list, and a change during the read is checked after it', async () => {
    const { place } = await space('refreshing')
    const installed = src.engine.installed
    src.engine.installed = () => true
    try {
      // a read that never settles: what it last said is not what it says now
      setPending('codex', true)
      await expect(src.act({ type: 'send', chat: place, text: 'Add a task', target: { agent: 'codex', model: 'gpt-6-luna' }, cid: 'r1' })).rejects.toThrow(/still saying which models/)
      expect(waiting(place)).toEqual([])
      // its space turning Autopilot while the read runs is refused too, not sent on the mode it had when it began
      const onItsWay = src.act({ type: 'send', chat: place, text: 'Add a task', target: { agent: 'codex', model: 'gpt-6-luna' }, cid: 'r2' })
      src.places.setMode(place, 'autopilot')
      await expect(onItsWay).rejects.toThrow(/Autopilot/)
      expect(waiting(place)).toEqual([])
    } finally {
      setPending('codex', false)
      src.places.setMode(place, 'regular')
      src.engine.installed = installed
      forget(place)
    }
  })

  test('a refusal on the machine that owns the space is this send\'s refusal, not a send that looks fine', async () => {
    const { Machines } = await import('../server/live/machines.ts')
    const machines = new Machines(null)
    // this link is only a doorway to my own little server: the machine pollers are stopped before it is put in
    machines.stop()
    const peer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response(JSON.stringify({ error: 'Codex has no model gpt-6-luna any more: pick the task agent again.' }), { status: 500, headers: { 'content-type': 'application/json' } }),
    })
    try {
      const link = { saved: { label: 'other', target: '', session: 'other', enabled: true }, rec: { machine: 'other', url: `http://127.0.0.1:${peer.port}` }, reachable: true, waiting: [], chats: new Map() }
      // its own links are the rest of the machines shepherdr knows, put in as a peer would be
      ;(machines as unknown as { links: Map<string, unknown> }).links.set('other', link)
      await expect(machines.act(link as never, { type: 'send', chat: 'p:other:repo', text: 'Add a task', target: { agent: 'codex', model: 'gpt-6-luna' } })).rejects.toThrow(/has no model gpt-6-luna any more/)
    } finally {
      peer.stop(true)
      machines.stop()
    }
  })
})
