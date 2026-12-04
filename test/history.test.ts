// Real-file history seam. Large fixtures and work accounting run on CI, never on the live machine.
import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileHistory, HISTORY_PIECE, HISTORY_RECENT } from '../server/live/readers/history.ts'
import { historyAdapter } from '../server/live/readers/history-adapters.ts'
import { record } from './history-fixtures.ts'

const dirs: string[] = []
const fixture = () => {
  const dir = mkdtempSync(join(tmpdir(), 'all-history-'))
  dirs.push(dir)
  return { file: join(dir, 'session.jsonl'), cache: join(dir, 'cache') }
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const finish = (h: FileHistory) => {
  for (let i = 0; h.behind && i < 1000; i++) expect(h.step().bytes).toBeLessThanOrEqual(HISTORY_PIECE)
  expect(h.error).toBeUndefined()
  expect(h.behind).toBe(false)
}
const words = (h: FileHistory) => h.recent.flatMap(({ event }) => event.kind === 'user' || event.kind === 'agent' ? [event.text] : [])

for (const kind of ['claude', 'codex'] as const) describe(`${kind} validated file history`, () => {
  const history = (f: ReturnType<typeof fixture>) => new FileHistory(f.file, f.cache, historyAdapter(kind)!)
  test('cold construction does no parse; warm cache restores without parse and append reuses a verified checkpoint', () => {
    const f = fixture()
    writeFileSync(f.file, record(kind, 'u', 'Hello') + record(kind, 'a', 'Reply', true))
    const cold = history(f)
    expect(cold.parsedBytes).toBe(0)
    expect(words(cold)).toEqual([])
    finish(cold)
    const warm = history(f)
    finish(warm)
    expect(warm.parsedBytes).toBe(0)
    expect(words(warm)).toEqual(['Hello', 'Reply'])
    const tail = record(kind, 'tail', 'Latest')
    appendFileSync(f.file, tail)
    warm.refresh()
    expect(words(warm)).toEqual([])
    finish(warm)
    expect(warm.parsedBytes).toBe(Buffer.byteLength(tail))
    expect(words(warm)).toEqual(['Hello', 'Reply', 'Latest'])
  })

  test('a temporary zero quota restores an unchanged independently cached window without a BOF parse', () => {
    const f = fixture()
    writeFileSync(f.file, Array.from({ length: 2200 }, (_, i) => record(kind, `m-${i}`, `Message ${i}`)).join(''))
    const h = history(f)
    finish(h)
    const parsed = h.parsedBytes
    const recent = h.recent
    h.retain(0)
    expect(h.recent).toEqual([])
    h.retain(HISTORY_RECENT)
    finish(h)
    expect(h.parsedBytes).toBe(parsed)
    expect(h.recent).toEqual(recent)
  })

  test('same-size rewrite, rewritten prefix plus append, truncation and replacement invalidate only that file', () => {
    const f = fixture(), other = fixture()
    writeFileSync(f.file, record(kind, 'u', 'Before'))
    writeFileSync(other.file, record(kind, 'o', 'Unrelated'))
    const h = history(f), independent = history(other)
    finish(h); finish(independent)
    const st = statSync(f.file)
    writeFileSync(f.file, record(kind, 'u', 'After!'))
    utimesSync(f.file, st.atime, st.mtime)
    h.refresh()
    expect(words(h)).toEqual([])
    finish(h)
    expect(words(h)).toEqual(['After!'])
    writeFileSync(f.file, record(kind, 'u', 'Edited') + record(kind, 'extra', 'Appended'))
    h.refresh(); finish(h)
    expect(words(h)).toEqual(['Edited', 'Appended'])
    writeFileSync(f.file, record(kind, 'small', 'Short'))
    h.refresh(); finish(h)
    expect(words(h)).toEqual(['Short'])
    writeFileSync(`${f.file}.new`, record(kind, 'replace', 'New inode'))
    renameSync(`${f.file}.new`, f.file)
    h.refresh(); finish(h)
    expect(words(h)).toEqual(['New inode'])
    const restored = history(other)
    finish(restored)
    expect(restored.parsedBytes).toBe(0)
    expect(words(restored)).toEqual(['Unrelated'])
  })

  test('partial UTF-8/CRLF records resume after cache restore and concurrent changes cancel the generation', async () => {
    const f = fixture()
    const tail = Buffer.from(record(kind, 'last', 'å 👋 café').replace('\n', '\r\n'))
    const split = tail.indexOf(Buffer.from('👋')) + 2
    writeFileSync(f.file, Buffer.concat([Buffer.from(record(kind, 'first', 'First') + 'null\nbad json\n'), tail.subarray(0, split)]))
    const h = history(f)
    for (let i = 0; h.behind && i < 1000; i++) h.step(7)
    expect(words(h)).toEqual(['First'])
    const warm = history(f)
    finish(warm)
    appendFileSync(f.file, tail.subarray(split))
    warm.refresh(); finish(warm)
    expect(words(warm)).toEqual(['First', 'å 👋 café'])
    const request = warm.older(undefined, warm.generation, 1)
    writeFileSync(f.file, record(kind, 'replacement', 'Changed during page'))
    expect((await request).reset).toBe(true)
    expect(words(warm)).toEqual([])
    finish(warm)
    expect(words(warm)).toEqual(['Changed during page'])
  })

  test('a tool-output read rejects a concurrent rewrite instead of trusting an old byte offset', async () => {
    const f = fixture()
    const result = (text: string) => JSON.stringify(kind === 'claude'
      ? { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool', content: text }] } }
      : { type: 'response_item', payload: { type: 'function_call_output', call_id: 'tool', output: text } }) + '\n'
    writeFileSync(f.file, result('Original output'))
    const h = history(f)
    finish(h)
    expect(await h.output(0, 'tool', h.generation)).toBe('Original output')
    const request = h.output(0, 'tool', h.generation)
    writeFileSync(f.file, result('Replaced output'))
    expect(await request).toBeUndefined()
    h.refresh(); finish(h)
    expect(await h.output(0, 'tool', h.generation)).toBe('Replaced output')
  })

  test('append and rewrite between rebuild pieces discard the old generation without exposing its events', () => {
    const f = fixture()
    writeFileSync(f.file, record(kind, 'old', 'x'.repeat(3 << 20)))
    const h = history(f)
    h.step(4096)
    const generation = h.generation
    appendFileSync(f.file, record(kind, 'tail', 'Appended during rebuild'))
    h.step(4096)
    expect(h.generation).not.toBe(generation)
    expect(words(h)).toEqual([])
    writeFileSync(f.file, record(kind, 'replacement', 'Replacement during rebuild'))
    h.refresh(); finish(h)
    expect(words(h)).toEqual(['Replacement during rebuild'])
  })

  test('cache corruption/version misses and an unwritable cache cannot prevent viewing authoritative history', () => {
    const f = fixture()
    writeFileSync(f.file, record(kind, 'u', 'Authoritative'))
    const h = history(f)
    finish(h)
    const entry = join(f.cache, readdirSync(f.cache)[0]!)
    for (const bad of ['{broken', JSON.stringify({ version: 999 }), readFileSync(entry, 'utf8').replace('Authoritative', 'Fabricated')]) {
      writeFileSync(entry, bad)
      const next = history(f)
      finish(next)
      expect(words(next)).toEqual(['Authoritative'])
      expect(next.parsedBytes).toBeGreaterThan(0)
    }
    writeFileSync(`${f.file}.blocked`, 'not a directory')
    const blocked = new FileHistory(f.file, `${f.file}.blocked`, historyAdapter(kind)!)
    finish(blocked)
    expect(words(blocked)).toEqual(['Authoritative'])
  })

  test('54 MiB cold history yields, never publishes an old beginning, retains 2000 events and pages in source order', async () => {
    const f = fixture()
    const padding = (JSON.stringify({ type: 'bookkeeping', data: 'x'.repeat((1 << 20) - 100) }) + '\n').repeat(54)
    const text = record(kind, 'head', 'Old beginning') + padding + Array.from({ length: 2300 }, (_, i) => record(kind, `m${i}`, `Message ${i}`)).join('')
    writeFileSync(f.file, text)
    const h = history(f)
    h.step()
    expect(h.rebuilding).toBe(true)
    expect(words(h)).not.toContain('Old beginning')
    finish(h)
    expect(h.recent).toHaveLength(HISTORY_RECENT)
    const generation = h.generation
    let all = h.recent.map((x) => x.event)
    let before = h.before
    while (before) {
      const page = await h.older(before, generation, 499)
      expect(page.reset).toBeUndefined()
      expect(page.events.length).toBeLessThanOrEqual(499)
      all = [...page.events.map((x) => x.event), ...all]
      before = page.before
    }
    expect(all.flatMap((e) => e.kind === 'user' ? [e.text] : [])).toEqual(['Old beginning', ...Array.from({ length: 2300 }, (_, i) => `Message ${i}`)])
    expect(h.recent).toHaveLength(HISTORY_RECENT)
  }, 30_000)
})

test('Claude split replies and repeated usage keep their original position and canonical value across page cuts', async () => {
  const f = fixture()
  const row = (value: object) => JSON.stringify({ timestamp: '2025-01-01T00:00:00Z', ...value }) + '\n'
  writeFileSync(f.file, record('claude', 'u', 'Question') + row({ type: 'assistant', message: { id: 'reply', content: [{ type: 'text', text: 'First' }], usage: { input_tokens: 3 } } }) + record('claude', 'middle', 'Typed mid-turn') + row({ type: 'assistant', message: { id: 'reply', content: [{ type: 'text', text: 'Second' }], usage: { input_tokens: 3, output_tokens: 2 }, stop_reason: 'end_turn' } }))
  const h = new FileHistory(f.file, f.cache, historyAdapter('claude')!)
  finish(h)
  expect(words(h)).toEqual(['Question', 'First\n\nSecond', 'Typed mid-turn'])
  expect(h.tokens).toBe(5)
  let before
  let all: typeof h.recent = []
  do {
    const page = await h.older(before, h.generation, 1)
    expect(page.reset).toBeUndefined()
    all = [...page.events, ...all]
    before = page.before
  } while (before)
  expect(all.map((x) => x.event)).toEqual(h.recent.map((x) => x.event))
})
