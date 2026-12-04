// The task agent picked for a message: one '@label' in the words, inline, and the exact pair behind it. The label is the
// words' own text, so a caret, a phone's Backspace and a selection move it as they do any other word; these keep the
// pair beside it, move the label's place with the words before it, and take the pair away when an edit touches the label.
// What a coordinator is sent never carries the label: the validated pair rides beside the words, and the label is only
// what the bubbles show (where it was, in the catalog's own words).
import type { MentionRef, TaskAgentChoice } from '@shared/types.ts'

/** a mention picked in one message box: the pair, and where its '@label' starts in the words */
export interface Picked {
  pick: TaskAgentChoice
  start: number
}

/** what a pick shows in the words */
export const tokenOf = (label: string) => `@${label}`

/**
 * Where the caret types an @ mention, if it is in one: the @'s place in the words and what follows it, up to the first
 * space or @ (so ordinary words after it are the human's). Nothing when the @ is a pasted or literal one with words
 * after it: only what is typed at the caret counts.
 */
export function mentionAt(text: string, caret: number): { start: number; end: number; q: string } | null {
  const at = Math.max(0, caret)
  const m = /(^|\s)@([^\s@]*)$/.exec(text.slice(0, at))
  if (!m) return null
  const start = at - m[2].length - 1
  // the query runs on past the caret too (a caret moved into the middle of it): picking takes the whole token out
  return { start, end: at + (/^[^\s@]*/.exec(text.slice(at))?.[0].length ?? 0), q: m[2] }
}

/** the pairs a query matches: its CLI, model name or id, any case, spaces and dashes ignored (6.1-luna finds GPT-6.1-Luna) */
export function mentionMatches(all: TaskAgentChoice[], q: string): TaskAgentChoice[] {
  const raw = q.trim().toLowerCase()
  if (!raw) return all
  const flat = raw.replace(/[^a-z0-9]+/g, '')
  return all.filter((c) => {
    const words = [c.name, c.agent, c.provider ?? '', c.label, c.model ?? ''].join(' ').toLowerCase()
    return words.includes(raw) || (!!flat && words.replace(/[^a-z0-9]+/g, '').includes(flat))
  })
}

/** whether the words still hold this pick's label where it was put */
export function inWords(text: string, picked: Picked): boolean {
  return text.startsWith(tokenOf(picked.pick.label), picked.start)
}

/**
 * Where the words hold a pick's label when something other than the box's own edits moved them (dictation, a draft coming
 * back): its one occurrence as a word of its own. None when they hold none or more than one, so the pair goes instead of
 * riding on a look-alike.
 */
export function refind(text: string, label: string): number | null {
  const token = tokenOf(label)
  const at = text.indexOf(token)
  if (at < 0 || text.indexOf(token, at + 1) >= 0) return null
  return at === 0 || /\s/.test(text[at - 1]) ? at : null
}

/**
 * The words with a picked label taken out at [start, start + length), and where it goes back: the space on its left
 * stays, and the one on its right goes when both sides have one, so the words either side are neither run together nor
 * left with two spaces. `fix` maps a place in the words to where that place went.
 */
export function tokenOut(text: string, start: number, length: number): { text: string; at: number; fix: (i: number) => number } {
  const before = text.slice(0, start)
  const after = text.slice(start + length)
  const dropRight = before.endsWith(' ') && after.startsWith(' ')
  const gone = length + (dropRight ? 1 : 0)
  return {
    text: before + (dropRight ? after.slice(1) : after),
    at: Math.min(start, before.length),
    fix: (i) => (i <= start ? i : i >= start + length ? Math.max(start, i - gone) : start),
  }
}

/**
 * A pick put into the words: the typed '@query' at [start, end) becomes the pair's '@label', and the earlier pick's
 * label comes out first, so one message box holds one mention at a time. Returns the new words and where the label starts.
 */
export function placePick(text: string, query: { start: number; end: number }, label: string, former?: { start: number; length: number }): { text: string; start: number } {
  let words = text
  let start = query.start
  let end = Math.max(query.end, query.start)
  if (former && former.length) {
    const out = tokenOut(words, former.start, former.length)
    words = out.text
    start = out.fix(start)
    end = out.fix(end)
  }
  const token = tokenOf(label)
  const from = Math.max(0, Math.min(start, words.length))
  const to = Math.max(from, Math.min(end, words.length))
  return { text: words.slice(0, from) + token + words.slice(to), start: from }
}

/**
 * Where the pick sits after an edit: its label moves with the words before it, and an edit that touches any of it takes
 * the whole pick away (null), so no pair is ever sent beside words that no longer show its label. `caret` (where the box
 * left it) says which part of a repeated label a deletion took: `@Luna @Luna` → `@Luna` with the caret at 0 took the
 * first one, with it after the first one took the second, and the two texts alone cannot tell.
 */
export function afterEdit(before: string, after: string, start: number, length: number, caret?: number): number | null {
  if (before === after) return start
  const end = start + length
  const delta = after.length - before.length
  // a deletion says where it began by where the caret is left; taken only when it rebuilds the words exactly, so a
  // selection replaced by shorter words is still read as the edit it is
  const cut = delta < 0 && caret !== undefined && before.slice(0, caret) + before.slice(caret - delta) === after ? ([caret, caret - delta] as const) : null
  // what the edit changed otherwise: the words untouched before it and after it
  let head = 0
  let tail = 0
  if (!cut) {
    while (head < before.length && head < after.length && before[head] === after[head]) head++
    while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++
  }
  const took = cut ?? [head, before.length - tail]
  // the edit ended before the label: the label and its place move with the words before it
  if (took[1] <= start) return start + delta
  // it began after the label: nothing of the label moved
  if (took[0] >= end) return start
  return null
}

/**
 * What Send hands over: the words without the picked label (the pair goes as the structured pick beside them), and where
 * the label goes back in the bubble. A pick the words no longer hold is no pick at all.
 */
export function sentWords(text: string, picked?: Picked): { text: string; mention?: MentionRef } {
  if (!picked) return { text }
  if (!inWords(text, picked)) return { text }
  const out = tokenOut(text, picked.start, tokenOf(picked.pick.label).length)
  // the words are sent trimmed: the label's place moves with the spaces the trim takes off
  const lead = out.text.length - out.text.trimStart().length
  const words = out.text.trim()
  return { text: words, mention: { at: Math.max(0, Math.min(out.at - lead, words.length)), label: picked.pick.label } }
}

/** a word of its own (a letter, a digit, an underscore): what a label must not be run into, as punctuation needs no space */
const wordy = (c: string | undefined) => !!c && /[\p{L}\p{N}_]/u.test(c)

/** a message's words with its picked mention put back inline: the label goes at its place, with the space that keeps it a
 *  word of its own (the words themselves were sent without it) */
export function mentionParts(text: string, mention: MentionRef): { before: string; label: string; after: string } {
  const at = Math.max(0, Math.min(mention.at, text.length))
  return {
    before: text.slice(0, at) + (wordy(text[at - 1]) ? ' ' : ''),
    label: tokenOf(mention.label),
    after: (wordy(text[at]) ? ' ' : '') + text.slice(at),
  }
}
