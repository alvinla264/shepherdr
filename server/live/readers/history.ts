// Disposable, file-local history. All transcript work is driven one PIECE at a time by Chats.readOn.
import { createHash, randomUUID, type Hash } from 'node:crypto'
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PiReader } from './pi.ts'
import { historyAdapter, type HistoryAdapter, type HistoryReader } from './history-adapters.ts'
import type { LogEvent } from './types.ts'
import { ContextFold, validContext, type HistoryContext } from './history-context.ts'
import { outputOf } from '../activity.ts'

export const HISTORY_PIECE = 2 << 20
export const HISTORY_RECENT = 2000
export const HISTORY_PAGE = 500
const PI_PIECE = HISTORY_PIECE, PI_RECENT = HISTORY_RECENT, PI_PAGE = HISTORY_PAGE
/** The first reverse search may need more work; it stays visibly rebuilding, never silently skips a record. */
export const HISTORY_RECENT_BUDGET = 8 << 20
const PI_RECENT_BUDGET = HISTORY_RECENT_BUDGET
const CACHE_MAX = 16 << 20
const VERSION = 1

type Stamp = { dev: string; ino: string; size: number; mtime: string; ctime: string }
export type PiPosition = { offset: number; end: number; index: number }
export type PiLocated = PiPosition & { event: LogEvent }
interface Cache {
  version: number
  file: string
  stamp: Stamp
  digest: string
  edge: string
  complete: number
  state: unknown
  /** Only the new Claude/Codex caches carry replacement anchors. Pi v1 stays byte-shape compatible. */
  reader?: string
  owners?: [string, Owner][]
  context?: HistoryContext
  recent: PiLocated[]
  window: number
  tokens: number
  runtime: LogEvent[]
}

const stampOf = (s: ReturnType<typeof statSync>): Stamp => {
  // Callers use bigint stats, preserving nanosecond changes even for same-size rewrites.
  const b = s as unknown as { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }
  return { dev: String(b.dev), ino: String(b.ino), size: Number(b.size), mtime: String(b.mtimeNs), ctime: String(b.ctimeNs) }
}
const stamp = (file: string) => stampOf(statSync(file, { bigint: true }) as unknown as ReturnType<typeof statSync>)
const same = (a?: Stamp, b?: Stamp) => !!a && !!b && JSON.stringify(a) === JSON.stringify(b)
const identity = (a: Stamp, b: Stamp) => a.dev === b.dev && a.ino === b.ino
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const position = (e: PiLocated): PiPosition => ({ offset: e.offset, end: e.end, index: e.index })
const merged = (a: PiLocated[], b: PiLocated[], limit: number): PiLocated[] => {
  if (!limit) return []
  const byPosition = new Map([...a, ...b].map((e) => [`${e.offset}:${e.index}`, e]))
  return [...byPosition.values()].sort((a, b) => a.offset - b.offset || a.index - b.index).slice(-limit)
}

/** A stable piece from the named file, not a descriptor left behind by a replacement. */
function readPiece(file: string, expected: Stamp, from: number, length: number): Buffer {
  let fd: number | undefined
  try {
    if (!same(stamp(file), expected)) throw new Error('Transcript changed')
    fd = openSync(file, 'r')
    if (!same(stampOf(fstatSync(fd, { bigint: true }) as unknown as ReturnType<typeof statSync>), expected)) throw new Error('Transcript replaced')
    const data = Buffer.alloc(length)
    let got = 0
    while (got < length) {
      const n = readSync(fd, data, got, length - got, from + got)
      if (!n) throw new Error('Transcript truncated')
      got += n
    }
    if (!same(stampOf(fstatSync(fd, { bigint: true }) as unknown as ReturnType<typeof statSync>), expected) || !same(stamp(file), expected)) throw new Error('Transcript changed')
    return data
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function edge(file: string, s: Stamp): string {
  const n = Math.min(s.size, 4096)
  return sha(Buffer.concat([readPiece(file, s, 0, n), readPiece(file, s, Math.max(0, s.size - n), n)]))
}

interface Owner extends PiPosition { tokens?: number }
const replacementKey = (e: LogEvent) => e.kind === 'agent' || e.kind === 'usage' ? `${e.kind}:${e.id}` : undefined

interface Row { offset: number; end: number; events: LogEvent[]; resolved: boolean; id: string; at: number }

/** Reverse JSONL records. Fragments stay as buffers until the preceding newline is known (including UTF-8/CRLF). */
class Backward {
  pos: number
  done = false
  bytes = 0
  private trailing: boolean
  private end: number
  private fragments: Buffer[] = []
  private rows: Row[] = [] // newest first
  private pending?: Row
  private count = 0
  /** Resolved events newer than the unresolved assistant; older runtime records cannot justify dropping it. */
  private pendingNewer = 0

  constructor(private file: string, private source: Stamp, private limit: number, private before?: PiPosition) {
    this.pos = this.end = before?.end ?? source.size
    this.trailing = !before
    if (!this.pos) this.done = true
  }

  private line(data: Buffer, offset: number, end: number) {
    let value: any
    const text = data.toString('utf8').replace(/\r$/, '')
    try { value = JSON.parse(text) } catch { return }
    if (!value || typeof value !== 'object') return
    const role = value?.type === 'message' ? value.message?.role : undefined
    if (role === 'user' || role === 'assistant') {
      if (this.pending) {
        if (role === 'assistant' && value.message.stopReason && value.message.stopReason !== 'toolUse') {
          this.pending.events.unshift({ kind: 'turn-start', id: `start-${this.pending.id}`, at: this.pending.at })
        }
        this.pending.resolved = true
        this.count += this.selected(this.pending).length
      }
      this.pending = undefined
    }
    const reader = new PiReader()
    reader.restore(this.file, { session: offset !== 0, ended: false })
    const events = reader.parse([{ text, offset }], this.file)
    const row: Row = { offset, end, events, resolved: role !== 'assistant', id: String(value.id ?? `m${offset}`), at: Date.parse(value.timestamp ?? '') || (typeof value.message?.timestamp === 'number' ? value.message.timestamp : 0) }
    if (events.length || role === 'assistant') this.rows.push(row)
    if (role === 'assistant') { this.pending = row; this.pendingNewer = this.count }
    else this.count += this.selected(row).length
  }

  step(max: number): number {
    if (this.done) return 0
    const from = Math.max(0, this.pos - max)
    const data = readPiece(this.file, this.source, from, this.pos - from)
    this.bytes += data.length
    this.pos = from
    let right = data.length
    if (this.trailing) {
      const nl = data.lastIndexOf(10)
      if (nl < 0) {
        if (!from) this.done = true // the file consists only of an incomplete record
        return data.length
      }
      this.trailing = false
      this.end = from + nl + 1
      right = nl
    }
    for (let nl = data.lastIndexOf(10, right - 1); nl >= 0 && right > 0; nl = data.lastIndexOf(10, right - 1)) {
      const parts = [data.subarray(nl + 1, right), ...this.fragments.reverse()]
      this.line(parts.length === 1 ? parts[0]! : Buffer.concat(parts), from + nl + 1, this.end)
      this.fragments = []
      this.end = from + nl + 1
      right = nl
      if (this.count >= this.limit && (!this.pending || this.pendingNewer >= this.limit)) { this.done = true; break }
    }
    if (!this.done) {
      if (right) this.fragments.push(Buffer.from(data.subarray(0, right)))
      if (!from) {
        if (this.fragments.length) this.line(Buffer.concat(this.fragments.reverse()), 0, this.end)
        if (this.pending) this.pending.resolved = true // BOF: the parser's initial ended state is false
        this.fragments = []
        this.done = true
      }
    }
    return data.length
  }

  private selected(r: Row): PiLocated[] {
    return r.resolved ? r.events.map((event, index) => ({ event, offset: r.offset, end: r.end, index }))
      .filter((e) => !this.before || e.offset < this.before.offset || (e.offset === this.before.offset && e.index < this.before.index)) : []
  }

  result(): PiLocated[] {
    return this.rows.slice().reverse().flatMap((r) => this.selected(r)).slice(-this.limit)
  }
}

/** Forward checkpoint/digest rebuild, or tail-only parsing after a verified persisted prefix. */
class Forward {
  pos = 0
  complete = 0
  recent: PiLocated[] = []
  tokens = 0
  runtime: LogEvent[] = []
  reader: HistoryReader
  owners = new Map<string, Owner>()
  context?: ContextFold
  hash: Hash = createHash('sha256')
  hashFrom = 0
  private fragments: Buffer[] = []

  constructor(private file: string, readonly source: Stamp, public limit: number, private adapter: HistoryAdapter, cache?: Cache, hash?: Hash, private before?: PiPosition, private visit?: (events: LogEvent[]) => void, private requestedTurn?: string) {
    this.reader = adapter.create()
    this.context = new ContextFold(cache?.context && structuredClone(cache.context))
    if (cache && hash) {
      this.pos = this.complete = cache.complete
      this.reader.restore(file, cache.state)
      this.recent = [...cache.recent]
      this.owners = new Map(cache.owners)
      this.tokens = cache.tokens
      this.runtime = cache.runtime
      this.hash = hash
      this.hashFrom = cache.stamp.size
    }
  }

  get done() { return this.pos >= this.source.size }

  step(max: number): number {
    const start = this.pos
    const data = readPiece(this.file, this.source, start, Math.min(max, this.source.size - start))
    this.pos += data.length
    if (this.pos > this.hashFrom) this.hash.update(data.subarray(Math.max(0, this.hashFrom - start)))
    let from = 0
    for (let nl = data.indexOf(10); nl >= 0; nl = data.indexOf(10, from)) {
      const part = data.subarray(from, nl)
      const text = (this.fragments.length ? Buffer.concat([...this.fragments, part]) : part).toString('utf8').replace(/\r$/, '')
      const offset = this.complete
      this.complete = start + nl + 1
      this.fragments = []
      const events = this.reader.parse([{ text, offset }], this.file)
      this.visit?.(events)
      this.context?.add(events)
      events.forEach((event, index) => {
        let at: PiPosition = { offset, end: this.complete, index }
        const key = !this.adapter.reverse ? replacementKey(event) : undefined
        const owner = key ? this.owners.get(key) : undefined
        if (owner) at = owner
        if (event.kind === 'usage') this.tokens += event.tokens - (owner?.tokens ?? 0)
        if (key) this.owners.set(key, { ...at, ...(event.kind === 'usage' ? { tokens: event.tokens } : {}) })
        const selected = !this.before || at.offset < this.before.offset || (at.offset === this.before.offset && at.index < this.before.index)
        if (selected) {
          const i = owner ? this.recent.findIndex((x) => x.offset === at.offset && x.index === at.index) : -1
          if (i >= 0) this.recent[i] = { event, ...at }
          // A replacement belongs where the reply first appeared, never at the newer record's location.
          else if (!owner) this.recent.push({ event, ...at })

        }
        if (event.kind === 'runtime') {
          if (event.replace) this.runtime = []
          for (const field of ['model', 'effort'] as const) if (event.runtime[field] !== undefined) {
            this.runtime = this.runtime.filter((e) => e.kind !== 'runtime' || e.runtime[field] === undefined)
            this.runtime.push({ ...event, runtime: { source: 'session', at: event.at, [field]: event.runtime[field] } })
          }
        }
      })
      from = nl + 1
    }
    if (from < data.length) this.fragments.push(Buffer.from(data.subarray(from)))
    if (this.recent.length > this.limit) this.recent = this.limit ? this.recent.slice(-this.limit) : []
    this.context?.retain(this.recent.map((x) => x.event), this.requestedTurn)
    return data.length
  }
}

export class FileHistory {
  recent: PiLocated[] = []
  runtime: LogEvent[] = []
  tokens = 0
  /** Forward parse work at the cache seam (excludes bounded reverse search and fingerprint-only reads). */
  parsedBytes = 0
  error?: string
  private source?: Stamp
  private cached?: Cache
  private reverse?: Backward
  private forward?: Forward
  private verify?: { pos: number; hash: Hash }
  private loaded = false
  private ready = false
  private recentReady = false
  private cacheAttempted = false
  private limit = PI_RECENT
  private retryAt = 0
  private tailOnly = false
  private revision = 0
  private verifiedCount?: number
  /** Pi's derived flow stays in memory, never changes the existing v1 payload. */
  private verifiedContext?: HistoryContext
  private cachedContext?: HistoryContext

  constructor(readonly file: string, private dir: string, private adapter: HistoryAdapter = historyAdapter('pi')!) { this.refresh() }

  /** A page's question can have its answer outside that page. Only a verified EOF checkpoint can settle it. */
  answered(id: string): boolean {
    this.refresh()
    return this.ready && !!this.cached && same(this.cached.stamp, this.source) && this.adapter.answered(this.cached.state, id)
  }

  get context(): HistoryContext | undefined {
    return this.ready && this.cached && same(this.cached.stamp, this.source) ? this.verifiedContext ?? this.cached.context : undefined
  }

  openQuestion() {
    this.refresh()
    return this.ready && this.cached && same(this.cached.stamp, this.source) ? this.adapter.question(this.cached.state) : undefined
  }

  get generation(): string { return sha(JSON.stringify([this.source ?? 'missing', this.revision])) }
  get rebuilding() { return !this.ready || !this.recentReady }
  get behind() { return !!this.source && !this.error && this.rebuilding }
  /** Preserve an unchanged older file's allocation while a known small Claude/Codex tail revalidates. */
  get reservation() { return this.adapter.reverse ? undefined : this.verifiedCount }

  /** Allocate one chat's window across its files, newest first. Older files keep summaries, not event arrays. */
  retain(limit: number) {
    limit = Math.max(0, Math.min(PI_RECENT, limit))
    if (limit === this.limit) return false
    const grow = limit > this.limit
    this.limit = limit
    // A cursor issued before these events were displaced must not skip them after another file fills the cap.
    // Growing the window is overlap-safe; advancing its oldest edge is not, so invalidate only on actual loss.
    if (this.recent.length > limit) this.revision++
    this.recent = limit ? this.recent.slice(-limit) : []
    if (this.cached) { this.cached = { ...this.cached, recent: limit ? this.cached.recent.slice(-limit) : [], window: Math.min(this.cached.window, limit) } }
    if (this.forward) { this.forward.limit = limit; this.forward.recent = limit ? this.forward.recent.slice(-limit) : [] }
    if (grow && !this.adapter.reverse && this.ready) {
      // Quotas are not source invalidation. Reload the independently valid disk window instead of reparsing
      // an unrelated large file because an adjacent file temporarily reserved its space.
      this.cached = undefined
      this.cacheAttempted = this.loaded = this.ready = this.recentReady = false
      this.forward = this.reverse = this.verify = undefined
      return true
    }
    if (this.source && this.loaded) {
      this.reverse = limit && this.adapter.reverse ? new Backward(this.file, this.source, limit) : undefined
      // Without a record-local reverse invariant, replay from BOF with real checkpoint state.
      if (grow && !this.adapter.reverse && !this.forward) this.forward = new Forward(this.file, this.source, limit, this.adapter)
      if (grow) this.recentReady = false
      if (!limit) this.recentReady = true
    }
    return true
  }
  get before(): PiPosition | undefined { const first = this.recent[0]; return first && (first.offset > 0 || first.index > 0) ? position(first) : undefined }
  get pastInitialBudget() { return (this.reverse?.bytes ?? 0) >= PI_RECENT_BUDGET && !this.recentReady }

  /** Metadata only: callers can invalidate visible data immediately without parsing at startup. */
  refresh(): boolean {
    let next: Stamp | undefined
    try { next = stamp(this.file) } catch { /* unavailable, not an empty successful read */ }
    if ((this.source || this.error) && (same(next, this.source) || (!next && !this.source)) && (!this.error || Date.now() < this.retryAt)) return false
    const old = this.source
    this.source = next
    this.recent = []
    this.runtime = []
    this.tokens = 0
    this.verifiedContext = undefined
    this.ready = this.recentReady = this.tailOnly = false
    this.reverse = this.forward = this.verify = undefined
    this.loaded = false
    this.error = next ? undefined : 'Transcript unavailable; retrying.'
    this.retryAt = next ? 0 : Date.now() + 1000
    if (old && next && !identity(old, next)) { this.cached = undefined; this.cachedContext = undefined }
    return true
  }

  private piContext(c: Cache): HistoryContext | undefined {
    const events = c.recent.map((x) => x.event)
    const first = c.recent[0]
    if (!first && c.complete) return
    if ((first && (first.offset > 0 || first.index > 0)) && !events.some((e) => e.kind === 'turn-start' || e.kind === 'turn-end')) return
    const context = new ContextFold()
    context.add(events)
    return context.result()
  }

  private cachePath(s: Stamp) { return join(this.dir, `${sha(JSON.stringify([this.file, s.dev, s.ino]))}.json`) }

  private load(s: Stamp): Cache | undefined {
    try {
      const path = this.cachePath(s)
      if (statSync(path).size > CACHE_MAX) return
      const envelope = JSON.parse(readFileSync(path, 'utf8'))
      if (envelope.version !== VERSION || typeof envelope.payload !== 'string' || sha(envelope.payload) !== envelope.digest) return
      const c: Cache = JSON.parse(envelope.payload)
      if (c.version !== VERSION || c.file !== this.file || !identity(c.stamp, s) || !Number.isSafeInteger(c.stamp.size) || c.stamp.size < 0 ||
        !Number.isSafeInteger(c.complete) || c.complete < 0 || c.complete > c.stamp.size || !/^[a-f0-9]{64}$/.test(c.digest) ||
        !this.adapter.valid(c.state) || (this.adapter.kind !== 'pi' && (c.reader !== this.adapter.kind || !Array.isArray(c.owners) || !validContext(c.context))) || !Array.isArray(c.recent) || c.recent.length > PI_RECENT ||
        !Number.isSafeInteger(c.window) || c.window < 0 || c.window > PI_RECENT || !Number.isFinite(c.tokens) || c.tokens < 0 || !Array.isArray(c.runtime) || c.runtime.length > 2) return
      if (c.recent.some((e) => !Number.isSafeInteger(e.offset) || !Number.isSafeInteger(e.end) || !Number.isSafeInteger(e.index) || e.offset < 0 || e.end > c.complete || e.offset >= e.end || e.index < 0 || !e.event || typeof e.event.id !== 'string' || typeof e.event.kind !== 'string')) return
      if (c.owners?.some((p) => !Array.isArray(p) || p.length !== 2 || typeof p[0] !== 'string' || !p[1] || !Number.isSafeInteger(p[1].offset) || !Number.isSafeInteger(p[1].end) || !Number.isSafeInteger(p[1].index) || p[1].offset < 0 || p[1].end > c.complete || p[1].end <= p[1].offset || p[1].index < 0 || (p[1].tokens !== undefined && (!Number.isFinite(p[1].tokens) || p[1].tokens! < 0)))) return
      return c
    } catch { return }
  }

  private save(c: Cache) {
    let temp: string | undefined
    try {
      const payload = JSON.stringify(c)
      if (Buffer.byteLength(payload) > CACHE_MAX - 1024) return
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      const path = this.cachePath(c.stamp)
      temp = `${path}.${randomUUID()}.tmp`
      writeFileSync(temp, JSON.stringify({ version: VERSION, digest: sha(payload), payload }), { mode: 0o600 })
      renameSync(temp, path)
    } catch { /* disposable: a read-only/full cache directory must never prevent reading the source */ }
    finally { if (temp) try { unlinkSync(temp) } catch { /* renamed or never created */ } }
  }

  /** At most max transcript bytes. Cache reads and a bounded edge fingerprint are separate, non-parser work. */
  step(max = PI_PIECE): { bytes: number; changed: boolean } {
    max = Math.max(1, Math.min(PI_PIECE, max))
    this.refresh()
    const s = this.source
    if (!s || (this.ready && this.recentReady) || this.error) return { bytes: 0, changed: false }
    try {
      if (!this.loaded) {
        this.loaded = true
        if (!this.cacheAttempted || !this.cached || !identity(this.cached.stamp, s)) {
          this.cached = this.load(s)
          this.cacheAttempted = true
        }
        const c = this.cached
        if (c && same(c.stamp, s) && c.edge === edge(this.file, s)) {
          this.recent = this.limit ? c.recent.slice(-this.limit) : []
          this.cached = { ...c, recent: this.recent, window: Math.min(c.window, this.limit) }
          this.runtime = c.runtime
          this.tokens = c.tokens
          this.ready = true
          this.verifiedCount = this.recent.length
          this.verifiedContext = c.context
          this.recentReady = c.window >= this.limit
          if (this.adapter.reverse && this.limit) {
            this.verifiedContext = this.cachedContext ?? this.piContext(c)
            if (this.verifiedContext) this.cachedContext = this.verifiedContext
            else {
              // Pi v1 has no human/agent turn-ownership field. A long open turn with its marker outside the
              // cached window needs yielding context replay, not a guessed "own"/"over" status or a schema change.
              this.ready = false
              this.forward = new Forward(this.file, s, this.limit, this.adapter)
            }
          }
          if (!this.recentReady) {
            if (this.adapter.reverse) this.reverse = new Backward(this.file, s, this.limit)
            else this.forward = new Forward(this.file, s, this.limit, this.adapter)
          }
          return { bytes: 0, changed: true }
        }
        if (c && identity(c.stamp, s) && s.size > c.stamp.size) this.verify = { pos: 0, hash: createHash('sha256') }
        this.reverse = this.limit && this.adapter.reverse ? new Backward(this.file, s, this.limit) : undefined
        this.recentReady = !this.limit
      }
      if (!this.recentReady && this.reverse && (!this.verify || this.reverse.bytes < PI_RECENT_BUDGET)) {
        const bytes = this.reverse.step(max)
        if (!same(stamp(this.file), s)) throw new Error('Transcript changed')
        this.recent = this.reverse.result()
        this.recentReady = this.reverse.done
        if (this.recentReady && this.ready) this.reverse = undefined
        return { bytes, changed: true }
      }
      if (this.verify && this.cached) {
        const v = this.verify, c = this.cached
        const data = readPiece(this.file, s, v.pos, Math.min(max, c.stamp.size - v.pos))
        v.hash.update(data)
        v.pos += data.length
        if (v.pos === c.stamp.size) {
          const valid = v.hash.copy().digest('hex') === c.digest
          const context = c.context ?? (this.adapter.reverse ? this.cachedContext ?? this.piContext(c) : undefined)
          const resume = valid && (this.adapter.reverse || c.window >= this.limit) && (!this.adapter.reverse || !!context || !this.limit)
          this.forward = new Forward(this.file, s, this.limit, this.adapter, resume ? { ...c, context } : undefined, resume ? v.hash : undefined)
          this.tailOnly = resume
          if (valid && this.adapter.reverse) {
            this.recent = merged(c.recent, this.recent, this.limit)
            if (c.window >= this.limit) { this.recentReady = true; this.reverse = undefined }
          } else if (!valid) this.cached = undefined
          this.verify = undefined
        }
        return { bytes: data.length, changed: false }
      }
      this.forward ??= new Forward(this.file, s, this.limit, this.adapter)
      const bytes = this.forward.step(max)
      this.parsedBytes += bytes
      if (!same(stamp(this.file), s)) throw new Error('Transcript changed')
      if (this.tailOnly && this.adapter.reverse) this.recent = merged(this.recent, this.forward.recent, this.limit)
      if (this.forward.done) {
        if (!same(stamp(this.file), s)) throw new Error('Transcript changed')
        const f = this.forward
        const c: Cache = { version: VERSION, file: this.file, stamp: s, edge: edge(this.file, s), digest: f.hash.digest('hex'), complete: f.complete, state: f.reader.checkpoint(this.file), ...(this.adapter.kind === 'pi' ? {} : { reader: this.adapter.kind, owners: [...f.owners], context: f.context?.result() }), recent: this.cached && this.cached.window < this.limit && this.reverse?.done ? this.reverse.result() : f.recent, window: this.limit, tokens: f.tokens, runtime: f.runtime }
        this.cached = c
        this.recent = c.recent
        this.runtime = c.runtime
        this.tokens = c.tokens
        this.ready = this.recentReady = true
        this.verifiedCount = this.recent.length
        this.verifiedContext = this.cachedContext = f.context?.result()
        this.forward = undefined
        this.reverse = undefined
        this.save(c)
      }
      return { bytes, changed: this.tailOnly || this.ready }
    } catch {
      this.failed()
      return { bytes: 0, changed: true }
    }
  }

  private failed() {
    // Failed validation is never a cache hit. Retry through the next pull, not a busy background error loop.
    this.recent = []
    this.runtime = []
    this.tokens = 0
    this.verifiedContext = undefined
    this.ready = this.recentReady = false
    this.error = 'Transcript changed or could not be read; rebuilding.'
    this.retryAt = Date.now() + 1000
    this.revision++
    this.loaded = false
    this.reverse = this.forward = this.verify = undefined
  }

  /** Tool output uses the same snapshot checks and yielding pieces, not an unchecked offset in a rewritten file. */
  async output(offset: number, id: string, generation: string): Promise<string | undefined> {
    this.refresh()
    const s = this.source
    if (!s || generation !== this.generation || !Number.isSafeInteger(offset) || offset < 0 || offset >= s.size) return
    const parts: Buffer[] = []
    let at = offset
    try {
      while (at < s.size && at - offset < (8 << 20)) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        const bytes = readPiece(this.file, s, at, Math.min(PI_PIECE, s.size - at, (8 << 20) - (at - offset)))
        const nl = bytes.indexOf(10)
        parts.push(nl < 0 ? bytes : bytes.subarray(0, nl))
        at += bytes.length
        if (nl >= 0) {
          const out = outputOf(Buffer.concat(parts).toString('utf8'), id)
          if (!same(stamp(this.file), s) || generation !== this.generation) return
          return out
        }
      }
    } catch { this.failed(); this.refresh() }
  }

  /** Old-page turn/output requests replay on demand, without retaining all completed activity forever. */
  async activity(turn: string): Promise<HistoryContext | undefined> {
    this.refresh()
    const s = this.source
    // A requested old turn is always a forward replay: Pi's reverse scanner is for the newest window only.
    if (!s) return
    const scan = new Forward(this.file, s, 0, this.adapter, undefined, undefined, undefined, undefined, turn)
    try {
      while (!scan.done) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        scan.step(PI_PIECE)
      }
      if (!same(stamp(this.file), s)) { this.refresh(); return }
      return scan.context?.result()
    } catch { this.failed(); this.refresh(); return }
  }

  /** Handoff asks for the human's FIRST constraints, not whatever happens to remain in the recent window.
   * Request-local prefix work yields just like paging and never installs old events as current history. */
  async firstUsers(enough: (users: LogEvent[]) => boolean): Promise<{ events: LogEvent[]; reset?: boolean }> {
    this.refresh()
    const s = this.source
    if (!s) return { events: [], reset: true }
    const events: LogEvent[] = []
    let satisfied = false
    const scan = new Forward(this.file, s, 0, this.adapter, undefined, undefined, undefined, (row) => {
      if (satisfied) return
      for (const e of row) if (e.kind === 'user') events.push(e)
    })
    try {
      while (!scan.done && !satisfied) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        scan.step(PI_PIECE)
        satisfied = enough(events)
      }
      if (!same(stamp(this.file), s)) { this.refresh(); return { events: [], reset: true } }
      return { events }
    } catch { this.failed(); this.refresh(); return { events: [], reset: true } }
  }

  /** A cursor belongs only to this file snapshot. Older pages are request-local, never retained recent history. */
  async older(before: PiPosition | undefined, generation: string, limit = PI_PAGE): Promise<{ events: PiLocated[]; before?: PiPosition; context?: HistoryContext; reset?: boolean }> {
    this.refresh()
    const s = this.source
    if (!s || generation !== this.generation || (before && (!Number.isSafeInteger(before.offset) || !Number.isSafeInteger(before.end) || !Number.isSafeInteger(before.index) || before.offset < 0 || before.end <= before.offset || before.end > s.size || before.index < 0))) return { events: [], reset: true }
    limit = Math.max(1, Math.min(PI_PAGE, limit))
    // Claude/Codex carry dependencies across turns. A request-local BOF replay is the safe fallback for old
    // pages; it keeps only the requested window, but continues to EOF to reconcile later split-reply updates.
    const scan = this.adapter.reverse ? new Backward(this.file, s, limit, before) : new Forward(this.file, s, limit, this.adapter, undefined, undefined, before)
    try {
      while (!scan.done) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        scan.step(PI_PIECE)
      }
      if (!same(stamp(this.file), s)) return { events: [], reset: true }
      const events = scan instanceof Backward ? scan.result() : scan.recent
      const first = events[0]
      return { events, before: first && (first.offset > 0 || first.index > 0) ? position(first) : undefined, ...(scan instanceof Forward ? { context: scan.context?.result() } : {}) }
    } catch {
      this.failed()
      this.refresh()
      return { events: [], reset: true }
    }
  }
}
