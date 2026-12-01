# Handoff — where the fork stands, and how to pick it up

Written at the end of a long session, for whoever coordinates the repo next. Read this first; it is
the only thing that carries the context of what was already tried.

## What this is

A fork of Shepherdr that keeps the **herdr-plugin (TUI) line**, with the herdr-core feature set ported
back onto it. Upstream moved to a standalone core app; this line still runs as a plugin and is what the
human actually uses.

- repo: `/home/alvin/projects/shepherdr` — **this is where tasks belong**
- remote: `origin` = `alvinla264/shepherdr` (SSH). The `upstream` remote was removed: this fork no longer fetches from eliasstravik/shepherdr.
- `main` = `4a64933` at the time of writing
- **`main` is protected**: pull requests only, no force pushes, deletions blocked, admins included.
  The Check runs on **every PR** (`.github/workflows/check.yml`).

## How the base was chosen

Upstream's history was searched, not guessed: `2fb1e639` (SHE-258) is the newest commit whose own CI
passes; the 29 commits before `v2.1.0` were ported in six batches, each landing only on green. Details
and every run id: `docs/tui-ci-boundary.md`.

## What the fork has beyond upstream's plugin era

- ported: Autopilot, voice, Apple push, secrets, search, base branches, task IDs in Settings, private
  instructions, machine-link healing, restart sheet, visible model/effort
- built here: chat windowing (5.9 s → 0.3 s to open a 15 000-message chat), markdown/HTML in the file
  view, multi-question cards, idle quieting, "agent in front before every send", a PATH guard against
  agents killing the live session, handoff on a provider switch, proxy support (`web.proxy`), a merge
  fix, a server list in the browser panel, a space-level browser + files panel, and a CI workflow that
  runs on PRs

## The live app

Shepherdr now runs from this fork: herdr plugin `herdr-projects` installed from
`alvinla264/shepherdr@main`, on `127.0.0.1:7787`, behind nginx + Authelia at
`shepherdr2.tljn.dev` over WireGuard (`socat` relay on `10.77.0.3:17787`).

- `web.proxy` was set to `127.0.0.1` (the relay's address). `shepherdr doctor` prints the web line.
- Backups before all of this: `~/.shepherdr-backup-20261130-000457` (full state, 1.2 GB),
  `~/.shepherdr/spaces.json.bak-*`, `~/.shepherdr/agents.json.bak-*`.
- Rollback: `herdr plugin install eliasstravik/shepherdr --ref v2.0 -y`, then restore the backup.

## The known bugs, in the order they bite

1. **Typing can sit in "Goes in once the agent finishes this step" and never go in.** The hold added
   with "agent in front before every send" has no bound and no fallback; with a long turn it never
   lifts. This is the one that makes the app feel dead.
2. **A task's brief can be lost at launch.** Right after the version switch, two tasks started agents
   with empty sessions and no brief; one line telling them to run `shepherdr task show <id>` woke them.
3. **herdr reports `launch_pending: true` forever for every agent we start.** We break out of the
   launch loop when herdr answers `agent_not_ready`; in herdr's TUI that reads as "Goes in once this
   agent has been started" and its panes refuse to be closed ("worktree group").
4. **A space's folder decides both the coordinator's folder and task worktrees.** Changing it silently
   started a second coordinator and orphaned worktrees ("worktree path not found"). Wanted behaviour:
   treat a folder change like a provider switch — refuse while work is open, ask the leaving
   coordinator for a handoff note, start the new one with it, say "Moved to …" in the chat.
5. **Prose cards clip to one line** with no way to read them (`plugins/chat/client.tsx`, `truncate`).
6. Minor: `pkill 'herd[r]'`-style patterns slip past the guard; `-f` patterns naming bun/node can
   over-refuse.

## What was stopped, and what was lost

Nothing was lost. SHE-27 … SHE-33 were stopped because their worktrees had been cut while the space
pointed at the repo and then orphaned when the folder moved back; none of them had written a line.
KCW-7 (ready to merge) and SER-26 (blocked on a scope decision) live in other spaces and were left as
they were until the human says otherwise.

To re-create the work, make the tasks again in a space whose folder is **this repo**:

- cards must be readable — prose cards expand, short ones stay one line
- Trusted proxy control: Off/On instead of a text box that reads "off"
- lost task briefs at launch: deliver the brief once the agent is in front, bounded retry
- herdr launch bookkeeping: wait for the shell, don't swallow `agent_not_ready`
- folder moves as a handoff (the human's own design)
- typing must never be held forever

## How to work in this repo, in one breath

`bun run typecheck` only — never `bun run test` on this machine. Every change goes through a PR; the
Check runs there. Conventional Commits with `[Problem]` / `[Solution]` / `[Self-Test Report]` bodies
(`AGENTS.md`). If `shepherdr merge` refuses a healthy branch with a false failure, fast-forward by hand
from `/home/alvin/projects/shepherdr` and push.
