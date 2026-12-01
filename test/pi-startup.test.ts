// Integration at the startup/readOn and chat-pagination seams. CI only: never run on the live machine.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'pi-startup-'))
process.env.SHEPHERDR_HOME = home
const { Chats } = await import('../server/live/chats.ts')
const { PiHistory } = await import('../server/live/readers/pi-history.ts')
afterAll(() => rmSync(home, { recursive: true, force: true }))

const line = (id: string, text: string, at = 0) => JSON.stringify({ type: 'message', id, timestamp: new Date(1_700_000_000_000 + at).toISOString(), message: { role: 'user', content: text } }) + '\n'
const cache = join(home, 'cache')
function chatsFor(records: Record<string, string[]>) {
  const agents = {
    record: (key: string) => records[key] ? { kind: 'pi', logs: records[key], started: 0 } : undefined,
    status: () => 'idle',
    background: () => undefined,
    reviewers: { list: () => [] },
    sentLately: () => [], waiting: () => [], typedSince: () => [], failedLately: () => [],
    holdOf: () => undefined, info: () => undefined, runtime: () => undefined, runtimeHook: () => undefined,
  }
  return new Chats(agents as never, (key) => key, () => 'You', cache)
}
const settled = async (chats: InstanceType<typeof Chats>, key: string) => {
  for (let i = 0; i < 1000; i++) {
    const c = chats.chat(key)
    if (!c.history?.rebuilding) return c
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('History never settled')
}

describe('Pi startup and browsing', () => {
  test('a 54 MiB rewrite does not block another agent using its independent valid cache', async () => {
    const a = join(home, 'large.jsonl'), b = join(home, 'small.jsonl')
    const padding = (JSON.stringify({ type: 'custom', data: 'x'.repeat((1 << 20) - 100) }) + '\n').repeat(54)
    writeFileSync(a, line('a', 'Before') + padding)
    writeFileSync(b, line('b', 'Unrelated agent'))
    for (const file of [a, b]) {
      const history = new PiHistory(file, cache)
      while (history.behind) history.step()
    }
    writeFileSync(a, line('a', 'After!') + padding + line('last', 'Verified recent message', 2))
    const chats = chatsFor({ a: [a], b: [b] })
    expect(chats.chat('a').messages).toEqual([]) // startup schedules, never parses a full transcript
    expect(chats.chat('a').history?.rebuilding).toBe(true)
    expect(chats.chat('b').messages).toEqual([])
    const small = await settled(chats, 'b')
    expect(small.messages.map((m) => m.text)).toEqual(['Unrelated agent'])
    expect(chats.chat('a').history?.rebuilding).toBe(true)
    const large = await settled(chats, 'a')
    expect(large.messages.map((m) => m.text)).toEqual(['After!', 'Verified recent message'])
    writeFileSync(a, line('changed', 'Only this chat changed'))
    const stale = chats.chat('a')
    expect(stale.messages).toEqual([])
    expect(stale.history?.rebuilding).toBe(true)
    expect(chats.chat('b').history?.rebuilding).toBeUndefined()
    expect(chats.chat('b').messages.map((m) => m.text)).toEqual(['Unrelated agent'])
    await settled(chats, 'a')
  }, 30_000)

  test('an unavailable newest session does not hide verified older sessions', async () => {
    const older = join(home, 'readable.jsonl'), missing = join(home, 'missing.jsonl')
    writeFileSync(older, line('readable', 'Still readable'))
    const chats = chatsFor({ partial: [older, missing] })
    for (let i = 0; i < 100; i++) {
      if (chats.chat('partial').messages.length) break
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    const c = chats.chat('partial')
    expect(c.messages.map((m) => m.text)).toEqual(['Still readable'])
    expect(c.history?.error).toContain('unavailable')
    expect(c.history?.rebuilding).toBe(true)
    writeFileSync(missing, line('back', 'Available again', 1))
    expect((await settled(chats, 'partial')).messages.map((m) => m.text)).toEqual(['Still readable', 'Available again'])
  })

  test('recent and paginated messages preserve transcript order across backwards clock jumps', async () => {
    const file = join(home, 'clock-jump.jsonl')
    writeFileSync(file, Array.from({ length: 1200 }, (_, i) => line(`clock${i}`, `Clock ${i}`, 1200 - i)).join(''))
    const chats = chatsFor({ clock: [file] })
    const c = await settled(chats, 'clock')
    expect(c.messages.map((m) => m.text)).toEqual(Array.from({ length: 1000 }, (_, i) => `Clock ${i + 200}`))
    const page = await chats.older('clock', c.history!.before!)
    expect(page.messages.map((m) => m.text)).toEqual(Array.from({ length: 200 }, (_, i) => `Clock ${i}`))
  })

  test('the recent window is chat-wide across sessions, with ordered on-demand older pages and stale-cursor rejection', async () => {
    const a = join(home, 'session-one.jsonl'), b = join(home, 'session-two.jsonl')
    writeFileSync(a, Array.from({ length: 1300 }, (_, i) => line(`a${i}`, `Older ${i}`, i)).join(''))
    writeFileSync(b, Array.from({ length: 300 }, (_, i) => line(`b${i}`, `Newer ${i}`, i + 1300)).join(''))
    const chats = chatsFor({ many: [a, b] })
    const c = await settled(chats, 'many')
    // Each user record is a start marker and a visible event: 2,000 recent events are 1,000 messages.
    expect(c.messages).toHaveLength(1000)
    expect(c.messages[0]?.text).toBe('Older 600')
    expect(c.messages.at(-1)?.text).toBe('Newer 299')
    const generation = c.history!.generation
    let before = c.history!.before
    let all = c.messages
    while (before) {
      const page = await chats.older('many', before)
      expect(page.generation).toBe(generation)
      expect(page.reset).toBeUndefined()
      all = [...page.messages, ...all]
      before = page.before
    }
    expect(all.map((m) => m.text)).toEqual([...Array.from({ length: 1300 }, (_, i) => `Older ${i}`), ...Array.from({ length: 300 }, (_, i) => `Newer ${i}`)])
    expect(chats.chat('many').messages).toHaveLength(1000)
    writeFileSync(a, line('replacement', 'Rewritten session'))
    expect((await chats.older('many', c.history!.before!)).reset).toBe(true)
    await settled(chats, 'many')
  })
})
