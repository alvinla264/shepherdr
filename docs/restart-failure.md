# Restart refusal investigation (SHEP-9)

## Deployment boundary

The supplied screenshot shows `spencer` on machine `Alvin`, a restart-coordinator sheet, and
`closing this pane would close a worktree group`. The human confirmed that this is a different, inaccessible laptop.
Its installed Shepherdr and herdr versions are **unknown**; no access to that laptop was attempted.

Read-only local process inspection on 2026-12-01 found the local Shepherdr server executing
`.releases/73d32c89c598-mx4789zy/server/main.ts`. The installed checkout was also at `73d32c89` (#24),
while this task's initial source was `abf9d849`, including #25. Neither observation establishes what the laptop runs.
The local herdr executable is the Nix build of 0.9.5; its derivation names source
`/nix/store/9qfh6c17xh8xps0h0jb6a7dc7226qw0s-source`. No live restart or probe was performed.

## What the source establishes

- `Agents.restart` calls `finish(key, true)` before `launch`. In the baseline, `finish` saves `finished: true`
  before calling `pane.close`; a close error leaves that flag set and propagates the refusal.
- The locally available herdr source's `src/app/api/panes.rs:1966–1987` refuses the last-pane close when it would
  implicitly close a parent worktree group. Its code is `confirmation_required`, with the screenshot's exact text.
  This is a **workspace topology guard**, not a check of `launch_pending`.
- Herdr's own `src/app/mod.rs` tests distinguish closing a pane while other tabs exist (workspace remains),
  closing the last pane (workspace closes), and closing the last pane of a parent with a linked child (refused).
- Separately, `src/app/api/agents.rs:validate_agent_prompt` returns `agent_not_ready` for a pending launch or a
  foreground-process mismatch. These are not evidence that the group-close guard fired.
- In Shepherdr, `heldBy` holds messages for a finished record, a stopping agent, an absent agent, or explicit
  `interactive_ready: false`. Delivery also handles `agent_not_ready` from a prompt. Thus a refused restart can
  lead to a readiness hold through the saved flag, but **not every readiness hold is caused by a refused close**.
- #24 clears a finished flag when a refresh still finds the named agent outside a stop. It limits that particular
  failure's duration; it does not make the requested restart succeed.

Primary herdr source reference (local flake's pinned revision):
[herdr 143bf5fd, pane close](https://github.com/herdrdev/herdr/blob/143bf5fd4781d164260c63fe28e7dc08054ad32f/src/app/api/panes.rs),
[agent prompt validation](https://github.com/herdrdev/herdr/blob/143bf5fd4781d164260c63fe28e7dc08054ad32f/src/app/api/agents.rs).
These references do not identify the screenshot laptop's version.

## Earlier changes and limits of their evidence

| PR | What it changed | What it did not prove |
| --- | --- | --- |
| [#19](https://github.com/alvinla264/shepherdr/pull/19) | Bounded held screen messages; Retry after ten minutes; retained internal items. | Did not fix herdr's readiness or stuck turn state. Its photographed live Retry bubble was not proven; last-round fixes were not re-reviewed. |
| [#20](https://github.com/alvinla264/shepherdr/pull/20) | Pane-input fallback after a minute of prompt refusal, with agent/foreground checks; preserved queued startup words. | Did not settle herdr's launch bookkeeping or prove live pi input. Last-round fixes were not re-reviewed. |
| [#22](https://github.com/alvinla264/shepherdr/pull/22) | Allowed fallback when herdr says working but the transcript says the turn ended. | Did not address close topology, finished-record state, or demonstrate restart end to end. |
| [#24](https://github.com/alvinla264/shepherdr/pull/24) | Reclaimed a finished record whose named agent herdr still lists, unless stopping it. | Explicitly lacked a refresh-path regression test. Repairing a record is not proof that closing/restarting succeeded. |
| [#25](https://github.com/alvinla264/shepherdr/pull/25) | Waited for a shell before start and asked herdr to settle the launch afterwards. | Explicitly did not prove a real Shepherdr launch end to end. A still-pending launch is logged, not rejected. It does not change the parent-worktree-group close guard or repair already-running launches. |

Green CI on those PRs establishes their tested behavior, not deployment on the screenshot laptop or either symptom
on that laptop. The old handoff's suggestion that launch-pending itself causes the quoted group refusal is not
supported by the close handler.

## Change

A restart reserves a replacement tab in the **existing agent's workspace**, closes only the old agent pane,
then prepares the requested launch and uses the reserved pane. Preparation stays after the close because preparing
isolation tears down the old sandbox; a refused close must not tear down a surviving isolated run. It never confirms a group close, closes a workspace,
removes a worktree, or terminates another agent. Session/log resumption and outbox identities remain on their existing
paths. A restart with no existing agent still uses its normal pane provider.

A strict close now marks the record finished and revokes routing only **after the close succeeds**. A refused close
leaves the surviving run's state intact, so its queued words can go back in without relying on #24's later refresh.
The replacement shell tab is deliberately left when a close fails or its outcome is uncertain: deleting it in
cleanup might itself close the workspace/group if the old pane actually disappeared. The error is still reported;
no replacement agent is started after that failed close. Preparation or launch failure after the old close also
keeps this shell, rather than letting failure cleanup close the workspace.

## Safe proof boundary

`test/restart-lifecycle.test.ts` exercises the real `Agents` lifecycle and socket client against a temporary Unix
socket, temporary state and an external-API stand-in. The stand-in models herdr's source-backed close guard;
it never starts a real CLI, binds a real process, or touches a user's worktree. The tests run **only in PR CI**.
This is a regression at the restart/close seam, not a live-herdr or screenshot-laptop reproduction.

- [Red arm, 4680c692](https://github.com/alvinla264/shepherdr/actions/runs/46615676772): the original regression failed
  with `HerdrError: closing this pane would close a worktree group`, code `confirmation_required`.
- [Second arm, 0a98ba48](https://github.com/alvinla264/shepherdr/actions/runs/46617057892): the first regression no longer
  failed; the failed-close readiness regression failed because `finished` was `true` after a refused close.
- Coverage also checks messages queued before/during restart and sent afterwards, session/log retention, another
  agent in a linked workspace, an unrelated pane, a failed tab allocation, and #24's finished-record refresh repair.
  The final green PR Check is recorded in the PR, not inferred from typecheck.

Not proven: the laptop's version, its exact pane/worktree topology, the cause of its alternative post-restart hold,
terminal/session resumption on that laptop, or a deployed live fix. No stored-format change or live remediation is
authorized by this investigation.
