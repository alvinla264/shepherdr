// The CI runtime must collect child exits even when a GC finalizes main-loop polls during a synchronous git call.
// Regression for main Check 46581347417; the deterministic mechanism comes from https://github.com/oven-sh/bun/pull/44581.
import { expect, test } from 'bun:test'
import { join } from 'node:path'

test.skipIf(process.platform === 'win32')('GC during a synchronous child call leaves the next child able to finish', async () => {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures', 'spawnsync-loop.mjs')], {
    env: { ...process.env, BUN_JSC_slowPathAllocsBetweenGCs: '3' },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 10_000,
    killSignal: 'SIGKILL',
  })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  expect({ out: out.trim(), err, code }).toEqual({
    out: JSON.stringify({ collectedDuringCall: 3, stdout: 'polled\n', exitedDueToTimeout: false, exitCode: 0 }),
    err: '',
    code: 0,
  })
})
