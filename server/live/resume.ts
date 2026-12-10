// What a Wake's bounded readiness check found of the run it just started, shared by the agent seam that looks (agents.ts),
// the sleep host that starts it (source.ts) and the sleep that decides what to do with the answer (sleep.ts).
//
// Four answers, because they call for four different things: ready (the session takes input and its command route is
// bound, so what waits for it goes in), running (herdr verifies the run, so it is awake; everything else is reported apart
// and repaired on the next look), absent (genuinely gone or over: its session and ownership stay for another Wake), and
// unknown (herdr did not answer: nothing was learned). Unknown is never absence: a CLI that cannot be seen may be live,
// so nothing is closed on it and its session, ownership and messages stay. None of the four ever starts a second process.

/** What a wake's look at one session found: never a reason to close what may still be live. */
export type ResumeState = 'ready' | 'running' | 'absent' | 'unknown'

export interface ResumeLook {
  state: ResumeState
  /** what kept it from being ready, in words fit for one line: fixed phrases, never a path, a name or a secret */
  unmet: string[]
}

/** herdr verified the run it started: it is up, ready or not yet fully so (its route may still be missing). */
export const awake = (look: ResumeLook) => look.state === 'ready' || look.state === 'running'

/** The words for what a wake's look still lacked, bounded to one line. */
export function resumeWords(unmet: string[]): string {
  const shown = unmet.slice(0, 3)
  return shown.join('; ') + (unmet.length > shown.length ? `; and ${unmet.length - shown.length} more` : '')
}
