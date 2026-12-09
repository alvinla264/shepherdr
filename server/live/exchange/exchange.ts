// Coordinator-to-coordinator exchanges, carried out: the thread its owner numbers (thread.ts holds those rules), the
// delivery to a regular coordinator only once it is awake and ready, the other machine's mirror of the same thread, and
// what both chats show. The authenticated session names the sender (never the command's words); nothing here starts,
// wakes or interrupts a coordinator, and a peer's words are delivered as one hidden, attributed Shepherdr line.
import type { ExchangeNote, UpdateCard } from '../../../shared/types.ts'
import { Spool, type Envelope, type Listed } from './spool.ts'
import {
  addNote,
  keepSettled,
  cardState,
  cleanText,
  EXCHANGE_MAX,
  EXCHANGE_TTL,
  expired,
  failed,
  finished,
  other,
  promptLine,
  reconciled,
  stateLine,
  stopped,
  took,
  whyNot,
  type Note,
  type Party,
  type Thread,
} from './thread.ts'

/** how long an exchange that is over stays before its files go */
export const EXCHANGE_KEEP = 7 * 24 * 60 * 60 * 1000

/** what the exchange needs from Shepherdr, and nothing more: a stand-in carries it in the tests */
export interface ExchangeHost {
  /** this machine's key, as place ids have it */
  machine: string
  /** the main machine's Shepherdr folder, which every machine's worker shares */
  shared: string
  /** this machine's spaces, as they are now */
  spaces(): Listed[]
  /** a machine's name as the human reads it */
  machineName(machine: string): string
  /** its regular coordinator's pane takes a line now: never started for it */
  ready(place: string): boolean
  /** why it cannot take one now, in a few words */
  waiting(place: string): string | undefined
  /** the name a space shows now */
  label(place: string): string | undefined
  /** a line in a chat, which starts nothing */
  post(place: string, what: { id: string; text?: string; exchange?: ExchangeNote; card?: UpdateCard }): void
  /** into the space's coordinator, once: the same cid never types twice */
  deliver(place: string, text: string, cid: string): Promise<{ waiting: boolean }>
  /** out of the agent outboxes: what a Stop or an expiry cancels */
  cancel(want: (cid: string) => boolean): void
  now(): number
}

const noteCid = (t: Thread, n: Note) => `exchange:${t.id}:${n.id}`
const noteId = (t: Thread, n: Note) => `x:${t.id}:${n.id}`
const cardId = (t: Thread) => `x:${t.id}:card`
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const trim = (s: string) => s.replace(/\s+/g, ' ').replace(/\.$/, '')

export class Exchange {
  private spool: Spool
  /** the threads this machine keeps: the initiator's, the one writer of their numbering */
  private owned = new Map<string, Thread>()
  /** the other machine's threads this one mirrors, to show and to answer */
  private mirror = new Map<string, Thread>()
  /** what each machine was last sent, so nothing is handed over twice unchanged */
  private sentTo = new Map<string, string>()
  /** the card each thread showed last, so a change in why it waits reaches the chat */
  private shown = new Map<string, string>()
  /** deliveries under way, by cid: a look every second never types one twice */
  private sending = new Set<string>()
  private catalogAt = ''
  private swept = 0

  constructor(readonly host: ExchangeHost) {
    this.spool = new Spool(`${host.shared}/exchange`)
    // an envelope a crash left half-taken is applied again: every one of them is idempotent
    this.spool.recover(host.machine)
    for (const t of this.spool.threads(host.machine)) this.owned.set(t.id, t)
    for (const t of this.spool.mirrors(host.machine)) this.mirror.set(t.id, t)
    // a hand-over lost with a crash (persisted here, never sent) is made again once: every copy is applied once, so
    // this is safe, and a thread that ended while it was lost ends there too
    for (const t of this.owned.values()) if (t.b.machine !== host.machine) this.hand(t, 'sync', t.b.machine)
    for (const t of this.mirror.values()) if (t.a.machine !== host.machine) this.hand(t, 'peer', t.a.machine)
    this.refreshCatalog()
  }

  /* ---------- what other machines may know about this one ---------- */

  private refreshCatalog() {
    const spaces = this.host.spaces()
    if (same(spaces, JSON.parse(this.catalogAt || 'null'))) return
    this.catalogAt = JSON.stringify(spaces)
    this.spool.catalog({ v: 1, machine: this.host.machine, label: this.host.machineName(this.host.machine), spaces, at: this.host.now() })
  }

  /** every space on every machine, this one's own read from Shepherdr itself */
  private listed(): Listed[] {
    const all = new Map<string, Listed>()
    for (const s of this.host.spaces()) all.set(s.place, s)
    for (const c of this.spool.catalogs()) {
      if (c.machine === this.host.machine) continue
      for (const s of c.spaces) if (!all.has(s.place)) all.set(s.place, s)
    }
    return [...all.values()]
  }

  private listedAt(place: string) {
    return this.listed().find((s) => s.place === place)
  }

  /* ---------- naming an exchange's two ends ---------- */

  /** all this coordinate's exchanges, newest first, for the command and the chat */
  list(place: string): Thread[] {
    return [...this.owned.values(), ...this.mirror.values()]
      .filter((t) => other(t, place))
      .sort((a, b) => b.updated - a.updated)
  }

  private labelOf(p: Party) {
    return this.host.label(p.place) ?? this.listedAt(p.place)?.label ?? p.label
  }

  /** "gtm · vm-str": the space and the machine it is on, as both chats say them */
  private display(p: Party) {
    return `${this.labelOf(p)} · ${this.host.machineName(p.machine)}`
  }

  /**
   * The one space a name means: its place id, "machine/space", or its name on its machine. Two spaces with the same name
   * on two machines are never guessed between: the command says which, and names both.
   */
  resolve(want: string): Listed {
    const w = String(want ?? '').trim().replace(/^#/, '').toLowerCase()
    if (!w) throw new Error('Name the space to contact: shepherdr exchange send <space> "<message>" (shepherdr space list shows your machine’s; another machine’s is machine/space).')
    if (/\/Agent$|\/Reviewer$/i.test(w)) throw new Error('A task’s agent or a reviewer has no exchange: ask a space’s coordinator.')
    const all = this.listed()
    const exact = all.filter((s) => s.place.toLowerCase() === w || `${s.machine}/${s.space}`.toLowerCase() === w || `${s.machine}/${s.label}`.toLowerCase() === w)
    const found = exact.length ? exact : all.filter((s) => s.space.toLowerCase() === w || s.label.toLowerCase() === w)
    if (!found.length) throw new Error(`No space called ${want}. shepherdr exchange send takes one of this machine’s spaces, or machine/space for another machine’s.`)
    if (found.length > 1) {
      const names = found
        .map((s) => `${s.machine}/${s.space}`)
        .sort()
        .join(', ')
      throw new Error(`“${want}” is ${found.length} spaces: ${names}. Say which, as machine/space.`)
    }
    const s = found[0]
    if (s.mode !== 'regular') throw new Error(`${s.label} is on Autopilot: an exchange is with a regular coordinator.`)
    return s
  }

  /* ---------- the authenticated coordinator's own commands ---------- */

  /** the human asked this coordinator to contact one named space: the first message opens the exchange */
  start(from: string, want: string, text: string): { thread: Thread; out: string } {
    const me = this.listedAt(from)
    if (!me) throw new Error('Only a space’s coordinator can exchange messages.')
    if (me.mode !== 'regular') throw new Error('An Autopilot coordinator never starts an exchange: a regular one does, when the human asks.')
    const target = this.resolve(want)
    if (target.place === from) throw new Error(`That is ${me.label}’s own coordinator: an exchange is with another space.`)
    const words = cleanText(text)
    if (!words) throw new Error('Write the message in words: shepherdr exchange send <space> "<message>"')
    const now = this.host.now()
    const t: Thread = {
      v: 1,
      id: this.newId(),
      owner: this.host.machine,
      a: { place: me.place, space: me.space, machine: me.machine, label: me.label },
      b: { place: target.place, space: target.space, machine: target.machine, label: target.label },
      notes: [],
      state: 'active',
      created: now,
      updated: now,
    }
    const r = addNote(t, from, words, this.newId(), now)
    if ('error' in r) throw new Error(r.error)
    this.put(r.thread, true)
    void this.flush(r.thread)
    return {
      thread: r.thread,
      out: `Started an exchange with ${this.display(target)} (${r.thread.id}), 1 of ${EXCHANGE_MAX} messages; it shows in both chats, and the human can Stop it in either. Answer only what the human asked; it answers with shepherdr exchange reply ${r.thread.id} "…", or ends it with shepherdr exchange finish ${r.thread.id}.`,
    }
  }

  /** its next turn in an exchange it is part of */
  reply(from: string, id: string, text: string): { thread: Thread; out: string } {
    const t = this.find(from, id)
    const no = whyNot(t, from)
    if (no) throw new Error(no)
    const words = cleanText(text)
    if (!words) throw new Error('Write the message in words: shepherdr exchange reply <id> "<message>"')
    const now = this.host.now()
    if (t.owner === this.host.machine) {
      const r = addNote(t, from, words, this.newId(), now)
      if ('error' in r) throw new Error(r.error)
      this.put(r.thread, true)
      void this.flush(r.thread)
      return { thread: r.thread, out: `Sent in the exchange with ${this.display(other(r.thread, from)!)} (${t.id}), ${r.thread.notes.length} of ${EXCHANGE_MAX} messages.` }
    }
    // the other machine numbers it: this copy carries the words there, and its answer comes back in full
    const next: Thread = { ...t, notes: [...t.notes.map((n) => ({ ...n })), { id: this.newId(), n: t.notes.length + 1, from, text: words, at: now, status: 'queued' }], updated: now }
    this.put(next, true)
    return { thread: next, out: `Sent in the exchange with ${this.display(other(t, from)!)} (${t.id}); it goes in once ${this.host.machineName(t.owner)} answers.` }
  }

  /** one of the two coordinators ends it early */
  finish(from: string, id: string): { thread: Thread; out: string } {
    const t = this.find(from, id)
    if (t.state !== 'active') throw new Error(`${stateLine(t)}: it is over already.`)
    // what was already said is still delivered; ending it stops further turns only (a Stop is what cancels)
    const next = finished(t, this.host.now(), 'Ended by its coordinator.')
    this.put(next, true)
    return { thread: next, out: `Ended the exchange with ${this.display(other(t, from)!)} (${t.id}).` }
  }

  /** the human stopped it from either chat: nothing not yet delivered goes in */
  stopByHuman(place: string, id: string): { ok: true } | { ok: false; error: string } {
    const t = [...this.owned.values(), ...this.mirror.values()].find((x) => x.id === id)
    if (!t) return { ok: false, error: 'That exchange is not here any more.' }
    if (!other(t, place)) return { ok: false, error: 'An exchange can be stopped from either of its two chats only.' }
    // an exchange that ended still has Stop while a message of it has not gone in: the human may cancel that one, and
    // a late reply that would re-open the conversation is refused by its stopped state
    const next = stopped(t, this.host.now())
    if (next === t) return { ok: false, error: `${stateLine(t)}: nothing is left to cancel.` }
    this.afterEnd(next)
    this.put(next, true)
    return { ok: true }
  }

  private find(place: string, id: string): Thread {
    const t = this.owned.get(id) ?? this.mirror.get(id)
    if (!t) throw new Error(`No exchange called ${id}: shepherdr exchange list shows yours.`)
    if (!other(t, place)) throw new Error('That exchange is between another two spaces; only its own two coordinators can answer in it.')
    return t
  }

  /* ---------- what a restart, a peer and the clock bring ---------- */

  /** one look: undelivered messages past their day expire, what waits for a ready coordinator goes in, envelopes arrive */
  pump() {
    const now = this.host.now()
    this.refreshCatalog()
    for (const t of [...this.owned.values()]) {
      const next = expired(t, now)
      if (next !== t) {
        this.afterEnd(next)
        this.put(next, true)
      }
      void this.flush(next)
    }
    for (const t of [...this.mirror.values()]) {
      const next = expired(t, now)
      if (next !== t) {
        this.afterEnd(next)
        this.put(next, true)
      }
      void this.flush(next)
    }
    for (const t of [...this.owned.values(), ...this.mirror.values()]) {
      if (t.state !== 'active') continue
      const side = t.owner === this.host.machine ? 'a' : 'b'
      if (this.shown.get(cardId(t)) !== this.line(t)) this.paint(t, side)
    }
    this.arrive(now)
    if (now - this.swept > 60_000) {
      this.swept = now
      this.spool.sweep(now)
      this.forget(now)
    }
  }

  /** a trusted agent delivery: the acknowledged cid is really in its coordinator's pane */
  sent(cid?: string) {
    if (!cid?.startsWith('exchange:')) return
    const [, id, note] = cid.split(':')
    const t = this.owned.get(id) ?? this.mirror.get(id)
    if (!t) return
    const next = took(t, note, this.host.now())
    if (next !== t) this.put(next, true)
  }

  /** a space's coordinator changed mode or name, or went to sleep: what waits for it is looked at again */
  changed(place: string) {
    for (const t of [...this.owned.values(), ...this.mirror.values()]) {
      if (!other(t, place)) continue
      const now = this.host.now()
      let next = t
      if (t.state === 'active') {
        const why = this.gone(place)
        if (why && next.notes.some((n) => n.status === 'queued' && other(next, n.from)?.place === place)) next = failed(next, why, now)
      }
      if (next !== t) {
        this.afterEnd(next)
        this.put(next, true)
      } else this.repaint(t)
    }
    void this.pump()
  }

  /** a space was removed: no queued message falls back to another coordinator, and nothing is delivered to a stale place */
  spaceGone(place: string) {
    const now = this.host.now()
    for (const t of [...this.owned.values(), ...this.mirror.values()]) {
      if (!other(t, place)) continue
      let next = t
      if (next.notes.some((n) => n.status === 'queued' && other(next, n.from)?.place === place)) next = failed(next, 'Its space was removed from Shepherdr.', now)
      if (next !== t) {
        this.afterEnd(next)
        this.put(next, true)
      }
    }
  }

  /** why a message for this place can never arrive, or nothing when it may wait (the other machine's from its catalog) */
  private gone(place: string): string | undefined {
    const s = this.listedAt(place)
    if (!s) return 'Its space is not here any more.'
    if (s.mode !== 'regular') return 'Its coordinator is on Autopilot now.'
    return undefined
  }

  /* ---------- carrying a thread: kept here, mirrored there ---------- */

  private newId() {
    return Math.random().toString(36).slice(2, 10)
  }

  private put(t: Thread, hand: boolean) {
    if (t.owner === this.host.machine) {
      // one writer numbers it: the revision only moves forward, so a hand-over that arrives late changes nothing
      const next: Thread = { ...t, rev: (this.owned.get(t.id)?.rev ?? t.rev ?? 0) + 1 }
      this.owned.set(next.id, next)
      this.spool.putThread(next)
      this.paint(next, 'a')
      // both ends on this machine: both chats here, and nothing to hand over
      if (next.b.machine === this.host.machine) this.paint(next, 'b')
      else if (hand) this.hand(next, 'sync', next.b.machine)
      return
    }
    this.mirror.set(t.id, t)
    this.spool.putMirror(this.host.machine, t)
    this.paint(t, 'b')
    if (hand) this.hand(t, 'peer', t.a.machine)
  }

  /** the whole thread to the other machine, once, unless it is the same one it was sent last time */
  private hand(t: Thread, kind: Envelope['kind'], machine: string) {
    if (!machine || machine === this.host.machine) return
    const key = `${kind}:${t.id}`
    const sig = JSON.stringify(t)
    if (this.sentTo.get(key) === sig) return
    this.sentTo.set(key, sig)
    this.spool.post(machine, { v: 1, kind, thread: t, at: this.host.now() })
  }

  /** its messages and card as this chat shows them: the other end's words only once its coordinator took them */
  private paint(t: Thread, side: 'a' | 'b') {
    const me = side === 'a' ? t.a : t.b
    if (me.machine !== this.host.machine) return
    const them = side === 'a' ? t.b : t.a
    for (const n of t.notes) {
      const out = n.from === me.place
      if (!out && n.status !== 'delivered') continue
      this.host.post(me.place, {
        id: noteId(t, n),
        text: n.text,
        exchange: {
          thread: t.id,
          from: this.display(n.from === t.a.place ? t.a : t.b),
          to: this.display(n.from === t.a.place ? t.b : t.a),
          n: n.n,
          of: EXCHANGE_MAX,
          ...(out ? { out: true } : {}),
          status: n.status,
          ...(n.why ? { why: n.why } : {}),
        },
      })
    }
    this.shown.set(cardId(t), this.line(t))
    this.host.post(me.place, {
      id: cardId(t),
      text: this.line(t),
      card: {
        id: cardId(t),
        text: this.line(t),
        exchange: {
          thread: t.id,
          with: this.display(them),
          n: t.notes.length,
          of: EXCHANGE_MAX,
          state: cardState(t),
          line: this.line(t),
          // Stop stays while anything of it has not gone in, even once the conversation itself has ended
          stop: t.state === 'active' || t.notes.some((n) => n.status === 'queued'),
        },
      },
    })
  }

  /** its chats again, after a name or a mode changed under it */
  private repaint(t: Thread) {
    const sides: ('a' | 'b')[] = t.owner === this.host.machine ? ['a', ...(t.b.machine === this.host.machine ? (['b'] as const) : [])] : ['b']
    for (const side of sides) this.paint(t, side)
  }

  /** one line about where it stands, as its card says it */
  private line(t: Thread): string {
    if (t.state !== 'active') return stateLine(t)
    const why = this.waitingWhy(t)
    return stateLine(why ? { ...t, notes: t.notes.map((n) => (n.status === 'queued' ? { ...n, why } : n)) } : t)
  }

  /** why what waits is not in yet: its coordinator sleeps, isn't running, or the machine is out of reach */
  private waitingWhy(t: Thread): string | undefined {
    const n = t.notes.find((x) => x.status === 'queued')
    if (!n) return undefined
    const to = other(t, n.from)
    if (!to) return undefined
    if (to.machine === this.host.machine) return this.host.waiting(to.place)
    const listed = this.listedAt(to.place)
    return !listed ? 'Its space is not there any more.' : listed.asleep ? 'Its coordinator is asleep.' : undefined
  }

  /* ---------- delivery, to a regular coordinator only, once it is ready ---------- */

  private async flush(t: Thread) {
    // the thread as it is now, not as it was when this look began: a Stop or an expiry that happened meanwhile counts
    t = this.owned.get(t.id) ?? this.mirror.get(t.id) ?? t
    for (const n of t.notes) {
      if (n.status !== 'queued') continue
      if (t.state === 'stopped') continue
      const to = other(t, n.from)
      // only the machine the message is for delivers it
      if (!to || to.machine !== this.host.machine) continue
      const cid = noteCid(t, n)
      if (this.sending.has(cid)) continue
      const now = this.host.now()
      if (now - n.at >= EXCHANGE_TTL) {
        const next = expired(t, now)
        if (next !== t) {
          this.afterEnd(next)
          this.put(next, true)
        }
        return
      }
      const gone = this.gone(to.place)
      if (gone) {
        this.put(failed(t, gone, now), true)
        return
      }
      // asleep, busy or out of reach: it waits here, and nothing is started, woken or interrupted for it
      if (!this.host.ready(to.place)) continue
      this.sending.add(cid)
      try {
        await this.host.deliver(to.place, promptLine(t, n, this.display(t.a.place === n.from ? t.a : t.b), this.display(to)), cid)
      } catch (e) {
        // a menu, a lost pane or a restart: it waits, and the next look tries again (never typed twice: same cid)
        void e
      } finally {
        this.sending.delete(cid)
      }
    }
  }

  /** the other machine's envelopes, oldest first: its copy of one of ours, or its answer to one */
  private arrive(now: number) {
    for (const { file, env } of this.spool.claim(this.host.machine)) {
      this.apply(env, now)
      this.spool.settle(file)
    }
  }

  private apply(e: Envelope, now: number) {
    const t = e.thread
    if (e.kind === 'sync') {
      if (t.owner === this.host.machine || t.b.machine !== this.host.machine) return
      const before = this.mirror.get(t.id)
      // its owner numbers it: a copy older than the one here never rolls this chat back
      if (before && (t.rev ?? 0) < (before.rev ?? 0)) return
      // a Stop in this chat is not undone by a copy that has not heard of it yet
      const sticky = before?.state === 'stopped' && t.state === 'active'
      // a message this pane already took is delivered, whatever the owner's copy last said; ending it early cancels
      // nothing, but a Stop, an expiry or a failure in the owner's copy cancels what has not gone in
      const next = keepSettled(before, sticky ? stopped(t, now, before.ended?.why) : t)
      if (before && same(before, next)) return
      this.afterEnd(next)
      this.refused(before, next)
      this.put(next, sticky)
      void this.flush(next)
      return
    }
    if (t.owner !== this.host.machine) return
    const before = this.owned.get(t.id)
    if (!before) return
    const next = reconciled(before, t, now)
    if (same(before, next)) return
    this.afterEnd(next)
    this.put(next, true)
    void this.flush(next)
  }

  /** the other side could not take a message this chat wrote: it stays in the chat, saying it was not taken */
  private refused(before: Thread | undefined, next: Thread) {
    if (!before || before.state !== 'active') return
    for (const n of before.notes) {
      if (n.from !== before.b.place || n.status !== 'queued' || next.notes.some((m) => m.id === n.id)) continue
      this.host.post(before.b.place, {
        id: noteId(before, n),
        text: n.text,
        exchange: { thread: before.id, from: this.display(before.b), to: this.display(before.a), n: n.n, of: EXCHANGE_MAX, out: true, status: 'failed', why: 'Not taken: the other coordinator had already moved on.' },
      })
    }
  }

  /** a Stop, an expiry or a failure: what will never go in leaves its outbox, and an in-flight one is left to its ack */
  private afterEnd(t: Thread) {
    const cids = new Set(t.notes.filter((n) => n.status === 'stopped' || n.status === 'expired' || n.status === 'failed').map((n) => noteCid(t, n)))
    if (cids.size) this.host.cancel((cid) => cids.has(cid))
  }

  /** long over: its files go, and it leaves the memory it was in */
  private forget(now: number) {
    for (const t of [...this.owned.values()]) {
      if (t.state === 'active' || now - t.updated < EXCHANGE_KEEP) continue
      this.owned.delete(t.id)
      this.spool.dropThread(t)
    }
    for (const t of [...this.mirror.values()]) {
      if (t.state === 'active' || now - t.updated < EXCHANGE_KEEP) continue
      this.mirror.delete(t.id)
      this.spool.dropMirror(this.host.machine, t.id)
    }
  }
}
