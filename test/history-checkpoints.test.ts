// Reader seams: checkpoint/restore must behave like uninterrupted replay. Executed in CI only.
import { describe, expect, test } from 'bun:test'
import { ClaudeReader, CodexReader } from '../server/live/readers/index.ts'

const file = '/fixture/session.jsonl'
const rows = (values: object[]) => {
  let offset = 0
  return values.map((value) => {
    const text = JSON.stringify({ timestamp: '2025-01-01T00:00:00Z', ...value })
    const row = { text, offset }
    offset += Buffer.byteLength(text) + 1
    return row
  })
}

describe('reader checkpoints', () => {
  test('Claude restores split replies, usage, pending questions, tools and turn state', () => {
    const lines = rows([
      { type: 'user', sessionId: 's', uuid: 'u', message: { content: 'Please help' } },
      { type: 'assistant', message: { id: 'reply', content: [{ type: 'text', text: 'First' }, { type: 'tool_use', id: 'ask', name: 'AskUserQuestion', input: { questions: [{ question: 'Which?' }] } }, { type: 'tool_use', id: 'shell', name: 'Bash', input: { command: 'echo ok' } }], usage: { input_tokens: 3 } } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ask', content: 'A' }, { type: 'tool_result', tool_use_id: 'shell', content: 'ok' }] } },
      { type: 'assistant', message: { id: 'reply', content: [{ type: 'text', text: 'Second' }], usage: { input_tokens: 3, output_tokens: 2 }, stop_reason: 'end_turn' } },
      { type: 'system', subtype: 'turn_duration', uuid: 'duration' },
    ])
    const uninterrupted = new ClaudeReader()
    uninterrupted.parse(lines.slice(0, 2), file)
    const resumed = new ClaudeReader()
    resumed.restore(file, JSON.parse(JSON.stringify(uninterrupted.checkpoint(file))))
    expect(resumed.parse(lines.slice(2), file)).toEqual(uninterrupted.parse(lines.slice(2), file))
    const events = new ClaudeReader()
    events.parse(lines.slice(0, 2), file)
    const tail = events.parse(lines.slice(2), file)
    expect(tail.filter((e) => e.kind === 'agent')).toEqual([{ kind: 'agent', id: 'reply', at: Date.parse('2025-01-01T00:00:00Z'), text: 'First\n\nSecond' }])
    expect(tail.filter((e) => e.kind === 'answered').map((e) => e.id)).toEqual(['ask'])
    expect(tail.filter((e) => e.kind === 'turn-end')).toHaveLength(1)
    expect(tail.some((e) => e.kind === 'step-end' && e.id === 'shell')).toBe(true)
  })

  test('Codex restores async/sync questions, calls and item-completed mode', () => {
    const lines = rows([
      { type: 'session_meta', payload: { id: 's' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'async', arguments: '{"questions":[{"title":"Later?"}]}' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: 'sync', arguments: '{"questions":[{"question":"Now?"}]}' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'shell', arguments: '{"cmd":"pwd"}' } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'sync', output: 'A' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'B' }] } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'shell', output: 'ok' } },
    ])
    const uninterrupted = new CodexReader()
    uninterrupted.parse(lines.slice(0, 4), file)
    const resumed = new CodexReader()
    resumed.restore(file, JSON.parse(JSON.stringify(uninterrupted.checkpoint(file))))
    const expected = uninterrupted.parse(lines.slice(4), file)
    expect(resumed.parse(lines.slice(4), file)).toEqual(expected)
    expect(expected.filter((e) => e.kind === 'answered').map((e) => e.id)).toEqual(['sync', 'async'])
    expect(expected.some((e) => e.kind === 'step-end' && e.id === 'shell')).toBe(true)
  })
})
