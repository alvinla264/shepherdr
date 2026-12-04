// Chats/startup/paging integration. All large fixtures run in CI only.
import { describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { record, settledHistory } from './history-fixtures.ts'
import type { HistoryKind } from '../server/live/readers/history-adapters.ts'

const home = mkdtempSync(join(tmpdir(), 'mixed-history-startup-'))
process.env.SHEPHERDR_HOME = home
process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
process.env.CODEX_HOME = join(home, '.codex')
process.env.PI_CODING_AGENT_DIR = join(home, '.pi', 'agent')
const { Chats } = await import('../server/live/chats.ts')
const { FileHistory, HISTORY_RECENT } = await import('../server/live/readers/history.ts')
const { historyAdapter } = await import('../server/live/readers/history-adapters.ts')
const { findIn } = await import('../plugins/chat/days.ts')

const files = (name: string) => ({
  pi: join(process.env.PI_CODING_AGENT_DIR!, 'sessions', `${name}.jsonl`),
  claude: join(process.env.CLAUDE_CONFIG_DIR!, 'projects', 'fixture', `${name}.jsonl`),
  codex: join(process.env.CODEX_HOME!, 'sessions', `${name}.jsonl`),
})
function write(file: string, text: string) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const cache = join(home, 'cache', 'pi-history-v1')
function chatsFor(records: Record<string, { kind: string; logs: string[] }>, status = 'idle') {
  const agents = {
    record: (key: string) => records[key], status: () => status, background: () => undefined, stillRuns: () => undefined,
    reviewers: { list: () => [] }, sentLately: () => [], waiting: () => [], typedSince: () => [], failedLately: () => [],
    holdOf: () => undefined, info: () => undefined, runtime: () => undefined, runtimeHook: () => undefined,
  }
  return new Chats(agents as never, (key) => key, () => 'You', cache)
}

describe('all chat CLI histories', () => {
  test('one 2000-event window across Pi, Claude and Codex switches; older pages and search keep order and stable IDs', async () => {
    const f = files('mixed')
    const kinds: HistoryKind[] = ['pi', 'claude', 'codex']
    const logs = kinds.map((kind) => f[kind])
    for (const kind of kinds) write(f[kind], Array.from({ length: 1100 }, (_, i) => record(kind, `${kind}-${i}`, `${kind} entry ${i}`)).join(''))
    const chats = chatsFor({ mixed: { kind: 'codex', logs } })
    expect(chats.chat('mixed').messages).toEqual([])
    expect(chats.chat('mixed').history?.rebuilding).toBe(true)
    const current = await settledHistory(chats, 'mixed')
    expect(current.messages.at(-1)?.text).toBe('codex entry 1099')
    expect(current.messages.some((m) => m.text === 'pi entry 0')).toBe(false)
    expect(current.messages.length).toBeLessThanOrEqual(HISTORY_RECENT)
    const before = current.history!.before!
    const generation = current.history!.generation
    let cursor: string | undefined = before
    const seen = new Set<string>()
    let messages = current.messages
    while (cursor) {
      expect(seen.has(cursor)).toBe(false)
      seen.add(cursor)
      const page = await chats.older('mixed', cursor)
      expect(page.reset).toBeUndefined()
      expect(page.generation).toBe(generation)
      messages = [...page.messages, ...messages]
      cursor = page.before
    }
    expect(messages.map((m) => m.text)).toEqual(kinds.flatMap((kind) => Array.from({ length: 1100 }, (_, i) => `${kind} entry ${i}`)))
    expect(new Set(messages.map((m) => m.id)).size).toBe(messages.length)
    expect(findIn(messages, 'claude entry 20')).toContain('claude-20')
    expect((await chats.older('mixed', before)).messages).toEqual((await chats.older('mixed', before)).messages)
    expect(chats.chat('mixed').messages).toEqual(current.messages)
    const warm = chatsFor({ mixed: { kind: 'codex', logs } })
    expect((await settledHistory(warm, 'mixed')).messages).toEqual(current.messages)
    write(f.claude, record('claude', 'replacement', 'Rewritten middle session'))
    expect((await chats.older('mixed', before)).reset).toBe(true)
    await settledHistory(chats, 'mixed')
  })

  for (const kind of ['claude', 'codex'] as const) test(`${kind}: a 54 MiB rebuild never blocks another chat's independent warm cache`, async () => {
    const large = files(`large-${kind}`)[kind], small = files(`small-${kind}`)[kind]
    const padding = (JSON.stringify({ type: 'bookkeeping', data: 'x'.repeat((1 << 20) - 100) }) + '\n').repeat(54)
    write(large, record(kind, 'old', 'Before') + padding)
    write(small, record(kind, 'small', 'Independent'))
    const dir = join(dirname(cache), `${kind}-history-v1`)
    for (const file of [large, small]) {
      const h = new FileHistory(file, dir, historyAdapter(kind)!)
      while (h.behind) h.step()
    }
    write(large, record(kind, 'new', 'After!') + padding + record(kind, 'latest', 'Latest'))
    const chats = chatsFor({ large: { kind, logs: [large] }, small: { kind, logs: [small] } })
    expect(chats.chat('large').messages).toEqual([])
    expect(chats.chat('small').messages).toEqual([])
    expect((await settledHistory(chats, 'small')).messages.map((m) => m.text)).toEqual(['Independent'])
    expect(chats.chat('large').history?.rebuilding).toBe(true)
    expect((await settledHistory(chats, 'large')).messages.map((m) => m.text)).toEqual(['After!', 'Latest'])
    write(large, record(kind, 'truncated', 'Truncated'))
    expect(chats.chat('large').messages).toEqual([])
    expect(chats.chat('small').messages.map((m) => m.text)).toEqual(['Independent'])
    await settledHistory(chats, 'large')
  }, 30_000)

  test('a newest file taking the whole quota resets cursors issued during rebuild, without leaving a paging gap', async () => {
    const previous = files('moving-floor-previous').codex, newest = files('moving-floor-newest').claude
    write(previous, Array.from({ length: 2200 }, (_, i) => record('codex', `previous-${i}`, `Previous ${i}`)).join(''))
    write(newest, Array.from({ length: 10 }, (_, i) => record('claude', `initial-${i}`, `Initial ${i}`)).join(''))
    const chats = chatsFor({ floor: { kind: 'claude', logs: [previous, newest] } })
    await settledHistory(chats, 'floor')
    const padding = (JSON.stringify({ type: 'bookkeeping', data: 'x'.repeat((1 << 20) - 100) }) + '\n').repeat(24)
    appendFileSync(newest, Array.from({ length: 2500 }, (_, i) => record('claude', `appended-${i}`, `Appended ${i}`)).join('') + padding)
    const rebuilding = chats.chat('floor')
    const oldCursor = rebuilding.history!.before!
    const page = await chats.older('floor', oldCursor)
    expect(page.reset).toBeUndefined()
    const current = await settledHistory(chats, 'floor')
    expect(current.history!.generation).not.toBe(rebuilding.history!.generation)
    expect((await chats.older('floor', oldCursor)).reset).toBe(true)
    let messages = current.messages
    let cursor = current.history!.before
    while (cursor) {
      const next = await chats.older('floor', cursor)
      expect(next.reset).toBeUndefined()
      messages = [...next.messages, ...messages]
      cursor = next.before
    }
    expect(messages.map((m) => m.text)).toEqual([
      ...Array.from({ length: 2200 }, (_, i) => `Previous ${i}`),
      ...Array.from({ length: 10 }, (_, i) => `Initial ${i}`),
      ...Array.from({ length: 2500 }, (_, i) => `Appended ${i}`),
    ])
  }, 30_000)

  test('a known small newest file revalidates without dropping another file\'s verified visible window', async () => {
    const previous = files('quota-previous').codex, newest = files('quota-newest').claude
    write(previous, Array.from({ length: 1500 }, (_, i) => record('codex', `old-${i}`, `Previous ${i}`)).join(''))
    write(newest, record('claude', 'new', 'Newest session'))
    const chats = chatsFor({ quota: { kind: 'claude', logs: [previous, newest] } })
    await settledHistory(chats, 'quota')
    appendFileSync(newest, record('claude', 'append', 'Append'))
    const validating = chats.chat('quota')
    expect(validating.history?.rebuilding).toBe(true)
    expect(validating.messages.find((m) => m.id === 'old-1499')?.text).toBe('Previous 1499')
    const current = await settledHistory(chats, 'quota')
    expect(current.messages.at(-1)?.text).toBe('Append')
    expect(current.messages.find((m) => m.id === 'old-1499')?.text).toBe('Previous 1499')
  })

  test('a concurrent page rewrite clears both the file and the chat aggregate before publishing current events', async () => {
    const file = files('page-race').codex
    write(file, Array.from({ length: 2200 }, (_, i) => record('codex', `old-${i}`, `Old ${i}`)).join(''))
    const chats = chatsFor({ race: { kind: 'codex', logs: [file] } })
    const current = await settledHistory(chats, 'race')
    const page = chats.older('race', current.history!.before!)
    write(file, record('codex', 'replacement', 'Current generation'))
    expect((await page).reset).toBe(true)
    expect(chats.chat('race').messages).toEqual([])
    expect((await settledHistory(chats, 'race')).messages.map((m) => m.text)).toEqual(['Current generation'])
  })

  test('Claude split reply append keeps ordering, IDs, token totals, question answers and pending turns', async () => {
    const file = files('split').claude
    const row = (v: object) => JSON.stringify({ timestamp: '2025-01-01T00:00:00Z', ...v }) + '\n'
    write(file, record('claude', 'u', 'Please help') + row({ type: 'assistant', message: { id: 'reply', content: [{ type: 'text', text: 'First' }, { type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] } }], usage: { input_tokens: 3 } } }))
    const chats = chatsFor({ split: { kind: 'claude', logs: [file] } })
    const first = await settledHistory(chats, 'split')
    expect(first.messages.find((m) => m.id === 'reply')?.text).toBe('First')
    expect(chats.openQuestion('split')?.id).toBe('q')
    expect(chats.turnOver('split')).toBe(false)
    appendFileSync(file, record('claude', 'mid', 'Mid-turn') + row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'q', content: 'A' }] } }) + row({ type: 'assistant', message: { id: 'reply', content: [{ type: 'text', text: 'Second' }], usage: { input_tokens: 3, output_tokens: 2 }, stop_reason: 'end_turn' } }))
    expect(chats.chat('split').messages).toEqual([])
    const last = await settledHistory(chats, 'split')
    expect(last.messages.filter((m) => m.text).map((m) => [m.id, m.text])).toEqual([['u', 'Please help'], ['reply', 'First\n\nSecond'], ['mid', 'Mid-turn']])
    expect(chats.tokens('split')).toBe(5)
    expect(chats.openQuestion('split')).toBeUndefined()
    expect(last.messages.find((m) => m.question?.id === 'q')?.question?.sent).toBe(-1)
    expect(chats.turnOver('split')).toBe(true)
  })

  for (const kind of ['claude', 'codex'] as const) test(`${kind}: a pending turn, early tool and running job survive the recent cap and a warm cache`, async () => {
    const file = files(`active-${kind}`)[kind]
    const row = (v: object) => JSON.stringify({ timestamp: '2025-01-01T00:00:00Z', ...v }) + '\n'
    const initial = kind === 'claude'
      ? record(kind, 'u', 'Work on this') + row({ type: 'assistant', message: { id: 'tools', content: [{ type: 'tool_use', id: 'early', name: 'Bash', input: { command: 'echo early' } }, { type: 'tool_use', id: 'background', name: 'Bash', input: { command: 'sleep 100', run_in_background: true } }] } }) + row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'background', content: '' }] }, toolUseResult: { backgroundTaskId: 'running-job' } })
      : row({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't' } }) + row({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'early', arguments: '{"cmd":"echo early"}' } }) + row({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'SubAgentActivity', kind: 'started', id: 'spawn', agent_thread_id: 'running-job', agent_path: 'Review' } } })
    // No end marker: this is one long pending turn, not 2,100 independent completed turns.
    const progress = Array.from({ length: 2100 }, (_, i) => kind === 'claude'
      ? row({ type: 'assistant', message: { id: `progress-${i}`, content: [{ type: 'text', text: `Working ${i}` }] } })
      : record(kind, `progress-${i}`, `Working ${i}`, true)).join('')
    write(file, initial + progress)
    const chats = chatsFor({ active: { kind, logs: [file] } }, 'working')
    const current = await settledHistory(chats, 'active')
    expect(current.live?.steps).toBe(2)
    expect(current.jobs?.map((j) => j.id)).toContain('running-job')
    expect(chats.turnOver('active')).toBe(false)
    const turn = kind === 'claude' ? 'start-u' : 'start-t'
    const steps = await chats.activity({ chat: 'active', what: 'turn', id: turn })
    expect('steps' in steps && steps.steps.some((s) => s.id === 'early')).toBe(true)
    const warm = chatsFor({ active: { kind, logs: [file] } }, 'working')
    const restored = await settledHistory(warm, 'active')
    expect(restored.live).toEqual(current.live)
    expect(restored.jobs?.map((j) => j.id)).toContain('running-job')
    const completion = kind === 'claude'
      ? row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'early', content: 'early output' }] } }) + row({ type: 'system', subtype: 'turn_duration', uuid: 'end' })
      : row({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'early', output: 'early output' } }) + row({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't' } })
    appendFileSync(file, completion)
    await settledHistory(warm, 'active')
    expect(warm.turnOver('active')).toBe(true)
    expect(await warm.activity({ chat: 'active', what: 'output', id: 'early' })).toEqual({ output: 'early output' })
    // Displace the completed turn as well: its activity still opens on demand without retaining its old events.
    appendFileSync(file, Array.from({ length: 2100 }, (_, i) => record(kind, `later-${i}`, `Later ${i}`)).join(''))
    await settledHistory(warm, 'active')
    const old = await warm.activity({ chat: 'active', what: 'turn', id: turn })
    expect('steps' in old && old.steps.some((s) => s.id === 'early')).toBe(true)
  }, 30_000)

  test('a Codex question before the recent window remains pending, and an answer on a later page settles it', async () => {
    const file = files('old-question').codex
    const row = (v: object) => JSON.stringify({ timestamp: '2025-01-01T00:00:00Z', ...v }) + '\n'
    const question = row({ type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: 'old-q', arguments: '{"questions":[{"question":"Keep the API?"}]}' } })
    const padding = Array.from({ length: 2100 }, (_, i) => record('codex', `a-${i}`, `Progress ${i}`, true)).join('')
    write(file, question + padding)
    const chats = chatsFor({ question: { kind: 'codex', logs: [file] } })
    await settledHistory(chats, 'question')
    expect(chats.openQuestion('question')?.id).toBe('old-q')
    appendFileSync(file, row({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'old-q', output: 'yes' } }))
    const current = await settledHistory(chats, 'question')
    expect(chats.openQuestion('question')).toBeUndefined()
    let cursor = current.history!.before
    let found = false
    while (cursor) {
      const page = await chats.older('question', cursor)
      const q = page.messages.find((m) => m.question?.id === 'old-q')
      if (q) { expect(q.question?.sent).toBe(-1); found = true }
      cursor = page.before
    }
    expect(found).toBe(true)
  })

  test('handoff reads first human constraints on demand, not just the capped recent window', async () => {
    const file = files('handoff').codex
    write(file, record('codex', 'brief', 'The brief') + record('codex', 'constraint', 'Keep the original API. '.repeat(60)) + Array.from({ length: 2200 }, (_, i) => record('codex', `later-${i}`, `Later ${i}`)).join(''))
    const chats = chatsFor({ handoff: { kind: 'codex', logs: [file] } })
    const current = await settledHistory(chats, 'handoff')
    expect(current.messages.some((m) => m.id === 'constraint')).toBe(false)
    expect(await chats.firstHuman('handoff', 'The brief')).toStartWith('Keep the original API.')
    expect(chats.chat('handoff').messages).toEqual(current.messages)
  })
})
