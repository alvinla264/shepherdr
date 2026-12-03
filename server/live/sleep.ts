// A space's coordinator can sleep: stopped with its session, chat and history kept, so it costs nothing while you are
// not using that space. Only a repository space's regular coordinator sleeps: by hand from its space menu, or after the
// space's own idle timeout (Settings → Coordinators → Sleep when idle, off by default). Only you start it again, by
// writing in its chat or choosing Wake; Shepherdr never starts a sleeping coordinator by itself, and once a space has a
// timeout Shepherdr starts its coordinator only for you (a reboot does not bring it back).
//
// It sleeps only when it is safely idle: no turn, no prompt waiting in its terminal, nothing it started still running in
// the background, nothing waiting to go in, and no start, stop, switch or handover under way. Auto-sleep simply waits for
// its next look; a manual Sleep says why it can't stop yet. The stop closes its own pane alone (agents.ts sleepStop), and
// a failed close or start leaves it exactly as it was, saying so in its chat so it can be tried again.
//
// Everything it touches outside this file is the host's (source.ts wires it): who may sleep, why it can't right now, the
// space's timeout, its state kept across a restart, stopping and starting it, and a line in its chat.

/** what a sleeping coordinator needs from the rest of Shepherdr, wired by source.ts */
export interface SleepHost {
  /** every place that may be asleep here: this machine's spaces, the home space among them (which says why it can't) */
  places(): string[]
  /** herdr answers, and answered lately: without it nothing can be stopped or known to be idle, so the look waits */
  ready(): boolean
  /** why this place's coordinator can't sleep at all (a home space, Autopilot, another machine's), in the human's words */
  refused(id: string): string | undefined
  /** why it can't sleep right now (a turn, a prompt, background work, a message waiting, a change under way), or nothing */
  busy(id: string): string | undefined
  /** the space's own idle timeout in ms; null: it never sleeps by itself */
  timeout(id: string): number | null
  asleep(id: string): boolean
  setAsleep(id: string, on: boolean): void
  /** is its coordinator in its terminal now: nothing to stop when it isn't */
  running(id: string): boolean
  /** stop it, its own pane alone, its session kept: throws with why when it couldn't */
  stop(id: string): Promise<void>
  /** start it again on its session: throws with why when it didn't */
  start(id: string): Promise<void>
  /** a line in its chat, when the human needs to know */
  post(id: string, text: string): void
  /** its sleeping state changed: the screen shows it */
  changed(id: string): void
}

/** a timeout in the human's words ("30 min", "2 hours") */
export function idleWords(ms: number) {
  const min = Math.max(1, Math.round(ms / 60_000))
  if (min < 60) return `${min} min`
  const hours = min / 60
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} hour${hours === 1 ? '' : 's'}`
}

const why = (e: unknown) => (e as Error)?.message ?? String(e)

export class Sleep {
  /** since when each space's coordinator has been safely idle (in this run of Shepherdr): a turn or a message starts it again */
  private idle = new Map<string, number>()
  /** a wake on its way, by place: two of them at once are one start */
  private waking = new Map<string, Promise<void>>()
  /** the sleep, wake and stop of one place one at a time: a close and a start never interleave */
  private order = new Map<string, Promise<unknown>>()

  constructor(private host: SleepHost) {}

  isAsleep(id: string) {
    return this.host.asleep(id)
  }

  /**
   * Whether Shepherdr may start its coordinator by itself (revive.ts, a missing agent, a reseat): never while it sleeps,
   * and never once its space opted into sleeping, where only you start it.
   */
  mayStartOnItsOwn(id: string) {
    return !this.host.asleep(id) && this.host.timeout(id) === null
  }

  /**
   * Whether an automatic line of Shepherdr's may go to it now: never while it sleeps, and never by starting one whose
   * space opted into sleeping (only you start that one). A coordinator that is awake and running still hears the news.
   */
  mayTake(id: string) {
    return !this.host.asleep(id) && (this.host.timeout(id) === null || this.host.running(id))
  }

  /** idle counts from now again (its timeout changed, or something it did showed it was at work) */
  reset(id?: string) {
    if (id === undefined) this.idle.clear()
    else this.idle.delete(id)
  }

  /** one thing at a time for this place, in the order they were asked for */
  private serialize<T>(id: string, f: () => Promise<T>): Promise<T> {
    const before = this.order.get(id) ?? Promise.resolve()
    const p = before.then(f, f)
    this.order.set(
      id,
      p.then(
        () => undefined,
        () => undefined,
      ),
    )
    return p
  }

  /**
   * Put its coordinator to sleep: `true` once it is (or was already not running). A manual Sleep says why it can't stop
   * yet, and why a close that failed changed nothing; auto-sleep returns false and waits for its next look.
   */
  sleep(id: string, manual: boolean): Promise<boolean> {
    return this.serialize(id, async () => {
      const refused = this.host.refused(id)
      if (refused) {
        if (manual) throw new Error(refused)
        return false
      }
      // already asleep: nothing to stop, nothing to say twice
      if (this.host.asleep(id)) return true
      const busy = this.host.busy(id)
      if (busy) {
        if (manual) throw new Error(busy)
        return false
      }
      this.idle.delete(id)
      // asleep before anything is closed: a message that arrives meanwhile wakes it rather than meeting a dying pane
      this.host.setAsleep(id, true)
      this.host.changed(id)
      if (this.host.running(id)) {
        try {
          await this.host.stop(id)
        } catch (e) {
          this.host.setAsleep(id, false)
          this.host.changed(id)
          // the card would say it sleeps while it still runs: a manual Sleep says why, and auto-sleep just waits
          if (manual) throw new Error(`Couldn't stop its coordinator: ${why(e)}. It is still awake, and nothing else changed.`)
          return false
        }
      }
      const timeout = this.host.timeout(id)
      this.host.post(
        id,
        !manual && timeout !== null
          ? `Its coordinator has been idle for ${idleWords(timeout)}, so it is asleep. It starts again when you write to it, or with Wake.`
          : 'Its coordinator is asleep. It starts again when you write to it, or with Wake.',
      )
      return true
    })
  }

  /**
   * Wake it, on its own session: two wakes at once are one start. A start that fails leaves it asleep and says in its chat
   * why, so Wake or a message can be tried again; nothing of the human's is dropped. `quiet`: no card for the waking
   * itself (your message is the answer), only for a failure.
   */
  wake(id: string, o: { quiet?: boolean } = {}): Promise<void> {
    const on = this.waking.get(id)
    if (on) return on
    const p = this.serialize(id, async () => {
      if (!this.host.asleep(id)) return
      // still asleep while it starts: nothing automatic reaches it (or is queued for it) until it is really up, and a
      // start that fails needs no putting back
      try {
        await this.host.start(id)
      } catch (e) {
        const words = `Couldn't start its coordinator: ${why(e)}. It is still asleep: choose Wake again, or write to it.`
        this.host.post(id, words)
        throw new Error(words)
      }
      this.host.setAsleep(id, false)
      this.host.changed(id)
      this.idle.delete(id)
      if (!o.quiet) this.host.post(id, 'Its coordinator is awake.')
    })
    this.waking.set(id, p)
    return p.finally(() => {
      if (this.waking.get(id) === p) this.waking.delete(id)
    })
  }

  /**
   * The look Shepherdr takes every half minute: a space with a timeout whose coordinator has been safely idle for it
   * sleeps; a sleeping one stays asleep, and a pane herdr restored after a reboot is stopped again. Nothing is started.
   */
  async tick(now = Date.now()): Promise<void> {
    // herdr out of reach: what runs cannot be seen, so nothing is stopped and nothing is called asleep by its absence
    if (!this.host.ready()) return
    for (const id of this.host.places()) {
      if (this.host.refused(id)) {
        this.idle.delete(id)
        continue
      }
      if (this.host.asleep(id)) {
        this.idle.delete(id)
        // herdr restores each pane's last command after a reboot: a sleeping coordinator's shell may come back, and its
        // agent with it (Shepherdr was stopped before it could close it). It sleeps again, its own pane alone
        if (!this.host.busy(id) && this.host.running(id)) {
          await this.serialize(id, async () => {
            if (this.host.asleep(id)) await this.host.stop(id)
          }).catch(() => undefined)
        }
        continue
      }
      const timeout = this.host.timeout(id)
      if (timeout === null) {
        this.idle.delete(id)
        continue
      }
      // a turn, a prompt, background work, a message waiting, a transition: auto-sleep waits for its next look
      if (this.host.busy(id)) {
        this.idle.delete(id)
        continue
      }
      // not running at all: an opted-in space's coordinator is asleep, even if it had been awake before the restart
      if (!this.host.running(id)) {
        this.idle.delete(id)
        this.host.setAsleep(id, true)
        this.host.changed(id)
        continue
      }
      const since = this.idle.get(id) ?? now
      this.idle.set(id, since)
      if (now - since < timeout) continue
      await this.sleep(id, false).catch(() => false)
    }
  }
}
