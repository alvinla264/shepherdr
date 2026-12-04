// Derived live activity is not a second transcript window: old completed turns leave with their visible reply,
// while a still-open turn and running jobs survive the 2,000-event cap. Stored only in new Claude/Codex caches.
import { ActivityFold, type ActivityState } from '../activity.ts'
import { agentLines, stripHidden, yours } from '../chatlines.ts'
import type { LogEvent } from './types.ts'

export interface Flow {
  start?: { id: string; at: number }
  end?: { id: string; at: number }
  human: boolean
  landed: boolean
}
export interface HistoryContext { activity: ActivityState; flow: Flow }
export class ContextFold {
  activity: ActivityFold
  flow: Flow
  constructor(state?: HistoryContext) {
    this.activity = new ActivityFold(state?.activity)
    this.flow = state?.flow ?? { human: false, landed: false }
  }
  add(events: LogEvent[]) {
    this.activity.add(events)
    for (const e of events) {
      if (e.kind === 'session') this.flow = { human: false, landed: false }
      if (e.kind === 'turn-start') this.flow.start ??= { id: e.id, at: e.at }
      if (e.kind === 'turn-end') this.flow = { end: { id: e.id, at: e.at }, human: false, landed: false }
      if (e.kind === 'user' && this.flow.start && yours(e.text)) this.flow.human = true
      if (e.kind === 'agent' && this.flow.start && agentLines(stripHidden(e.text)).text) this.flow.landed = true
    }
  }
  retain(events: LogEvent[], turn?: string) { this.activity.retain(new Set(events.map((e) => e.id)), turn) }
  result(): HistoryContext { return { activity: this.activity.result(), flow: this.flow } }
}

const object = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const optionalString = (v: unknown) => v === undefined || typeof v === 'string'
const mark = (v: unknown) => v === undefined || (object(v) && typeof v.id === 'string' && Number.isFinite(v.at))
const where = (v: unknown) => v === undefined || (object(v) && typeof v.file === 'string' && Number.isSafeInteger(v.offset) && v.offset >= 0)
const step = (v: unknown) => object(v) && typeof v.id === 'string' && Number.isFinite(v.at) && ['run', 'read', 'edit', 'search', 'web', 'agent', 'other'].includes(v.kind) && typeof v.tool === 'string' && typeof v.title === 'string' && typeof v.doing === 'string' && where(v.where)
const turn = (v: unknown) => object(v) && typeof v.id === 'string' && Number.isFinite(v.at) && optionalString(v.reply) && optionalString(v.asked) && Array.isArray(v.steps) && v.steps.every(step)
export function validContext(v: unknown): v is HistoryContext {
  return object(v) && object(v.flow) && typeof v.flow.human === 'boolean' && typeof v.flow.landed === 'boolean' && mark(v.flow.start) && mark(v.flow.end) &&
    object(v.activity) && Array.isArray(v.activity.turns) && v.activity.turns.every(turn) && (v.activity.open === undefined || turn(v.activity.open)) &&
    Array.isArray(v.activity.jobs) && v.activity.jobs.every((j: unknown) => object(j) && typeof j.id === 'string' && Number.isFinite(j.at) && ['agent', 'shell', 'monitor'].includes(j.kind) && typeof j.title === 'string' && optionalString(j.log) && optionalString(j.output))
}
