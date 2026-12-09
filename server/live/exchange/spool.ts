// Where an exchange's threads and its machines' catalogs live: one small folder on the main machine, which every
// machine's worker shares on the same disk (a worker runs there; the helper on another machine only carries its
// coordinator's commands back over SSH). Plain JSON, written whole and put in place, so a restart or a retried
// hand-over never leaves half a thread.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Mode } from '../../../shared/types.ts'
import type { Thread } from './thread.ts'

/** a space as the other machines see it: enough to name it and to refuse it, never enough to act on it */
export interface Listed {
  place: string
  space: string
  machine: string
  label: string
  mode: Mode
  asleep: boolean
  home?: boolean
}

export interface Catalog {
  v: 1
  machine: string
  /** the machine's name as the human reads it */
  label: string
  spaces: Listed[]
  at: number
}

/** what crosses between two machines: the whole thread, which its owner and only its owner numbers */
export interface Envelope {
  v: 1
  /** sync: the owner's copy, for the other machine. peer: that machine's copy, back to the owner */
  kind: 'sync' | 'peer'
  thread: Thread
  at: number
}

/** an envelope's file, taken once: a reader that dies mid-way leaves a name a later start clears */
const TAKING = '.taking'

export class Spool {
  constructor(readonly dir: string) {}

  private at(...parts: string[]) {
    const d = join(this.dir, ...parts)
    mkdirSync(d, { recursive: true, mode: 0o700 })
    return d
  }

  private write(file: string, value: unknown) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
    renameSync(tmp, file)
  }

  private read<T>(file: string): T | undefined {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as T
    } catch {
      return undefined
    }
  }

  /* ---------- the machines' catalogs ---------- */

  catalog(c: Catalog) {
    this.write(join(this.at('catalog'), `${fileOf(c.machine)}.json`), c)
  }

  catalogs(): Catalog[] {
    const d = this.at('catalog')
    if (!existsSync(d)) return []
    return readdirSync(d)
      .filter((f) => f.endsWith('.json') && !f.includes('.tmp'))
      .flatMap((f) => {
        const c = this.read<Catalog>(join(d, f))
        return c?.v === 1 && c.machine ? [c] : []
      })
  }

  /* ---------- threads: the owner's copy, and each machine's mirror of another's ---------- */

  threads(owner: string): Thread[] {
    const d = this.at('threads', fileOf(owner))
    if (!existsSync(d)) return []
    return readdirSync(d)
      .filter((f) => f.endsWith('.json') && !f.includes('.tmp'))
      .flatMap((f) => {
        const t = this.read<Thread>(join(d, f))
        return t?.v === 1 && t.id ? [t] : []
      })
  }

  putThread(t: Thread) {
    this.write(join(this.at('threads', fileOf(t.owner)), `${fileOf(t.id)}.json`), t)
  }

  /** a thread's owner forgets it: only an exchange that is over, and long enough past its last word */
  dropThread(t: Thread) {
    rmSync(join(this.at('threads', fileOf(t.owner)), `${fileOf(t.id)}.json`), { force: true })
  }

  mirrors(machine: string): Thread[] {
    const d = this.at('mirror', fileOf(machine))
    if (!existsSync(d)) return []
    return readdirSync(d)
      .filter((f) => f.endsWith('.json') && !f.includes('.tmp'))
      .flatMap((f) => {
        const t = this.read<Thread>(join(d, f))
        return t?.v === 1 && t.id ? [t] : []
      })
  }

  putMirror(machine: string, t: Thread) {
    this.write(join(this.at('mirror', fileOf(machine)), `${fileOf(t.id)}.json`), t)
  }

  dropMirror(machine: string, id: string) {
    rmSync(join(this.at('mirror', fileOf(machine)), `${fileOf(id)}.json`), { force: true })
  }

  /* ---------- what one machine sends another ---------- */

  post(machine: string, e: Envelope) {
    const name = `${e.at}-${process.pid}-${fileOf(e.thread.id)}-${e.kind}-${Math.random().toString(36).slice(2, 8)}.json`
    this.write(join(this.at('inbox', fileOf(machine)), name), e)
  }

  /** its inbox, oldest first: each file is claimed by a rename, so a second reader never sees the same one */
  claim(machine: string): { file: string; env: Envelope }[] {
    const d = this.at('inbox', fileOf(machine))
    if (!existsSync(d)) return []
    const out: { file: string; env: Envelope }[] = []
    for (const f of readdirSync(d).sort()) {
      if (!f.endsWith('.json')) continue
      const file = join(d, f)
      const mine = `${file}${TAKING}`
      try {
        renameSync(file, mine)
      } catch {
        continue
      }
      const env = this.read<Envelope>(mine)
      if (env?.v === 1 && env.thread?.id) out.push({ file: mine, env })
      else rmSync(mine, { force: true })
    }
    return out
  }

  /** that envelope was applied and written where it belongs: it is done */
  settle(file: string) {
    rmSync(file, { force: true })
  }

  /** what a crash left half-taken goes back to the inbox: applying one of them twice changes nothing */
  recover(machine: string) {
    const d = this.at('inbox', fileOf(machine))
    if (!existsSync(d)) return
    for (const f of readdirSync(d)) {
      if (!f.endsWith(TAKING)) continue
      try {
        renameSync(join(d, f), join(d, f.slice(0, -TAKING.length)))
      } catch {
        /* gone already */
      }
    }
  }

  /** what no one took, or left half-taken: gone after a day, like an undelivered message */
  sweep(now: number, keep = 24 * 60 * 60 * 1000) {
    const d = this.at('inbox')
    if (!existsSync(d)) return
    for (const m of readdirSync(d)) {
      const dir = join(d, m)
      try {
        if (now - statSync(dir).mtimeMs < keep) continue
      } catch {
        continue
      }
      for (const f of readdirSync(dir)) {
        const file = join(dir, f)
        try {
          if (now - statSync(file).mtimeMs >= keep) rmSync(file, { force: true })
        } catch {
          /* gone already */
        }
      }
    }
  }
}

/** a name that is safe as one file: ids and machine labels are lowercase alphanumerics already */
const fileOf = (s: string) => s.replace(/[^\w.-]+/g, '_')
