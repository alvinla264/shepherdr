// A space's coordinator and its running task agents sleep together, with sessions, chats and work kept.
// Only a repository space's regular coordinator sleeps: by hand from its space menu, or after the
// space's own idle timeout (Settings → Coordinators → Sleep when idle, off by default). Only you start it again, by
// writing in its chat or choosing Wake; Shepherdr never starts a sleeping coordinator by itself, and once a space has a
// timeout Shepherdr starts its coordinator only for you (a reboot does not bring it back).
//
// It sleeps only when it is safely idle: no turn, no prompt waiting in its terminal, nothing it started still running in
// the background, nothing waiting to go in, and no start, stop, switch or handover under way. Auto-sleep simply waits for
// its next look; a manual Sleep names the task that blocks it. Each stop closes only that agent's pane (sleepStop).
// A partial close rolls back only this sleep's agents; a failed resume retains only outstanding ownership for retry.
//
// Everything it touches outside this file is the host's (source.ts wires it): who may sleep, why it can't right now, the
// space's timeout, its state and exact task ownership kept across a restart, safe stops, resumes, and its chat.

import { awake, resumeWords, type ResumeLook } from './resume.ts'

/** Only resume ownership is persisted; task policy and records never change for sleep. */
export interface SleepTasks {
  candidates(id: string): string[]
  owned(id: string): string[]
  save(id: string, keys: string[]): void
  running(key: string): boolean
  /** Confirm the resumed session is ready, not merely present after an acknowledged start. */
  resumed?(key: string): boolean | Promise<boolean>
  stop(key: string): Promise<void>
  /** Resume on the existing session, or relinquish ownership if task policy no longer permits it. */
  resume(key: string): Promise<void>
}

/** what a sleeping coordinator needs from the rest of Shepherdr, wired by source.ts */
export interface SleepHost {
  /** every place that may be asleep here: this machine's spaces, the home space among them (which says why it can't) */
  places(): string[]
  tasks?: SleepTasks
  /** Refresh lifecycle observations before preflight and each destructive step. */
  recheck?(id: string): Promise<void>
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
  /** herdr never verified the last wake of this place (its start threw, or no look answered): its run may be up in its pane,
   *  and the watchdog stops nothing there. Kept with the space, so a restart does not forget it */
  unsure?(id: string): boolean
  setUnsure?(id: string, on: boolean): void
  resumed?(id: string): boolean | Promise<boolean>
  /** stop it, its own pane alone, its session kept: throws with why when it couldn't */
  stop(id: string): Promise<void>
  /** start it again on its session, and look at the run it started: herdr verifies it (ready, or running with something
   *  still missing) or the start failed and it throws with why */
  start(id: string): Promise<ResumeLook>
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

  private resuming = new Set<string>()

  constructor(private host: SleepHost) {}

  isAsleep(id: string) {
    return this.host.asleep(id) || !!this.host.tasks?.owned(id).length
  }

  taskAsleep(id: string, key: string) {
    return !!this.host.tasks?.owned(id).includes(key)
  }

  /** The single task-start gate, including queue releases, retries and automation launches. */
  mayStartTask(id: string, _key: string) {
    return !this.isAsleep(id)
  }

  /** Only the task launch explicitly owned by this Wake may cross the closed start gate. */
  mayResumeTask(id: string, key: string) {
    return this.resuming.has(key) || this.mayStartTask(id, key)
  }

  /**
   * Whether Shepherdr may start its coordinator by itself (revive.ts, a missing agent, a reseat): never while it sleeps,
   * and never once its space opted into sleeping, where only you start it.
   */
  mayStartOnItsOwn(id: string) {
    return !this.isAsleep(id) && this.host.timeout(id) === null
  }

  /**
   * Whether an automatic line of Shepherdr's may go to it now: never while it sleeps, and never by starting one whose
   * space opted into sleeping (only you start that one). A coordinator that is awake and running still hears the news.
   */
  mayTake(id: string) {
    return !this.isAsleep(id) && (this.host.timeout(id) === null || this.host.running(id))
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
      if (this.isAsleep(id)) return true
      await this.host.recheck?.(id)
      const busy = this.host.busy(id)
      if (busy) {
        if (manual) throw new Error(busy)
        return false
      }
      this.idle.delete(id)
      const tasks = this.host.tasks
      const keys = tasks?.candidates(id) ?? []
      const attempted: string[] = []
      let coordinatorAttempted = false
      // Durable intent before the first close: a reboot cannot forget a successfully suspended task.
      tasks?.save(id, keys)
      this.host.setAsleep(id, true)
      this.host.changed(id)
      try {
        for (const key of keys) {
          await this.host.recheck?.(id)
          const changed = this.host.busy(id)
          if (changed) throw new Error(changed)
          if (tasks!.running(key)) {
            attempted.push(key)
            await tasks!.stop(key)
          }
        }
        await this.host.recheck?.(id)
        const changed = this.host.busy(id)
        if (changed) throw new Error(changed)
        if (this.host.running(id)) {
          coordinatorAttempted = true
          await this.host.stop(id)
        }
      } catch (e) {
        // Roll back only this sleep's agents. A failed rollback keeps just its outstanding ownership for Wake.
        // Agents that never closed are not relaunched and never receive replayed work.
        await this.host.recheck?.(id).catch(() => undefined)
        const outstanding: string[] = []
        for (const key of attempted) {
          const ready = await Promise.resolve(tasks!.resumed ? tasks!.resumed(key) : tasks!.running(key)).catch(() => false)
          if (!ready) outstanding.push(key)
        }
        tasks?.save(id, outstanding)
        const failures: string[] = []
        const coordinatorReady = await Promise.resolve(this.host.resumed ? this.host.resumed(id) : this.host.running(id)).catch(() => false)
        let backUp = false
        if (coordinatorAttempted && !coordinatorReady) {
          // written before the start: a restart of Shepherdr while this one waits must not hand its CLI to the watchdog
          this.host.setUnsure?.(id, true)
          try {
            // the start answers with what it found: absent or unknown is a failed rollback too, and its words say why
            const woke = await this.host.start(id)
            if (awake(woke)) backUp = true
            else failures.push(`coordinator: ${resumeWords(woke.unmet)}`)
          } catch (error) { failures.push(`coordinator: ${why(error)}`) }
        }
        this.host.setAsleep(id, failures.length > 0)
        // awake is written before the protection goes: a crash between the two leaves it awake and still protected, never the
        // other way round, where the restarted watchdog would close the CLI this rollback just started
        if (backUp) this.host.setUnsure?.(id, false)
        failures.push(...await this.resumeTasks(id))
        this.host.changed(id)
        const words = keys.length
          ? `Couldn't sleep the space: ${why(e)}.${failures.length ? ` Resume failed: ${failures.join('; ')}. Choose Wake to retry.` : ' Its agents are awake again.'}`
          : failures.length
            ? `Couldn't stop its coordinator: ${why(e)}. Its restart did not come up: ${failures.join('; ')}. Choose Wake to retry.`
            : backUp
              ? `Couldn't stop its coordinator: ${why(e)}. It is awake again, and nothing else changed.`
              : `Couldn't stop its coordinator: ${why(e)}. It is still awake, and nothing else changed.`
        if (failures.length) this.host.post(id, words)
        if (manual) throw new Error(words)
        return false
      }
      // verified stopped: whatever a failed wake of it may have left is settled by this close
      this.host.setUnsure?.(id, false)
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

  private async resumeTasks(id: string) {
    const tasks = this.host.tasks
    const failures: string[] = []
    for (const key of [...(tasks?.owned(id) ?? [])]) {
      this.resuming.add(key)
      try {
        await tasks!.resume(key)
        tasks!.save(id, tasks!.owned(id).filter((k) => k !== key))
      } catch (e) {
        failures.push(`${key}: ${why(e)}`)
      } finally {
        this.resuming.delete(key)
      }
    }
    return failures
  }

  /**
   * Wake it, on its own session: two wakes at once are one start. A start that fails leaves it asleep and says in its chat
   * why, so Wake or a message can be tried again; nothing of the human's is dropped. A start herdr verified it made (ready,
   * or running with its command route still to bind) wakes the space: the run is up, so nothing may close it for a look that
   * missed, and whatever else is missing is said once, apart, while its own tasks resume. `quiet`: no card for the waking
   * itself (your message is the answer), only for a failure.
   */
  wake(id: string, o: { quiet?: boolean } = {}): Promise<void> {
    const on = this.waking.get(id)
    if (on) return on
    const p = this.serialize(id, async () => {
      if (!this.isAsleep(id)) return
      // still asleep while it starts: nothing automatic reaches it (or is queued for it) until it is really up, and a
      // start that fails needs no putting back. Written before the start, so a restart in the middle of the wait does not
      // hand the CLI herdr may already have started to the watchdog (it is cleared only by a verified outcome)
      this.host.setUnsure?.(id, true)
      let woke: ResumeLook
      try {
        woke = await this.host.start(id)
      } catch (e) {
        // its launch said why; it may still have come up (a start over a socket that broke), so its pane is left to the next
        // look instead of the watchdog
        const words = `Couldn't start its coordinator: ${why(e)}. It is still asleep: choose Wake again, or write to it.`
        this.host.post(id, words)
        throw new Error(words)
      }
      // nothing herdr verified (it never answered): it may be up all the same, so it stays asleep with its session and
      // ownership kept for a retry, and its pane is not the watchdog's to close on a query that missed
      if (!awake(woke)) {
        const words = `Couldn't start its coordinator: ${resumeWords(woke.unmet)}. It is still asleep: choose Wake again, or write to it.`
        this.host.post(id, words)
        throw new Error(words)
      }
      // herdr verified the run it started: it is awake even if its command route is not bound yet. Kept asleep, the
      // watchdog would stop the very CLI this wake started on its next look. Awake is written first: a crash between the two
      // leaves it awake and still protected, never asleep and unprotected
      this.host.setAsleep(id, false)
      this.host.setUnsure?.(id, false)
      const failures = await this.resumeTasks(id)
      this.host.changed(id)
      this.idle.delete(id)
      // one line per wake, naming what this run still lacks (a route that never bound, input herdr never saw ready):
      // it is awake and keeps its session, and the words for its chat wait for that (holdForRoute) rather than being typed
      // into an agent whose calls cannot reach Shepherdr
      if (woke.state !== 'ready') {
        this.host.post(id, `Its coordinator is awake, but not fully ready (${resumeWords(woke.unmet)}): its session and chat are kept, and the rest is repaired from here.`)
        if (!failures.length) return
      }
      if (failures.length) {
        const words = `Couldn't resume ${failures.join('; ')}. The other agents are awake; choose Wake or send again to retry the outstanding agents.`
        this.host.post(id, words)
        throw new Error(words)
      }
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
      if (this.isAsleep(id)) {
        this.idle.delete(id)
        // a wake herdr never verified: its CLI may be up in that pane (the start threw, a look did not answer), so nothing
        // here is closed on a query that missed. Its session, ownership and messages stay as they are for the next Wake, and
        // that it was never verified is kept with the space, so a restart does not make it the watchdog's to close
        if (this.host.unsure?.(id)) continue
        // Ownership is written before the asleep flag. A crash in between means no close began: relinquish
        // agents still running, recovering awake rather than claiming they sleep forever. This also reconciles a
        // partial wake whose start succeeded just before the process stopped; absent agents remain outstanding.
        if (!this.host.asleep(id)) {
          await this.serialize(id, async () => {
            await this.host.recheck?.(id)
            if (this.host.asleep(id)) return
            const tasks = this.host.tasks
            const owned = tasks?.owned(id) ?? []
            const pending: string[] = []
            for (const key of owned) {
              const ready = tasks!.resumed ? await tasks!.resumed(key) : tasks!.running(key)
              if (!ready) pending.push(key)
            }
            if (pending.length !== owned.length) {
              tasks!.save(id, pending)
              this.host.changed(id)
            }
          }).catch(() => undefined)
          continue
        }
        // herdr restores each pane's last command after a reboot: a sleeping coordinator's shell may come back, and its
        // agent with it (Shepherdr was stopped before it could close it). It sleeps again, its own pane alone. Only a place
        // still asleep is stopped here: a wake herdr verified as started clears that first (wake), so a run up on this
        // session is never closed for a readiness or routing look that missed, and herdr out of reach stops nothing
        // (the check above).
        if (!this.host.busy(id)) {
          await this.serialize(id, async () => {
            await this.host.recheck?.(id)
            if (!this.host.asleep(id) || this.host.busy(id)) return
            for (const key of this.host.tasks?.owned(id) ?? []) {
              await this.host.recheck?.(id)
              if (this.host.busy(id)) return
              if (this.host.tasks!.running(key)) await this.host.tasks!.stop(key)
            }
            await this.host.recheck?.(id)
            if (!this.host.busy(id) && this.host.running(id)) await this.host.stop(id)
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
        await this.sleep(id, false)
        continue
      }
      const since = this.idle.get(id) ?? now
      this.idle.set(id, since)
      if (now - since < timeout) continue
      await this.sleep(id, false).catch(() => false)
    }
  }
}
