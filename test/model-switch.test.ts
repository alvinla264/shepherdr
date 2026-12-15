// Changing a chat's model at the CLI seam: which exact ids can change in place, what the picker offers, and the live
// action's rechecks, target validation and same-session verification. No CLI or herdr is started: the agent is stubbed.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentRuntime } from '../shared/types.ts'

process.env.SHEPHERDR_HOME = mkdtempSync(join(tmpdir(), 'shep-model-switch-'))
process.env.HERDR_SOCKET_PATH = join(process.env.SHEPHERDR_HOME, 'no-herdr.sock')
delete process.env.SHEPHERDR_MAIN
const { LiveSource } = await import('../server/live/source.ts')
const { findModel, setModels } = await import('../server/live/models.ts')
const { inPlaceModel, modelChoices, modelCommand, namesModel, runtimeToken } = await import('../server/live/model-switch.ts')
const src = new LiveSource()
afterAll(() => src.stop())

const KEY = 'p:test:model'

/** pi's catalogue: two providers, one of them with a model name another provider shares */
const PI = {
  models: [
    { id: 'openai/gpt-5.5', label: 'GPT-5.5', efforts: ['low', 'high'] },
    { id: 'openai/gpt-5.6', label: 'GPT-5.6', efforts: ['low', 'high'] },
    { id: 'other/gpt-5.6', label: 'GPT-5.6 (other)', efforts: ['low', 'high'] },
    { id: 'openai/gpt-5.7', label: 'GPT-5.7', efforts: ['low', 'high'] },
  ],
  efforts: ['low', 'high'],
}

const record = (key: string, kind: string, model?: string, effort?: string) => {
  src.agents.records[key] = { key, name: 'model-test', kind, model, effort, cwd: tmpdir(), workspace: 'model-test', logs: [], started: 0 } as never
}

describe('which models a chat may change to in place', () => {
  test('pi takes an exact provider/model and records it on the same session; a name two providers share cannot be verified', () => {
    setModels('pi', PI)
    try {
      expect(inPlaceModel('pi', 'openai/gpt-5.5')).toBe(true)
      expect(inPlaceModel('pi', 'openai/gpt-5.6')).toBe(false)
      expect(inPlaceModel('pi', 'other/gpt-5.6')).toBe(false)
      expect(inPlaceModel('pi', 'openai/gpt-5.7')).toBe(true)
      expect(modelCommand('pi', 'openai/gpt-5.5')).toBe('/model openai/gpt-5.5')
      expect(modelCommand('pi', 'openai/gpt-5.6')).toBeUndefined()
      expect(modelCommand('pi', 'openai/gpt-5.7')).toBe('/model openai/gpt-5.7')
      // only its own exact id: a label, another CLI's model or a made-up id is nothing
      expect(inPlaceModel('pi', 'GPT-5.5')).toBe(false)
      expect(inPlaceModel('pi', 'nope/none')).toBe(false)
      expect(modelCommand('claude', 'claude-opus-5-5')).toBeUndefined()
      expect(modelCommand('codex', 'gpt-6-sol')).toBeUndefined()
    } finally {
      setModels('pi', undefined)
    }
  })

  test('its list is the CLI catalogue by exact id, and an observation names one of them, never another', () => {
    setModels('pi', PI)
    try {
      expect(modelChoices('pi').map((c) => [c.id, c.inPlace])).toEqual([
        ['openai/gpt-5.5', true],
        ['openai/gpt-5.6', undefined],
        ['other/gpt-5.6', undefined],
        ['openai/gpt-5.7', true],
      ])
      // pi reports modelId without its provider: the bare name matches when it is the only one
      expect(namesModel('pi', 'gpt-5.5', 'openai/gpt-5.5')).toBe(true)
      expect(namesModel('pi', 'gpt-5.6', 'openai/gpt-5.5')).toBe(false)
      expect(namesModel('pi', 'nope', 'openai/gpt-5.5')).toBe(false)
      // the model it runs on joins the list even when the CLI's menu no longer lists it
      setModels('pi', { ...PI, models: PI.models.slice(0, 2), others: [{ id: 'old/gpt-4', label: 'GPT-4', efforts: ['low'] }] })
      expect(modelChoices('pi', 'old/gpt-4').map((c) => c.label)).toContain('GPT-4')
    } finally {
      setModels('pi', undefined)
    }
  })
})

describe('changing it from the chat', () => {
  let sent: string[] = []
  let observed: AgentRuntime | undefined
  const status = src.agents.status
  const info = src.agents.info
  const busy = src.agents.busy
  const waiting = src.agents.waiting
  const send = src.agents.send
  const keys = src.agents.keys
  const runtimeOf = src.chats.runtimeOf
  const refresh = src.agents.refresh
  const restart = (src as unknown as { restart: (key: string, to: unknown, save?: boolean) => Promise<string> }).restart

  beforeEach(() => {
    setModels('pi', PI)
    sent = []
    observed = { model: 'openai/gpt-5.5', source: 'session', at: Date.now() - 1000 }
    src.agents.status = (() => 'idle') as typeof status
    src.agents.info = (() => ({ pane_id: 'pane', agent_status: 'idle' })) as unknown as typeof info
    src.agents.busy = (() => false) as typeof busy
    src.agents.waiting = (() => []) as typeof waiting
    src.agents.keys = (async () => undefined) as typeof keys
    src.agents.send = (async (key: string, text: string) => {
      sent.push(`${key}: ${text}`)
      return { waiting: false, item: { id: 'x', key, text, at: Date.now() } }
    }) as unknown as typeof send
    src.chats.runtimeOf = (() => observed) as typeof runtimeOf
    src.agents.refresh = (async () => undefined) as typeof refresh
    record(KEY, 'pi', 'openai/gpt-5.5', 'high')
  })

  /** a switch as the screen sends it: the exact model, the run it was drawn on and the model it showed then */
  const switchTo = (model: string, chat = KEY, extra: Record<string, unknown> = {}) =>
    src.act({
      type: 'model-switch',
      chat,
      model,
      from: findModel(src.agents.records[chat]?.kind ?? '', observed?.model)?.id ?? 'unknown',
      runtime: runtimeToken(src.agents.records[chat]),
      ...extra,
    })

  const restore = () => {
    src.agents.status = status
    src.agents.info = info
    src.agents.busy = busy
    src.agents.waiting = waiting
    src.agents.send = send
    src.agents.keys = keys
    src.chats.runtimeOf = runtimeOf
    src.agents.refresh = refresh
    ;(src as unknown as { restart: typeof restart }).restart = restart
    delete src.agents.records[KEY]
    setModels('pi', undefined)
    src.modelWait = 10_000
    src.modelPoll = 250
  }

  test('an exact pi model goes in as its own command, and only that report makes the change', async () => {
    src.agents.send = (async (key: string, text: string) => {
      sent.push(`${key}: ${text}`)
      observed = { model: 'gpt-5.7', source: 'session', at: Date.now() }
      return { waiting: false, item: { id: 'x', key, text, at: Date.now() } }
    }) as unknown as typeof send
    try {
      // a model whose bare name is its own: this is openai's, by id
      expect(await switchTo('openai/gpt-5.7')).toMatchObject({ ok: true, model: 'GPT-5.7' })
      expect(sent).toEqual([`${KEY}: /model openai/gpt-5.7`])
      // nothing but this chat was touched, and its launch record is not rewritten
      expect(src.agents.records[KEY]).toMatchObject({ model: 'openai/gpt-5.5', effort: 'high' })
    } finally {
      restore()
    }
  })

  test("a change its CLI doesn't report leaves the old model, closes the picker and says so", async () => {
    src.modelWait = 30
    src.modelPoll = 5
    observed = { model: 'openai/gpt-5.5', source: 'session', at: Date.now() - 1000 }
    try {
      expect(await switchTo('openai/gpt-5.7')).toMatchObject({ ok: false, error: expect.stringContaining("didn't report the change") })
      expect(sent).toHaveLength(1)
      expect(observed.model).toBe('openai/gpt-5.5')
    } finally {
      restore()
    }
  })

  test('a working, blocked, stopped, starting or already-waiting chat is refused before anything is typed', async () => {
    const reset = () => {
      record(KEY, 'pi', 'openai/gpt-5.5', 'high')
      src.agents.status = (() => 'idle') as typeof status
      src.agents.info = (() => ({ pane_id: 'pane', agent_status: 'idle' })) as unknown as typeof info
      src.agents.busy = (() => false) as typeof busy
      src.agents.waiting = (() => []) as typeof waiting
    }
    const cases: [string, () => void][] = [
      ["It's working", () => { src.agents.status = (() => 'working') as typeof status }],
      ["It's waiting on you", () => { src.agents.status = (() => 'blocked') as typeof status }],
      ["Its agent isn't running", () => { src.agents.info = (() => undefined) as unknown as typeof info }],
      ["It's starting or stopping", () => { src.agents.busy = (() => true) as typeof busy }],
      ['A message is waiting to go in', () => { src.agents.waiting = (() => [{ id: 'w', key: KEY, text: 'x', at: 1 }]) as unknown as typeof waiting }],
    ]
    try {
      for (const [words, stub] of cases) {
        reset()
        stub()
        const r = (await switchTo('openai/gpt-5.7')) as { ok?: boolean; error?: string }
        expect({ it: words, ok: r.ok }).toEqual({ it: words, ok: false })
        expect(r.error).toContain(words)
      }
      expect(sent).toEqual([])
    } finally {
      restore()
    }
  })

  test('an asleep coordinator is refused, and kept as it was', async () => {
    const asleep = src.places.asleep
    src.places.asleep = (() => true) as typeof asleep
    try {
      expect(await switchTo('openai/gpt-5.7')).toMatchObject({ ok: false, error: expect.stringContaining('asleep') })
      expect(sent).toEqual([])
    } finally {
      src.places.asleep = asleep
      restore()
    }
  })

  test('a pick from a list drawn on another model is refused, and so is an id its CLI does not offer', async () => {
    try {
      expect(await switchTo('openai/gpt-5.7', KEY, { from: 'openai/gpt-5.7' })).toMatchObject({ ok: false, error: expect.stringContaining('changed while you were choosing') })
      expect(await switchTo('openai/gpt-5.7', KEY, { runtime: 'another-run' })).toMatchObject({ ok: false, error: expect.stringContaining('agent changed while you were choosing') })
      // drawn while nothing was reported, but its CLI has reported one since: stale too
      expect(await switchTo('openai/gpt-5.7', KEY, { from: 'unknown' })).toMatchObject({ ok: false, error: expect.stringContaining('changed while you were choosing') })
      expect(await switchTo('nope/none')).toMatchObject({ ok: false, error: expect.stringContaining('no available model') })
      record('TST-1/Agent', 'pi', 'openai/gpt-5.5')
      expect(await switchTo('openai/gpt-5.7', 'TST-1/Agent')).toMatchObject({ ok: false, error: 'No such task.' })
      delete src.agents.records['TST-1/Agent']
      expect(sent).toEqual([])
    } finally {
      restore()
    }
  })

  test('a replacement while the command is going in is never reported as this change', async () => {
    record(KEY, 'pi', 'openai/gpt-5.5', 'high')
    src.agents.records[KEY].launchId = 'run-a'
    src.agents.send = (async (key: string, text: string) => {
      sent.push(`${key}: ${text}`)
      src.agents.records[KEY].launchId = 'run-b'
      observed = { model: 'gpt-5.7', source: 'session', at: Date.now() }
      return { waiting: false, item: { id: 'x', key, text, at: Date.now() } }
    }) as unknown as typeof send
    try {
      expect(await switchTo('openai/gpt-5.7')).toMatchObject({ ok: false, error: expect.stringContaining('changed while the model was changing') })
    } finally {
      restore()
    }
  })

  test('a task in a sleeping space is refused at apply time', async () => {
    const task = src.engine.task
    const taskAsleep = src.sleep.taskAsleep
    src.engine.task = ((id: string) => (id === 'TST-1' ? { id: 'TST-1', project: 'p:test:sleep', worktree: tmpdir(), desc: '', title: 'T', by: 'test', n: 1, created: 0, updated: 0 } : undefined)) as typeof task
    src.sleep.taskAsleep = ((project: string, key: string) => project === 'p:test:sleep' && key === 'TST-1/Agent') as typeof taskAsleep
    record('TST-1/Agent', 'pi', 'openai/gpt-5.5', 'high')
    try {
      expect(await switchTo('openai/gpt-5.7', 'TST-1/Agent')).toMatchObject({ ok: false, error: expect.stringContaining('asleep') })
      expect(sent).toEqual([])
    } finally {
      src.engine.task = task
      src.sleep.taskAsleep = taskAsleep
      delete src.agents.records['TST-1/Agent']
      restore()
    }
  })

  test('a reviewer chat is read only at the action boundary too', async () => {
    const task = src.engine.task
    src.engine.task = ((id: string) => (id === 'TST-1' ? { id: 'TST-1', project: 'p:test:rev', worktree: tmpdir(), desc: '', title: 'T', by: 'test', n: 1, created: 0, updated: 0 } : undefined)) as typeof task
    record('TST-1/Reviewer', 'pi', 'openai/gpt-5.5', 'high')
    try {
      expect(await switchTo('openai/gpt-5.7', 'TST-1/Reviewer')).toMatchObject({ ok: false, error: 'Only a task agent changes its model here.' })
      expect(sent).toEqual([])
    } finally {
      src.engine.task = task
      delete src.agents.records['TST-1/Reviewer']
      restore()
    }
  })

  test('a CLI without an in-place path restarts only on the same kind, keeps the effort it reports and saves nothing', async () => {
    const calls: unknown[] = []
    setModels('claude', {
      models: [
        { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: ['low', 'medium'] },
        { id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'high'] },
      ],
      efforts: ['low', 'medium', 'high'],
    })
    record(KEY, 'claude', 'claude-opus-5-5', 'high')
    observed = { model: 'claude-opus-5-5', effort: 'high', source: 'session', at: Date.now() }
    ;(src as unknown as { restart: (key: string, to: unknown, save?: boolean) => Promise<string> }).restart = async (key, to, save) => {
      calls.push({ key, to, save })
      return 'Claude Code (Sonnet 5.5)'
    }
    try {
      // a model that does not take high: the level is omitted, not rounded or claimed, and Settings' level cannot fill it
      expect(await switchTo('claude-sonnet-5-5', KEY, { restart: true })).toMatchObject({ ok: true })
      // a model that does take high keeps the level its CLI reported
      expect(await switchTo('claude-opus-5-5', KEY, { restart: true })).toMatchObject({ ok: true })
      expect(calls).toEqual([
        { key: KEY, to: { kind: 'claude', model: 'claude-sonnet-5-5', effort: '' }, save: false },
        { key: KEY, to: { kind: 'claude', model: 'claude-opus-5-5', effort: 'high' }, save: false },
      ])
      // its CLI takes no in-place change at all
      expect(await switchTo('claude-sonnet-5-5')).toMatchObject({ ok: false, error: expect.stringContaining('needs a restart') })
    } finally {
      setModels('claude', undefined)
      restore()
    }
  })
})
