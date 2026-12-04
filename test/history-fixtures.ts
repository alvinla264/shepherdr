// CI-only fixture helpers. No tests or performance probes run on the live machine.
import type { Chats } from '../server/live/chats.ts'
import type { HistoryKind } from '../server/live/readers/history-adapters.ts'

export const record = (kind: HistoryKind, id: string, text: string, assistant = false) => JSON.stringify({
  timestamp: '2025-01-01T00:00:00Z',
  ...(kind === 'pi' ? { type: 'message', id, message: { role: assistant ? 'assistant' : 'user', content: text, stopReason: assistant ? 'stop' : undefined } }
    : kind === 'claude' ? { type: assistant ? 'assistant' : 'user', sessionId: 's', uuid: id, message: assistant ? { id, content: [{ type: 'text', text }], stop_reason: 'end_turn' } : { content: text } }
    : { type: 'response_item', payload: { type: 'message', id, role: assistant ? 'assistant' : 'user', content: [{ type: assistant ? 'output_text' : 'input_text', text }] } }),
}) + '\n'

export async function settledHistory(chats: Chats, key: string) {
  for (let i = 0; i < 2000; i++) {
    const chat = chats.chat(key)
    if (chat.history?.error) throw new Error(chat.history.error)
    if (!chat.history?.rebuilding) return chat
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('History never settled')
}
