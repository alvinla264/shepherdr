import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiHistory, PI_PIECE, PI_RECENT } from '../server/live/readers/pi-history.ts'
import { PiReader } from '../server/live/readers/pi.ts'

const dirs: string[] = []
const fixture = () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-history-'))
  dirs.push(dir)
  return { file: join(dir, 'session.jsonl'), cache: join(dir, 'cache') }
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const line = (id: string, text: string, role = 'user') => JSON.stringify({ type: 'message', id, message: { role, content: text, stopReason: role === 'assistant' ? 'stop' : undefined, usage: { totalTokens: 7 } } }) + '\n'
const finish = (h: PiHistory) => {
  for (let i = 0; h.behind && i < 500; i++) expect(h.step().bytes).toBeLessThanOrEqual(PI_PIECE)
  expect(h.behind).toBe(false)
}
const words = (h: PiHistory) => h.recent.filter((x) => x.event.kind === 'user' || x.event.kind === 'agent').map((x) => 'text' in x.event ? x.event.text : '')

describe('disposable Pi history', () => {
  test('an unchanged file restores its cache without parsing the transcript, then appends from the checkpoint', () => {
    const { file, cache } = fixture()
    writeFileSync(file, line('u', 'Hello') + line('a', 'Done', 'assistant'))
    const first = new PiHistory(file, cache)
    finish(first)
    const warm = new PiHistory(file, cache)
    finish(warm)
    expect(warm.parsedBytes).toBe(0)
    expect(words(warm)).toEqual(['Hello', 'Done'])
    appendFileSync(file, line('b', 'Retry', 'assistant'))
    warm.refresh()
    expect(words(warm)).toEqual([]) // never show the unvalidated prefix
    finish(warm)
    expect(words(warm)).toEqual(['Hello', 'Done', 'Retry'])
    expect(warm.recent.some((x) => x.event.id === 'start-b')).toBe(true)
    expect(warm.tokens).toBe(14)
  })

  test('a long human-owned pending turn recovers flow beyond the cap without changing the Pi v1 cache shape', () => {
    const { file, cache } = fixture()
    const progress = Array.from({ length: 2200 }, (_, i) => JSON.stringify({ type: 'message', id: `a${i}`, message: { role: 'assistant', content: '', stopReason: 'toolUse', usage: { totalTokens: 1 } } }) + '\n').join('')
    writeFileSync(file, line('human', 'Original human request') + progress)
    const cold = new PiHistory(file, cache)
    finish(cold)
    expect(cold.recent).toHaveLength(PI_RECENT)
    expect(cold.context?.flow).toMatchObject({ start: { id: 'start-human' }, human: true })
    const entry = JSON.parse(readFileSync(join(cache, readdirSync(cache)[0]!), 'utf8'))
    const payload = JSON.parse(entry.payload)
    expect(payload.context).toBeUndefined()
    expect(payload.owners).toBeUndefined()
    expect(payload.reader).toBeUndefined()
    expect(payload.state).toEqual({ session: false, ended: false })
    const warm = new PiHistory(file, cache)
    warm.step()
    expect(warm.recent).toHaveLength(PI_RECENT) // verified messages first, while extra flow context rebuilds
    expect(warm.rebuilding).toBe(true)
    finish(warm)
    expect(warm.context?.flow).toMatchObject({ start: { id: 'start-human' }, human: true })
    const parsed = warm.parsedBytes
    const tail = JSON.stringify({ type: 'message', id: 'tail', message: { role: 'assistant', content: 'Still working', stopReason: 'toolUse' } }) + '\n'
    appendFileSync(file, tail)
    warm.refresh(); finish(warm)
    expect(warm.parsedBytes - parsed).toBe(Buffer.byteLength(tail))
    expect(warm.context?.flow.human).toBe(true)
  })

  test('a 54 MiB in-place rewrite invalidates only its own cache, including restored mtime', () => {
    const a = fixture(), b = fixture()
    const padding = JSON.stringify({ type: 'message', message: { role: 'toolResult', content: 'x'.repeat((1 << 20) - 100) } }) + '\n'
    const body = padding.repeat(54)
    writeFileSync(a.file, line('u', 'old head') + body + line('a', 'old tail', 'assistant'))
    writeFileSync(b.file, line('b', 'unrelated'))
    const old = new PiHistory(a.file, a.cache), other = new PiHistory(b.file, b.cache)
    finish(old); finish(other)
    const previous = statSync(a.file)
    writeFileSync(a.file, line('u', 'new head') + body + line('a', 'new tail', 'assistant'))
    utimesSync(a.file, previous.atime, previous.mtime)
    const changed = new PiHistory(a.file, a.cache), unchanged = new PiHistory(b.file, b.cache)
    expect(changed.rebuilding).toBe(true)
    expect(words(changed)).toEqual([])
    for (let i = 0; i < 4; i++) changed.step()
    expect(changed.pastInitialBudget).toBe(true)
    expect(changed.rebuilding).toBe(true)
    finish(unchanged)
    expect(unchanged.parsedBytes).toBe(0)
    expect(words(unchanged)).toEqual(['unrelated'])
    finish(changed)
    expect(words(changed)).toEqual(['new head', 'new tail'])
    expect(changed.parsedBytes).toBeGreaterThan(53 << 20)
  })

  test('a rewritten prefix plus append cannot be mistaken for an append-only cache hit', () => {
    const { file, cache } = fixture()
    writeFileSync(file, line('u', 'Original') + line('a', 'Old', 'assistant'))
    const h = new PiHistory(file, cache)
    finish(h)
    writeFileSync(file, line('u', 'Replaced') + line('a', 'New', 'assistant') + line('b', 'Appended'))
    h.refresh()
    expect(words(h)).toEqual([])
    finish(h)
    expect(words(h)).toEqual(['Replaced', 'New', 'Appended'])
  })

  test('truncation, replacement and append during rebuild cancel the old generation', () => {
    const { file, cache } = fixture()
    writeFileSync(file, line('old', 'x'.repeat(1 << 20)))
    const h = new PiHistory(file, cache)
    h.step(64)
    const first = h.generation
    writeFileSync(file, line('small', 'Truncated'))
    h.refresh()
    expect(h.generation).not.toBe(first)
    finish(h)
    expect(words(h)).toEqual(['Truncated'])
    const replacement = `${file}.new`
    writeFileSync(replacement, line('replacement', 'Replaced'))
    renameSync(replacement, file)
    h.refresh()
    h.step(32)
    appendFileSync(file, line('append', 'Arrived during rebuild'))
    h.refresh()
    expect(words(h)).toEqual([])
    finish(h)
    expect(words(h)).toEqual(['Replaced', 'Arrived during rebuild'])
  })

  test('UTF-8, CRLF, null/bad JSON and an incomplete final line work across tiny pieces and a cache restart', () => {
    const { file, cache } = fixture()
    const last = line('last', 'Not yet whole 👋')
    writeFileSync(file, line('one', 'å 👋 café').replace('\n', '\r\n') + 'null\nnot-json\n' + last.slice(0, -3))
    const h = new PiHistory(file, cache)
    for (let i = 0; h.behind && i < 500; i++) h.step(7)
    expect(words(h)).toEqual(['å 👋 café'])
    const warm = new PiHistory(file, cache)
    finish(warm)
    appendFileSync(file, last.slice(-3))
    warm.refresh(); finish(warm)
    expect(words(warm)).toEqual(['å 👋 café', 'Not yet whole 👋'])
  })

  test('a record larger than the initial budget is continued, never skipped', () => {
    const { file, cache } = fixture()
    writeFileSync(file, line('large', 'x'.repeat(9 << 20)) + line('tail', 'Latest'))
    const h = new PiHistory(file, cache)
    for (let i = 0; i < 4; i++) h.step()
    expect(h.pastInitialBudget).toBe(true)
    expect(h.rebuilding).toBe(true)
    finish(h)
    expect(words(h).map((s) => s.length)).toEqual([9 << 20, 6])
  })

  test('corrupt and unsupported disposable caches are misses; a cache write failure does not lose the source', () => {
    const { file, cache } = fixture()
    writeFileSync(file, line('u', 'Authoritative'))
    const h = new PiHistory(file, cache)
    finish(h)
    const entry = join(cache, readdirSync(cache)[0]!)
    for (const bad of ['{broken', JSON.stringify({ version: 999 }), readFileSync(entry, 'utf8').replace('Authoritative', 'Fabricated')]) {
      writeFileSync(entry, bad)
      const next = new PiHistory(file, cache)
      finish(next)
      expect(words(next)).toEqual(['Authoritative'])
      expect(next.parsedBytes).toBeGreaterThan(0)
    }
    const blocked = `${file}.not-a-directory`
    writeFileSync(blocked, 'blocked')
    const noCache = new PiHistory(file, blocked)
    finish(noCache)
    expect(words(noCache)).toEqual(['Authoritative'])
  })

  test('2000 retained events and older pages reproduce parser order, including cuts within a record', async () => {
    const { file, cache } = fixture()
    const text = Array.from({ length: 1700 }, (_, i) => line(`m${i}`, `Message ${i}`, i % 2 ? 'assistant' : 'user')).join('')
    writeFileSync(file, text)
    const expected = new PiReader().parse(text.trimEnd().split('\n').map((text, i, lines) => ({ text, offset: Buffer.byteLength(lines.slice(0, i).join('\n')) + (i ? 1 : 0) })), file)
    const h = new PiHistory(file, cache)
    finish(h)
    expect(h.recent).toHaveLength(PI_RECENT)
    let events = h.recent.map((x) => x.event)
    let before = h.before
    while (before) {
      const page = await h.older(before, h.generation, 23)
      expect(page.reset).toBeUndefined()
      expect(page.events.length).toBeLessThanOrEqual(23)
      events = [...page.events.map((x) => x.event), ...events]
      before = page.before
    }
    expect(events).toEqual(expected)
    expect(h.recent).toHaveLength(PI_RECENT)
  })

  test('runtime records do not let a reverse page skip an unresolved newer assistant', async () => {
    const { file, cache } = fixture()
    const runtime = Array.from({ length: 550 }, (_, i) => JSON.stringify({ type: 'model_change', modelId: `model-${i}` }) + '\n').join('')
    writeFileSync(file, line('user', 'Context') + runtime + line('assistant', 'Must not disappear', 'assistant'))
    const h = new PiHistory(file, cache)
    finish(h)
    const page = await h.older(undefined, h.generation)
    expect(page.events.some((x) => x.event.kind === 'agent' && x.event.text === 'Must not disappear')).toBe(true)
    let events = page.events.map((x) => x.event)
    let before = page.before
    while (before) {
      const older = await h.older(before, h.generation)
      events = [...older.events.map((x) => x.event), ...events]
      before = older.before
    }
    expect(events.filter((e) => e.kind === 'runtime')).toHaveLength(550)
    expect(events.filter((e) => e.kind === 'agent')).toHaveLength(1)
    // Exercise the same cutoff in the 2,000-event recent reverse scanner before its forward rebuild.
    writeFileSync(file, line('user', 'Context') + runtime.repeat(4) + line('assistant', 'Still recent', 'assistant'))
    h.refresh(); h.step()
    expect(h.recent).toHaveLength(PI_RECENT)
    expect(h.recent.some((x) => x.event.kind === 'agent' && x.event.text === 'Still recent')).toBe(true)
    finish(h)
  })

  test('reverse publication matches forward parsing even for retries with empty replies and tool records', () => {
    const { file, cache } = fixture()
    const text = line('u', 'User') + line('a', '', 'assistant') + line('tool', 'ignored', 'toolResult') + line('b', 'Retry', 'assistant') + line('c', 'Retry again', 'assistant')
    writeFileSync(file, text)
    let offset = 0
    const lines = text.trimEnd().split('\n').map((text) => { const row = { text, offset }; offset += Buffer.byteLength(text) + 1; return row })
    const expected = new PiReader().parse(lines, file)
    const h = new PiHistory(file, cache)
    h.step()
    expect(h.rebuilding).toBe(true)
    expect(h.recent.map((x) => x.event)).toEqual(expected)
    finish(h)
    expect(h.recent.map((x) => x.event)).toEqual(expected)
  })

  test('a change while an older page yields rejects the cursor instead of mixing snapshots', async () => {
    const { file, cache } = fixture()
    writeFileSync(file, Array.from({ length: 1200 }, (_, i) => line(`m${i}`, `Message ${i}`)).join(''))
    const h = new PiHistory(file, cache)
    finish(h)
    const request = h.older(h.before, h.generation)
    writeFileSync(file, line('new', 'New source'))
    expect((await request).reset).toBe(true)
    expect(words(h)).toEqual([])
  })
})
