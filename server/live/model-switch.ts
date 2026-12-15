// Changing a chat's model on the agent that runs now, rather than starting another one. Only a CLI that takes the exact
// model at its prompt and writes the change into this session's own transcript can do it in place; the others need a
// restart, which the screen asks about first. The chat's model button reads this, and source.ts applies it.
import type { ChatModelChoice } from '../../shared/types.ts'
import { findModel, modelsOf, type Model } from './models.ts'

/** the command that takes an exact model id at the running CLI's prompt. Only CLIs Shepherdr can check afterwards are
 *  here: pi resolves a provider/model reference itself and appends a model_change entry to this session's transcript. */
const IN_PLACE: Record<string, (id: string) => string> = {
  pi: (id) => `/model ${id}`,
}

/** this run's identity: a restart, resume or replacement makes a list drawn for it stale */
export function runtimeToken(r: { launchId?: string; sessionId?: string; started?: number } | undefined): string {
  return r ? [r.launchId ?? '', r.sessionId ?? '', r.started ?? 0].join('|') : ''
}

/** the exact model an observation names: pi records modelId and provider apart, the catalogue joins them */
export const runtimeModel = (rt?: { provider?: string; model?: string }) => (rt?.model ? (rt.provider ? `${rt.provider}/${rt.model}` : rt.model) : undefined)

/** a model id without its provider (pi records modelId on its own, provider beside it) */
export const bareModel = (id: string) => (id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id)

/** every model a CLI offers: the ones its menu lists, and older ones it still takes */
export function allModels(kind: string): Model[] {
  const c = modelsOf(kind)
  return c ? [...c.models, ...(c.others ?? [])] : []
}

/** this exact model can change in place: its CLI takes it by id, and the transcript names one model only. pi writes
 *  modelId without its provider, so a name two providers share cannot be verified as the one picked. */
export function inPlaceModel(kind: string, model?: string): boolean {
  if (!IN_PLACE[kind] || !model) return false
  const found = allModels(kind).find((m) => m.id === model)
  if (!found) return false
  return allModels(kind).filter((m) => bareModel(m.id) === bareModel(found.id)).length === 1
}

/** the command that changes this model in place, or nothing when it needs a restart */
export const modelCommand = (kind: string, model: string) => (inPlaceModel(kind, model) ? IN_PLACE[kind](model) : undefined)

/** whether what the CLI reports running on names this exact catalogue model (pi reports its id without its provider) */
export function namesModel(kind: string, observed: string | undefined, model: string): boolean {
  const want = findModel(kind, model)
  const got = findModel(kind, observed)
  return !!want && !!got && want.id === got.id
}

/** what the model menu offers: the CLI's own list, and the model it is on when that is an older one it still takes
 *  (as the restart sheet offers it), each with whether it can change in place */
export function modelChoices(kind: string, on?: string): ChatModelChoice[] {
  const c = modelsOf(kind)
  if (!c) return []
  const current = on ? allModels(kind).find((m) => m.id === on) : undefined
  const list = c.models.some((m) => m.id === current?.id) ? c.models : [...c.models, ...(current ? [current] : [])]
  return list.map((m) => ({ id: m.id, label: m.label, efforts: m.efforts, ...(inPlaceModel(kind, m.id) ? { inPlace: true } : {}) }))
}
