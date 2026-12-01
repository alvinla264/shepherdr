# Check's synchronous child-process regression

Main Check [46581347417](https://github.com/alvinla264/shepherdr/actions/runs/46581347417), at `9593bf1`,
failed four cases of `test/engine-merge.test.ts` at their 60-second ceiling. The types/build job and the other two
shards passed. The previous main (`4a0b091`) and #26's PR Check passed the same merge cases in seconds.

## Diagnosis

Check used Bun 1.4.2. Bun's [upstream diagnosis](https://github.com/oven-sh/bun/pull/44581) identifies a runtime bug:
while `spawnSync` waits on its private event loop, garbage-collection finalizers release main-loop polls against
that private loop. Its poll count drifts; a later synchronous child call stops polling for completion. The child
can have exited successfully while its caller waits until the test timeout. The private loop is reused, so later
calls in the same worker can fail too. `node:child_process.execSync`, used by the real-git fixtures, uses this path.

The complete failed log accounts for all four failures and three between-test errors:

| Failure | Evidence and consequence |
| --- | --- |
| Task close | Timed out before `started()` finished. Its late `Engine.add()` then found a prefix reserved by a later test. |
| PR conflict/rebase | Timed out; its late continuation read `prs[1]` after another test had replaced the `FAKE_GH_STATE` environment value, giving `undefined`. |
| Failed/pending PR checks | Timed out while starting its task; the late `until()` rejected from `started()`. |
| Main-red notification | Timed out in fixture setup: `execSync('git init … && git commit …')` was killed with SIGTERM and empty output, before any GitHub status request. |

This is not evidence for longer GitHub waits, a task-ID data migration, or changed merge behavior. There was no
native stack capture from the original worker: attribution of those particular stalls is based on their signature,
the call sites and the deterministic reproduction below, rather than a claim that the original process was sampled.

## Regression and fix

`test/runtime.test.ts` runs `test/fixtures/spawnsync-loop.mjs` in a child with piped stderr and forced GC timing,
adapting upstream's regression. It asserts that all three writer objects were collected during a synchronous call,
then that the next child returns `polled\n`, exit code 0, without timing out. The collection assertion prevents a
false pass when the trigger was missed. The forced GC setting is confined to this child; an outer deadline kills
it if it hangs. Windows is skipped because the upstream bug and reproduction are POSIX-specific.

The red arm, PR Check [46584731077](https://github.com/alvinla264/shepherdr/actions/runs/46584731077), on Bun 1.4.2:

```text
collectedDuringCall: 3
stdout: ""                    # expected "polled\n"
exitedDueToTimeout: true       # expected false
exitCode: 0
```

Bun [1.4.3](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.3) contains upstream fix
[`13a98b0d` / #44581](https://github.com/oven-sh/bun/commit/13a98b0dbd136bcc5c98a8adfb53c909aa3183cc).
Both Check jobs use that first fixed patch release. Application code, data formats, test timeouts, assertions and
parallelism are otherwise unchanged. Local validation is typecheck only; runtime validation belongs on GitHub.
