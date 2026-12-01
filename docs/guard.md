# The live-session guard

An agent's shell can run `systemctl --user stop herdr.service`, `pkill bun`, `herdr server stop` or `shepherdr update`.
Any of those takes down the Shepherdr and herdr the human is using, with every assistant and task in it. The guard is
the seatbelt for that: a small directory put **first on every agent's PATH** so those few commands meet a wrapper
before the real one.

It is a seatbelt, not a boundary. It stops the ordinary ways an agent, a script it runs, or a prompt-injected command
word would reach `stop`, `restart`, `mask` or `kill`. It does not stop `kill -9 <pid>` with the number, `/run/…/bin/…`
or a Nix store path named in full, a `PATH=` of the command's own, or anything already inside the host's own shell.

## Where it is

`bin/guard/`: five names, `systemctl`, `pkill`, `killall`, `herdr`, `shepherdr`, each a link to `.guard`, one POSIX
`sh` script. It runs no Python, hardcodes no store path, and runs no external helper before the command it passes to.

`agentEnv` (`server/live/box.ts`) puts it first for every agent Shepherdr launches — coordinator, task agent, the
reviewers they start, here and on another machine (the helper copies the five files there, `install.ts`) — and sets
`SHEPHERDR_GUARD_PATH` to the PATH as it was. Each wrapper:

1. looks at the command and its arguments (`guard_verdict`, a pure function of them: allow, or refuse with a reason);
2. refusing, prints one line naming who refused it and that the human can run it, and exits 1 without running
   anything else;
3. otherwise finds the real command with `command -v` against `SHEPHERDR_GUARD_PATH` (never this directory) and
   `exec`s it with the arguments untouched. The agent's PATH keeps the guard first, so what that command starts is
   guarded too.

An Autopilot run in its own Linux sandbox gets no guard: it already has no host systemd, PID space, herdr socket or
Shepherdr home to reach.

## Refused

One plain line, exit 1, nothing run:

| command | refused when |
| --- | --- |
| `systemctl` | `stop`, `restart`, `try-restart`, `condrestart`, `force-reload`, `reload-or-restart`, `reload-or-try-restart`, `try-reload-or-restart`, `kill`, `mask` or `isolate` of a unit named `*herdr*` (so `herdr.service`, `herdr-core`, `shepherdr.service`), `hc-*` (herdr-core's holders), or of `--all`, `default.target`, `multi-user.target`, `graphical.target`, `rescue.target`, `emergency.target`, or a unit glob (`*`, `?`, `[`); `disable --now` of those units |
| `pkill`, `killall` | a name or pattern that matches one of the live session's own processes. `pkill` reads its pattern as a regex against a process name, `pkill -f` (or a cluster like `-9f`, or `-fualvin`) against the whole command line, `killall` a literal name (or with `-r`, or BSD's `-m`, a regex against a name); `-i`/`-I` folds case. Refused when it matches one of the names `bun`, `node`, `perl`, `sh`, `bash`, `dash`, `zsh`, `systemd`, `systemctl`, `herdr`, `herdr-core`, `shepherdr`, or anything under `hc-` (herdr-core's holders, however many); or, with `-f`, one of the live command lines: `bun server/main.ts`, `.releases/…/server/main.ts`, `main.ts`, `server/cli.ts`, `scripts/supervise.ts`, `plugin.ts`, `herdr server`, `herdr-core serve`, `herdr-core hold …`, `shepherdr`. Those lines are listed in the script and again from this machine's own installation (`guard_main` passes its checkout as `SHEPHERDR_GUARD_ROOT`), so `bun /home/me/.*/scripts/supervise.ts` is refused too. The pattern is read as the regex it is: `herd[r]`, `h.rdr`, `herd(r)`, `herdr?`, `herdrx*`, `h[er]+dr`, `bun(-debug)?`, `bun.*` and `server/main\.ts` all reach it, `|` is tried branch by branch (a group inside a group too), a group is one atom for a quantifier after it, and `^`/`$` anchor the search, so `^bun$` passes. A class's own `!` stays a plain character (`herd[!r]` is refused), a word-boundary escape is dropped, and `killall -m herd[r]` is read as a regex. It is a search, so the whole pattern must match somewhere in the name or line: `bun test`, `bun+server/main.ts` and `node_modules/.bin/vite` name nothing live and pass. Also refused: a pattern of nothing but wildcards (`pkill -f .`, `killall -r '.*'`), one that can match nothing at all (`pkill -f 'x?'`), and one with an empty branch (`pkill 'herdrx|'`) or more than 16 branches, which match far more than one can check; `-u`/`--user` with no name at all (`killall -u alvin`, every process of that user) |
| `herdr` | `start`, `stop`, `restart`; `update`; `server stop`; `session stop` or `session delete`, after any `--session`/`--machine`/`--remote` |
| `shepherdr` | `install`, `update`, `uninstall`, `migrate`, `web`, `secrets`; `secret set`, `secret rm`, `secret elevenlabs` — after any leading `--url`, `--space`, `--machine` or `--home` |

A refusal reads, for example:

```text
guard: SHE-21/Agent refused: systemctl --user stop herdr.service would stop the live herdr/Shepherdr unit herdr.service. The human can run it; ask them.
```

## Passes, untouched

Everything else, with its arguments as they were: `systemctl --user status herdr.service`, `systemctl --user
set-property herdr.service CPUWeight=1000`, `systemctl --user restart some-other.service`; `pkill -f vite`,
`killall chrome`, `pkill sleep`; `herdr status`, `herdr pane list`, `herdr agent start …`, `herdr session list`;
`shepherdr task list`, `shepherdr restart SHE-12` (a task's own agent), `shepherdr set heartbeat.when …`,
`shepherdr space remove …`, `shepherdr secret ask …`, `shepherdr merge …`, `shepherdr doctor`.

Some patterns that would not have hurt are still refused (a repetition such as `bun.{1}`: the guard reads the words
of a regex it cannot carry as a glob), and one that names a live word in passing is not (`pkill -f 'bun test'`,
`pkill -f node_modules/.bin/vite` pass: no live command line contains them). A shell that unsets
`SHEPHERDR_GUARD_PATH` gets "cannot find the real …" and exit 127 rather than a wrapper that runs itself.

## Not covered

- `kill -9 <pid>` with a number, `kill $(pgrep …)` (pgrep is not guarded), or the same command by its full store path.
- Clearing PATH, `env PATH=…`, or a subprocess started before the guard was on PATH.
- Host root, systemd itself, and anything the human runs outside an agent.
- A regex construct the guard does not carry as a glob: a repetition (`herdr{2}`, `herd{,2}r`) is read as plain
  words with its braces taken out. A group inside a group is written out first; more than 16 branches is refused
  rather than read. A pattern carrying a literal `|` the guard cannot place is refused.
- A live process whose command line or name is not one of the shapes the guard knows: the lists hold this machine's
  checkout path plus a representative one, the `bun`/`node` runs of `server/main.ts`, `scripts/supervise.ts`, `cli.ts`
  and `plugin.ts`, `herdr`, `herdr-core` and `shepherdr`; a renamed entry point or a process started some other way is
  not matched.

## Changing it

`guard_verdict` in `bin/guard/.guard` is the policy: pure `sh`, no I/O beyond the one variable `guard_main` sets
(`SHEPHERDR_GUARD_ROOT`). The live session's own names and command
lines are the two lists above `guard_kill_one`; change those with the policy when the live session's shape changes.
`test/guard.test.ts` holds the table of what
is allowed and refused and runs it directly; the same file proves a refusal never reaches a stub real binary, and that
the launch puts the directory first. Add a case to both.
