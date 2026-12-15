// The shepherdr command, here (server/cli.ts) and on another machine (the helper's shepherdr, over the SSH tunnel's
// main.sock): shepherdr merge never waits on and on for an answer that isn't coming, as when Shepherdr restarted
// halfway or the tunnel dropped and left its end open (SHE-212's agent sat on one for 40 minutes).
import { describe, expect, test } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const perl = spawnSync('perl', ['-MJSON::PP', '-e1']).status === 0

/** run it to its end: what it printed, its exit code, and how long it took */
function run(argv: string[], env: Record<string, string>) {
  return new Promise<{ out: string; err: string; code: number | null; ms: number }>((done) => {
    const at = Date.now()
    const c = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } })
    let out = ''
    let err = ''
    c.stdout!.on('data', (d) => (out += d))
    c.stderr!.on('data', (d) => (err += d))
    c.on('close', (code) => done({ out, err, code, ms: Date.now() - at }))
  })
}

const noAnswer = (id: string) => [`shepherdr merge ${id} got no answer from Shepherdr in 1 s`, `shepherdr task show ${id}`, `run shepherdr merge ${id} again`]

describe('shepherdr merge with no answer coming', () => {
  test('here: it gives up after its wait and says what to do', async () => {
    // takes the call and never answers
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, fetch: () => new Promise<Response>(() => {}) })
    try {
      const env = { SHEPHERDR_URL: `http://127.0.0.1:${server.port}`, SHEPHERDR_MERGE_WAIT: '1000' }
      const r = await run([process.execPath, join(root, 'server', 'cli.ts'), 'merge', 'SHE-9'], env)
      expect(r.code).toBe(1)
      for (const words of noAnswer('SHE-9')) expect(r.err).toContain(words)
      expect(r.ms).toBeLessThan(8000)
      // task merge, its other name
      expect((await run([process.execPath, join(root, 'server', 'cli.ts'), 'task', 'merge', 'SHE-9'], env)).err).toContain(noAnswer('SHE-9')[0])
    } finally {
      server.stop(true)
    }
  })

  test.if(perl)('on another machine: the open end of a dropped tunnel ends it too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shep-cli-'))
    // main.sock as a dropped tunnel left it: it takes the call and never answers, nor closes
    const server = Bun.listen({ unix: join(dir, 'main.sock'), socket: { data() {} } })
    try {
      const helper = join(dir, 'bin', 'shepherdr')
      mkdirSync(join(dir, 'bin'))
      copyFileSync(join(root, 'helper', 'shepherdr'), helper)
      const r = await run(['perl', helper, 'merge', 'SHE-9'], { SHEPHERDR_MERGE_WAIT: '1000' })
      expect(r.code).toBe(1)
      for (const words of noAnswer('SHE-9')) expect(r.err).toContain(words)
      expect(r.ms).toBeLessThan(8000)
    } finally {
      server.stop(true)
    }
  })
})

describe('shepherdr secret run and env', () => {
  // Shepherdr's answer to secret run and env: the values, for the command to use here; it never prints them
  const values = { TOKEN: "a b'c$d", PLAIN: 'xyz' }
  const answer = async (req: Request) => {
    const b = (await req.json()) as { args: string[]; stdin?: string }
    return Response.json({ out: '', code: 0, ...(b.args[1] === 'run' || b.args[1] === 'env' ? { secrets: values } : {}), args: b.args, stdin: b.stdin ?? null })
  }

  /** each shepherdr, here and on another machine, against the answer above */
  async function each(check: (cmd: string[], cwd: string) => Promise<void>) {
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: answer })
    const dir = mkdtempSync(join(tmpdir(), 'shep-sec-'))
    mkdirSync(join(dir, 'bin'))
    copyFileSync(join(root, 'helper', 'shepherdr'), join(dir, 'bin', 'shepherdr'))
    const sock = perl ? Bun.serve({ unix: join(dir, 'main.sock'), fetch: answer }) : undefined
    process.env.SHEPHERDR_URL = `http://127.0.0.1:${server.port}`
    try {
      const repo = join(dir, 'repo')
      mkdirSync(repo)
      spawnSync('git', ['init', '-q'], { cwd: repo })
      writeFileSync(join(repo, '.gitignore'), '.env\n')
      await check([process.execPath, join(root, 'server', 'cli.ts')], repo)
      if (perl) await check(['perl', join(dir, 'bin', 'shepherdr')], repo)
    } finally {
      delete process.env.SHEPHERDR_URL
      server.stop(true)
      sock?.stop(true)
    }
  }

  /** run to its end, never blocking: Shepherdr's answer comes from this same process */
  const sh = (argv: string[], cwd: string) =>
    new Promise<{ stdout: string; stderr: string; status: number | null }>((done) => {
      const c = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: process.env })
      let stdout = ''
      let stderr = ''
      c.stdout!.on('data', (d) => (stdout += d))
      c.stderr!.on('data', (d) => (stderr += d))
      c.on('close', (status) => done({ stdout, stderr, status }))
    })

  test('run: the command gets each one in its environment, what it prints is masked, and its exit code goes back', async () => {
    await each(async (cmd, cwd) => {
      const check = `[ "$TOKEN" = "${values.TOKEN.replace(/\$/g, '\\$')}" ] && echo ok`
      // printed whole, split over two writes, and to stderr; one under 4 characters stays
      const script = `${check}; printf "[%s][%s]" "$TOKEN" "$PLAIN"; printf "a b"; sleep 0.2; printf "%s" "'c\\$d."; echo "$TOKEN" >&2; exit 3`
      const r = await sh([...cmd, 'secret', 'run', 'TOKEN', '--', 'sh', '-c', script], cwd)
      expect(r.stdout).toBe('ok\n[********][xyz]********.')
      expect(r.stderr).toBe('********\n')
      expect(r.status).toBe(3)
      // no command: nothing asked
      expect((await sh([...cmd, 'secret', 'run', 'TOKEN'], cwd)).stderr).toContain('Put the command after --')
    })
  })

  test('env: NAME=value lines in a file git ignores, readable by you only; refused where git would keep it', async () => {
    await each(async (cmd, cwd) => {
      writeFileSync(join(cwd, '.env'), 'OTHER=1\nexport TOKEN=old\n')
      const r = await sh([...cmd, 'secret', 'env', 'TOKEN', 'PLAIN'], cwd)
      expect(r.status).toBe(0)
      expect(r.stdout).not.toContain(values.TOKEN)
      const lines = readFileSync(join(cwd, '.env'), 'utf8').trim().split('\n').sort()
      expect(lines).toEqual(['OTHER=1', 'PLAIN=xyz', 'TOKEN="a b\'c\\$d"'])
      expect(statSync(join(cwd, '.env')).mode & 0o777).toBe(0o600)
      const kept = await sh([...cmd, 'secret', 'env', 'TOKEN', '--file', 'kept.env'], cwd)
      expect(kept.status).toBe(1)
      expect(kept.stdout).toContain('not ignored by git')
      expect(existsSync(join(cwd, 'kept.env'))).toBe(false)
      // a link, ignored or not, would carry it into the file it leads to
      writeFileSync(join(cwd, 'tracked.txt'), 'tracked\n')
      writeFileSync(join(cwd, '.gitignore'), '.env\nlink.env\n')
      if (!existsSync(join(cwd, 'link.env'))) symlinkSync('tracked.txt', join(cwd, 'link.env'))
      expect((await sh([...cmd, 'secret', 'env', 'TOKEN', '--file', 'link.env'], cwd)).stdout).toContain('is a link')
      expect(readFileSync(join(cwd, 'tracked.txt'), 'utf8')).toBe('tracked\n')
    })
  })
})

describe.if(perl)('a session owns its command route', () => {
  const command = join(root, 'bin', 'shepherdr')
  const router = join(root, 'helper', 'route.pl')
  /** A real process binds itself, then runs commands; its folder and env can be as stale as a shared tool's. */
  async function routed(route: Record<string, string>, commands: string[][], env: Record<string, string> = {}) {
    const home = mkdtempSync(join(tmpdir(), 'shep-route-'))
    const helper = join(home, '.shepherdr', 'helper')
    mkdirSync(join(helper, 'bin'), { recursive: true })
    copyFileSync(router, join(helper, 'route.pl'))
    copyFileSync(join(root, 'helper', 'shepherdr'), join(helper, 'bin', 'shepherdr'))
    const sock = Bun.serve({ unix: join(helper, 'main.sock'), fetch: async (req) => Response.json({ out: `${JSON.stringify(await req.json())}\n`, code: 0 }) })
    const spec = route.helper === 'own' ? { ...route, helper: join(helper, 'bin', 'shepherdr') } : route
    const code = `
      const router = ${JSON.stringify(router)}, spec = ${JSON.stringify(spec)}
      const bind = () => {
        const p = Bun.spawnSync(['perl', router, '--bind', String(process.pid), JSON.stringify(spec)])
        if (p.exitCode) throw new Error(p.stderr.toString())
      }
      bind()
      for (const args of ${JSON.stringify(commands)}) {
        if (args[0] === 'bind') { spec.chat = args[1]; bind(); continue }
        const p = Bun.spawnSync(args, { env: { ...process.env } })
        process.stdout.write(p.stdout); process.stderr.write(p.stderr)
        if (p.exitCode) process.exit(p.exitCode)
      }
    `
    try {
      return await run([process.execPath, '-e', code], { HOME: home, SHEPHERDR_HOME: join(home, '.shepherdr'), SHEPHERDR_CHAT: 'ST-1/Reviewer', SHEPHERDR_URL: 'http://127.0.0.1:7787', HERDR_PANE_ID: 'some-other-pane', ...env })
    } finally {
      sock.stop(true)
    }
  }

  test("an installed helper and the repo command ignore a stale chat, URL and login shell", async () => {
    const r = await routed({ helper: 'own', chat: 'SHE-9/Agent' }, [
      [command, 'show'],
      ['/bin/bash', '-lc', `PATH=${JSON.stringify(join(root, 'bin'))}:$PATH shepherdr show`],
      ['bind', 'space-key'],
      [command, 'show'],
      ['bind', 'SHE-10/Reviewer'],
      [command, 'show'],
    ])
    expect(r.code).toBe(0)
    expect(r.err).toBe('')
    expect(r.out.trim().split('\n').map((l) => JSON.parse(l).chat)).toEqual(['SHE-9/Agent', 'SHE-9/Agent', 'space-key', 'SHE-10/Reviewer'])
  })

  test('a stale URL reaches the owning live server; --url and a changed URL keep their explicit target', async () => {
    const live = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (req) => Response.json({ out: `live ${(await req.json() as { chat: string }).chat}\n`, code: 0 }) })
    const demo = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ out: 'demo target\n', code: 0 }) })
    const demoUrl = `http://127.0.0.1:${demo.port}`
    try {
      const r = await routed({ url: `http://127.0.0.1:${live.port}`, chat: 'SHE-9/Agent' }, [
        [command, 'show'],
        [command, '--url', demoUrl, 'show'],
        ['env', `SHEPHERDR_URL=${demoUrl}`, command, 'show'],
        ['env', 'SHEPHERDR_CHAT=SHE-9/Reviewer', command, 'show'],
      ])
      expect(r.code).toBe(0)
      expect(r.out).toBe('live SHE-9/Agent\ndemo target\ndemo target\nlive SHE-9/Reviewer\n')
    } finally {
      live.stop(true)
      demo.stop(true)
    }
  })

  test('a matching owner found by folder reaches that session from a shared executor, despite its stale env', async () => {
    const home = mkdtempSync(join(tmpdir(), 'shep-shared-'))
    const folder = join(home, 'task-worktree')
    mkdirSync(folder)
    const live = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (req) => Response.json({ out: `${(await req.json() as { chat: string }).chat}\n`, code: 0 }) })
    const code = `
      const owner = Bun.spawn(['/bin/sleep', '20'], { env: { ...process.env, SHEPHERDR_CHAT: 'SHE-9/Agent', SHEPHERDR_URL: '' }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
      try {
        const b = Bun.spawnSync(['perl', ${JSON.stringify(router)}, '--bind', String(owner.pid), JSON.stringify({ cwd: ${JSON.stringify(folder)}, chat: 'SHE-9/Agent', url: ${JSON.stringify(`http://127.0.0.1:${live.port}`)} })])
        if (b.exitCode) throw new Error(b.stderr.toString())
        const p = Bun.spawnSync([${JSON.stringify(command)}, 'show'], { cwd: ${JSON.stringify(folder)} })
        process.stdout.write(p.stdout); process.stderr.write(p.stderr); process.exit(p.exitCode)
      } finally { owner.kill(); await owner.exited }
    `
    try {
      // The tool's parent is the long-lived shared CLI (codex app-server), whose env points at an old URL.
      const r = await run(['/bin/bash', '-c', 'exec -a codex "$@"', 'shared-cli', process.execPath, '-e', code, 'app-server'], { HOME: home, SHEPHERDR_CHAT: 'ST-1/Reviewer', SHEPHERDR_URL: 'http://127.0.0.1:7787', HERDR_PANE_ID: 'stale-pane' })
      expect(r.code).toBe(0)
      expect(r.out).toBe('SHE-9/Agent\n')
    } finally {
      live.stop(true)
    }
  })

  test("a write overtaken by a newer run leaves that run's credential in place", async () => {
    const home = mkdtempSync(join(tmpdir(), 'shep-overtaken-'))
    const file = join(home, '.shepherdr', 'helper', 'credentials', '11111111-1111-4111-8111-111111111111')
    const owner = spawn('/bin/sleep', ['20'], { stdio: 'ignore' })
    // one attempt: the run it is for (started), when it was made (at), and which attempt of this worker it is (seq)
    const bindWith = (started: number, capability: string, seq: number, at = started) =>
      spawnSync('perl', [router, '--bind', String(owner.pid), JSON.stringify({ chat: 'SHE-9/Agent', url: 'http://127.0.0.1:7787', capability, credentialFile: file, started, at, seq })], { env: { ...process.env, HOME: home } })
    const bind = (started: number, capability: string) => bindWith(started, capability, 1)
    try {
      // the run a restart replaced wrote first, then the replacement; then the replaced one's write lands late
      expect(bind(2000, 'newer').status).toBe(0)
      expect(bind(1000, 'older').status).toBe(0)
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ capability: 'newer', started: 2000 })
      // a run that really is newer still replaces it
      expect(bind(3000, 'newest').status).toBe(0)
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ capability: 'newest', started: 3000 })
      // a retry of the same run is ordered by its attempt: an earlier attempt's late write leaves the later one in place
      expect(bindWith(3000, 'later', 5).status).toBe(0)
      expect(bindWith(3000, 'earlier', 4).status).toBe(0)
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ capability: 'later', seq: 5 })
      // after a worker restart the attempt sequence starts again, and the run's start time has not moved: the attempt's own
      // clock is what says the new worker's write is the newer one, so a live run is not left with a dead proof
      expect(bindWith(3000, 'next-worker', 1, 9000).status).toBe(0)
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ capability: 'next-worker', seq: 1 })
      // the ordering is what the write holds while it compares and renames
      expect(existsSync(`${file}.lock`)).toBe(true)
    } finally {
      await new Promise<void>((resolve) => {
        owner.once('exit', () => resolve())
        owner.kill()
      })
    }
  })

  test('a route left at a reused pid does not claim the new process', async () => {
    const local = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ out: 'local target\n', code: 0 }) })
    const home = mkdtempSync(join(tmpdir(), 'shep-reused-'))
    const dir = join(home, '.shepherdr', 'helper', 'routes')
    mkdirSync(dir, { recursive: true })
    const code = `
      await Bun.write(${JSON.stringify(dir)} + '/' + process.pid + '.json', JSON.stringify({ stamp: 'another start', chat: 'wrong', helper: '/missing' }))
      const p = Bun.spawnSync([${JSON.stringify(command)}, 'show'])
      process.stdout.write(p.stdout); process.stderr.write(p.stderr); process.exit(p.exitCode)
    `
    try {
      const r = await run([process.execPath, '-e', code], { HOME: home, SHEPHERDR_URL: `http://127.0.0.1:${local.port}` })
      expect(r.code).toBe(0)
      expect(r.out).toBe('local target\n')
    } finally {
      local.stop(true)
    }
  })
})
