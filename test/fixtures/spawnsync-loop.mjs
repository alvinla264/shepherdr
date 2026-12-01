// Reproduce the GC/poll-counter bug that made real-git merge tests time out on Bun 1.4.2.
// Adapted from Bun's deterministic regression: https://github.com/oven-sh/bun/pull/44581
// The parent must pipe stderr, so each of these writers owns a poll on the main loop.
globalThis.writers = []
const refs = []
for (let i = 0; i < 3; i++) {
  const writer = Bun.stderr.writer()
  writer.write('')
  writer.flush()
  globalThis.writers.push(writer)
  refs.push(new WeakRef(writer))
}
// WeakRefs keep their targets alive until the creating job ends.
await Bun.sleep(0)
Bun.spawnSync({
  cmd: ['true'],
  stdout: 'pipe',
  stderr: 'ignore',
  // The last option read: collect first to empty the free lists, then drop the writers so the next GC runs inside
  // spawnSync (the child sets BUN_JSC_slowPathAllocsBetweenGCs). Their polls must still be released on the main loop.
  get maxBuffer() { Bun.gc(true); globalThis.writers = null },
})
const collectedDuringCall = refs.filter((ref) => ref.deref() === undefined).length
const { stdout, exitedDueToTimeout, exitCode } = Bun.spawnSync({
  cmd: ['sh', '-c', 'sleep 0.1; echo polled'],
  stdout: 'pipe',
  stderr: 'pipe',
  timeout: 2000,
})
console.log(JSON.stringify({ collectedDuringCall, stdout: stdout.toString(), exitedDueToTimeout, exitCode }))
