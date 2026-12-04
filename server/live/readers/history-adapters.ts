// Only the existing three chat readers. A turn boundary is NOT a checkpoint for Claude or Codex.
import { ClaudeReader, type ClaudeCheckpoint } from './claude.ts'
import { CodexReader, type CodexCheckpoint } from './codex.ts'
import { PiReader, type PiCheckpoint } from './pi.ts'
import type { CliQuestionItem, Reader } from './types.ts'

export type HistoryKind = 'pi' | 'claude' | 'codex'
export interface HistoryReader extends Reader {
  checkpoint(file: string): unknown
  restore(file: string, state: unknown): void
}
export interface HistoryAdapter {
  kind: HistoryKind
  create(): HistoryReader
  valid(state: unknown): boolean
  /** Only Pi has a proven record-local reverse replay algorithm. */
  reverse: boolean
  answered(state: unknown, id: string): boolean
  question(state: unknown): { id: string; items: CliQuestionItem[] } | undefined
}

const object = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string')
const pairs = (v: unknown, value: (v: unknown) => boolean): boolean => Array.isArray(v) && v.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string' && value(p[1]))
const questions = (v: unknown) => pairs(v, (items) => Array.isArray(items) && items.every((q) => object(q) && typeof q.question === 'string' && typeof q.multiSelect === 'boolean' && typeof q.allowCustom === 'boolean' && Array.isArray(q.options) && q.options.every((o: unknown) => object(o) && typeof o.label === 'string')))
const piState = (v: unknown): v is PiCheckpoint => object(v) && typeof v.session === 'boolean' && typeof v.ended === 'boolean'
const claudeState = (v: unknown): v is ClaudeCheckpoint => object(v) && typeof v.session === 'boolean' && typeof v.ended === 'boolean' &&
  pairs(v.replies, strings) && v.replies.length <= 20 && questions(v.questions) && strings(v.asked) && strings(v.open) && strings(v.seen) && v.seen.length <= 1000 &&
  pairs(v.steps, (s) => object(s) && typeof s.tool === 'string' && typeof s.title === 'string' && (s.test === undefined || typeof s.test === 'boolean')) && v.steps.length <= 200 &&
  (v.tasks === undefined || typeof v.tasks === 'string') && (v.command === undefined || (object(v.command) && typeof v.command.text === 'string' && Number.isFinite(v.command.at)))
const codexState = (v: unknown): v is CodexCheckpoint => object(v) && typeof v.session === 'boolean' && typeof v.items === 'boolean' && questions(v.questions) && strings(v.asked) && strings(v.calls) && pairs(v.open, (how) => how === 'output' || how === 'next-user')

function adapter<S>(kind: HistoryKind, create: () => Reader & { checkpoint(file: string): S; restore(file: string, state: S): void }, valid: (state: unknown) => state is S, answered: (state: S, id: string) => boolean, question: (state: S) => { id: string; items: CliQuestionItem[] } | undefined, reverse = false): HistoryAdapter {
  return { kind, reverse, valid, answered: (state, id) => valid(state) && answered(state, id), question: (state) => valid(state) ? question(state) : undefined, create: () => {
    const reader = create()
    return {
      cli: kind,
      parse: (lines, file) => reader.parse(lines, file),
      checkpoint: (file) => reader.checkpoint(file),
      restore: (file, state) => {
        if (!valid(state)) throw new Error('Invalid history checkpoint')
        reader.restore(file, state)
      },
    }
  } }
}
const lastQuestion = (s: { questions: [string, CliQuestionItem[]][] }) => {
  const last = s.questions.at(-1)
  return last && { id: last[0], items: last[1] }
}
const adapters = {
  pi: adapter('pi', () => new PiReader(), piState, () => false, () => undefined, true),
  claude: adapter('claude', () => new ClaudeReader(), claudeState, (s, id) => s.asked.includes(id) && !s.open.includes(id), lastQuestion),
  codex: adapter('codex', () => new CodexReader(), codexState, (s, id) => s.asked.includes(id) && !s.open.some(([open]) => open === id), lastQuestion),
}
export function historyAdapter(kind: string): HistoryAdapter | undefined {
  if (kind === 'claude-code' || kind === 'claudecode') return adapters.claude
  return Object.hasOwn(adapters, kind) ? adapters[kind as HistoryKind] : undefined
}
