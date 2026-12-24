// Chat agents: a chat needs a CLI whose log Shepherdr can find and read, so Settings, the restart sheet and the CLI
// itself offer Claude Code, Codex and pi, say why nothing else is there, and refuse it before anything starts.
import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { Agents, type AgentRecord } from '../server/live/agents.ts'
import { capturedTranscript } from '../server/live/autopilot-sandbox.ts'
import { Chats } from '../server/live/chats.ts'
import { LOG_FINDERS, piSessionDir } from '../server/live/readers/find.ts'
import { settledHistory } from './history-fixtures.ts'
import { CHAT_KINDS, chatProblem, readerFor } from '../server/live/readers/index.ts'
import { harnessProblem, restartInfo } from '../server/live/restart.ts'
import { CATALOG, KIND, REVIEWERS, Settings } from '../server/live/settings.ts'

const row = (key: string) => CATALOG.flatMap((s) => s.rows).find((r) => r.key === key)!
const fresh = () => new Settings({ everywhere: {}, machine: {}, spaces: {} })

describe('which CLIs can hold a chat', () => {
  test('the ones with both a runtime log finder and a reader, by their herdr kind', () => {
    expect(CHAT_KINDS).toEqual(['claude', 'codex', 'pi'])
    for (const kind of CHAT_KINDS) {
      expect(readerFor(kind)).toBeDefined()
      expect(LOG_FINDERS[kind]).toBeFunction()
    }
    // the older names still find theirs; a CLI without a reader says so in plain words
    expect(readerFor('claude-code')).toBeDefined()
    expect(readerFor('gemini')).toBeUndefined()
    expect(chatProblem('gemini')).toBe('gemini does not support Shepherdr chat: no chat log reader is available. Choose claude, codex, pi. Headless review support is separate.')
    expect(chatProblem('pi')).toBeUndefined()
  })

  test('Settings offers those only for Tasks, Coordinators and Backup; another is refused and saves nothing', () => {
    const settings = fresh()
    for (const key of ['task.agent', 'coordinator.agent', 'task.fallback']) {
      expect(row(key).options!.filter((v) => v !== 'off')).toEqual(['Claude Code', 'Codex', 'pi'])
      const was = settings.get(key)
      for (const value of ['Gemini', 'Cursor', 'Antigravity']) {
        expect(settings.set(key, value)).toMatchObject({ ok: false, error: expect.stringContaining('no chat log reader') })
        expect(settings.get(key)).toBe(was)
      }
    }
    expect(settings.set('task.fallback', 'off').ok).toBe(true)
    // a choice saved before this rule stays readable, but starting on it is refused (below)
    expect(new Settings({ everywhere: { 'task.agent': 'Antigravity' }, machine: {}, spaces: {} }).get('task.agent')).toBe('Antigravity')
    // headless reviewers are their own list, and unchanged
    expect(REVIEWERS).toEqual(['Codex', 'Claude Code', 'pi'])
    expect(settings.set('reviewer.agent', 'Codex').ok).toBe(true)
    expect(KIND['pi']).toBe('pi')
  })

  test('a launch or restart on another CLI fails first, with no callback run and no record made', async () => {
    const agents = new Agents()
    try {
      const spec = { key: 'gemini-chat', name: 'gemini-chat', kind: 'gemini', cwd: '/tmp', workspace: 'test' }
      let stopped = false
      await expect(agents.ensure(spec)).rejects.toThrow('no chat log reader')
      await expect(agents.restart(spec, async () => void (stopped = true))).rejects.toThrow('no chat log reader')
      expect(stopped).toBe(false)
      expect(agents.record(spec.key)).toBeUndefined()
    } finally {
      agents.stop()
    }
  })

  test('the files it is checked against are only those its CLI leaves readable in the pane', () => {
    const agents = new Agents()
    const rec = (kind: string, system: string) => ({ key: 'p:test:repo', name: 'shep-repo', kind, cwd: '/tmp', workspace: 'repo', logs: [], started: 1, system }) as unknown as Parameters<typeof agents.filesOf>[0]
    try {
      // claude keeps its command line: its own hooks' settings and instructions are read back from the pane
      expect(Object.keys(agents.filesOf(rec('claude', 'You are the coordinator.')))).toEqual(['--settings', '--append-system-prompt-file'])
      expect(agents.filesOf(rec('claude', 'You are the coordinator.'))['--settings']).toEndWith('/hooks/shep-repo.settings.json')
      // pi writes over its own argv as it starts, so a pane can prove nothing of it: what it runs on is never claimed
      expect(agents.filesOf(rec('pi', 'You are the coordinator.'))).toEqual({})
    } finally {
      agents.stop()
    }
  })

  test('a relaunch lets its own start callback replace the agent', async () => {
    const agents = new Agents()
    let launched = 0
    // the launch itself belongs to herdr; here only the handover through ensure is under test
    ;(agents as unknown as { launch: (s: unknown) => Promise<null> }).launch = async () => (launched++, null)
    try {
      const spec = { key: 'relaunch-chat', name: 'relaunch-chat', kind: 'codex', cwd: '/tmp', workspace: 'test' }
      await agents.relaunch(spec.key, false, () => agents.ensure(spec))
      expect(launched).toBe(1)
    } finally {
      agents.stop()
    }
  })

  test('a launch whose owner stopped during preparation never starts', async () => {
    const agents = new Agents()
    const spec = { key: 'late-worker', name: 'late-worker', kind: 'codex', cwd: '/tmp', workspace: 'test' }
    let prepared = false
    agents.prepare = async (s) => {
      prepared = true
      return { ...s, env: {}, isolation: { run: 'run-1', home: '/tmp/late', control: '/tmp/control', path: '/tmp/late/wrapper' } }
    }
    agents.launchAllowed = () => {
      if (prepared) throw new Error('This Autopilot run has stopped.')
    }
    try {
      await expect(agents.ensure(spec)).rejects.toThrow('has stopped')
      expect(agents.record(spec.key)).toBeUndefined()
    } finally {
      agents.stop()
    }
  })

  test('the restart sheet lists readable kinds only, while a chat already on one without a reader still says what it runs', () => {
    const info = restartInfo({ role: 'task', on: { kind: 'gemini' }, want: { kind: 'codex' }, kinds: ['gemini', 'cursor', 'claude', 'codex', 'pi'], working: false })
    expect(info.on.kind).toBe('gemini')
    expect(info.clis.map((c) => c.kind)).toEqual(['claude', 'codex', 'pi'])
    expect(harnessProblem({ kind: 'gemini' })).toContain('no chat log reader')
    expect(harnessProblem({ kind: 'gemini' })).toContain('Headless review support is separate')
  })
})

/* ---------- Pi session ownership: a same-cwd helper never becomes the coordinator's transcript ---------- */

const piRoot = mkdtempSync(join(tmpdir(), 'shep-pi-owner-'))
const piEnv = process.env.PI_CODING_AGENT_DIR
process.env.PI_CODING_AGENT_DIR = join(piRoot, 'agent')
afterAll(() => {
  if (piEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = piEnv
  rmSync(piRoot, { recursive: true, force: true })
})

const piHeader = (id: string, cwd: string, at: number) =>
  JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date(at).toISOString(), cwd }) + '\n'
const piMessage = (id: string, role: 'user' | 'assistant', text: string, at: number) =>
  JSON.stringify({ type: 'message', id, parentId: null, timestamp: new Date(at).toISOString(), message: { role, content: [{ type: 'text', text }], ...(role === 'assistant' ? { stopReason: 'stop' } : {}) } }) + '\n'
const piFile = (dir: string, at: number, id: string) => join(dir, `${new Date(at).toISOString().replace(/[:.]/g, '-')}_${id}.jsonl`)
function writePi(file: string, text: string, mtime: number) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  utimesSync(file, new Date(mtime), new Date(mtime))
}
type ChatRecord = { kind: string; logs: string[]; sessionId?: string; ownedSessions?: string[] }
function chatsFor(records: Record<string, ChatRecord>, opts: { waiting?: () => unknown[]; info?: (key: string) => unknown } = {}) {
  const agents = {
    record: (key: string) => records[key],
    sessionOwner: (id: string, key: string) => Object.entries(records).find(([k, o]) => k !== key && (o.sessionId === id || o.ownedSessions?.includes(id)))?.[0],
    status: () => 'idle',
    background: () => undefined,
    stillRuns: () => undefined,
    reviewers: { list: () => [] },
    sentLately: () => [],
    waiting: () => opts.waiting?.() ?? [],
    typedSince: () => [],
    failedLately: () => [],
    holdOf: () => undefined,
    info: (key: string) => opts.info?.(key),
    runtime: () => undefined,
    runtimeHook: () => undefined,
  }
  return new Chats(agents as never, (key) => key, () => 'You', join(piRoot, 'cache'))
}
const textsOf = (messages: { text?: string }[]) => messages.map((m) => m.text).filter((x): x is string => !!x)

describe('Pi transcript ownership', () => {
  test('a newer independent helper session in the same cwd is not attached by discoverLog and never resurfaces on chat updates', async () => {
    const key = 'p:test:overherdr'
    const cwd = join(piRoot, 'same-cwd')
    const dir = piSessionDir(cwd)
    const now = Date.now()
    const coordId = '11111111-1111-4111-8111-111111111111'
    const helperId = '22222222-2222-4222-8222-222222222222'
    const coord = piFile(dir, now - 20_000, coordId)
    const helper = piFile(dir, now - 10_000, helperId)
    writePi(coord,
      piHeader(coordId, cwd, now - 20_000) +
      piMessage('c1', 'user', 'Coordinator prompt', now - 19_000) +
      piMessage('a1', 'assistant', 'Coordinator reply', now - 18_000),
      now - 5_000)
    const helperText =
      piHeader(helperId, cwd, now - 10_000) +
      piMessage('h1', 'user', 'Research helper prompt', now - 9_000) +
      piMessage('a2', 'assistant', 'Helper brief reply', now - 8_000)
    writePi(helper, helperText, now - 1_000)

    const agents = new Agents()
    try {
      agents.records[key] = { key, name: 'coordinator', kind: 'pi', cwd, workspace: 'overherdr', logs: [], sessionId: coordId, started: now - 20_000 }
      agents.discoverLog(key)
      expect(agents.record(key)?.logs).toEqual([coord])
      expect(agents.record(key)?.ownedSessions).toEqual([coordId])
      // the newer helper transcript is left untouched
      expect(readFileSync(helper, 'utf8')).toBe(helperText)

      const record = agents.record(key)!
      const chats = chatsFor({ [key]: { ...record, logs: [...record.logs] } })
      let chat = await settledHistory(chats, key)
      expect(textsOf(chat.messages)).toEqual(['Coordinator prompt', 'Coordinator reply'])
      expect(textsOf(chat.messages)).not.toContain('Research helper prompt')
      expect(textsOf(chat.messages)).not.toContain('Helper brief reply')

      // repeated chat updates from the real coordinator never bring the helper prompt back
      for (const n of [1, 2]) {
        const at = now + n * 10_000
        appendFileSync(coord, piMessage(`u${n}`, 'user', `Coordinator follow-up ${n}`, at) + piMessage(`r${n}`, 'assistant', `Coordinator answer ${n}`, at + 1_000))
        utimesSync(coord, new Date(at + 1_000), new Date(at + 1_000))
        chats.pull(key)
        chat = await settledHistory(chats, key)
        expect(textsOf(chat.messages)).toContain(`Coordinator follow-up ${n}`)
        expect(textsOf(chat.messages)).not.toContain('Research helper prompt')
        expect(textsOf(chat.messages)).not.toContain('Helper brief reply')
      }
      expect(readFileSync(helper, 'utf8')).toBe(helperText)
    } finally {
      agents.stop()
    }
  })

  test('follow after /new uses herdr\'s active session id and ignores a newer same-cwd helper even before the new log exists', async () => {
    const key = 'p:test:follow'
    const name = 'coordinator'
    const cwd = join(piRoot, 'follow')
    const dir = piSessionDir(cwd)
    const now = Date.now()
    const oldId = '33333333-3333-4333-8333-333333333333'
    const newId = '44444444-4444-4444-8444-444444444444'
    const helperId = '55555555-5555-4555-8555-555555555555'
    const old = piFile(dir, now - 100_000, oldId)
    const fresh = piFile(dir, now, newId)
    const helper = piFile(dir, now - 50_000, helperId)
    writePi(old, piHeader(oldId, cwd, now - 100_000) + piMessage('o1', 'user', 'Earlier coordinator session', now - 99_000), now - 90_000)
    const helperText = piHeader(helperId, cwd, now - 50_000) + piMessage('h1', 'user', 'Helper touched after command', now - 50_000)
    // helper is newer on disk, but its own session started long before the /new command
    writePi(helper, helperText, now - 500)

    const agents = new Agents()
    try {
      agents.records[key] = { key, name, kind: 'pi', cwd, workspace: 'overherdr', logs: [old], sessionId: oldId, ownedSessions: [oldId], started: now - 100_000 }
      agents.live.set(name, { name, agent: 'pi', agent_status: 'idle', pane_id: 'pane', workspace_id: 'ws', tab_id: 'tab', cwd, interactive_ready: true, agent_session: { source: 'herdr:pi', agent: 'pi', kind: 'id', value: newId } })
      // /new has switched herdr's active session, but Pi writes the new log only on the next message: never attach the helper
      agents.follow(key, now, [0])
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(agents.record(key)?.sessionId).toBe(oldId)
      expect(agents.record(key)?.logs).toEqual([old])
      expect(readFileSync(helper, 'utf8')).toBe(helperText)

      writePi(fresh, piHeader(newId, cwd, now) + piMessage('n1', 'user', 'New coordinator session', now + 1), now + 100)
      agents.follow(key, now, [0])
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(agents.record(key)?.sessionId).toBe(newId)
      expect(agents.record(key)?.logs).toEqual([old, fresh])
      expect(agents.record(key)?.ownedSessions).toEqual([oldId, newId])
      expect(readFileSync(helper, 'utf8')).toBe(helperText)
    } finally {
      agents.stop()
    }
  })

  test('genuine /new and /resume transitions keep earlier coordinator history, including a newer session resumed back from', async () => {
    const key = 'p:test:transitions'
    const cwd = join(piRoot, 'transitions')
    const dir = piSessionDir(cwd)
    const now = Date.now()
    const aId = '66666666-6666-4666-8666-666666666666'
    const bId = '77777777-7777-4777-8777-777777777777'
    const aFile = piFile(dir, now - 30_000, aId)
    const bFile = piFile(dir, now - 10_000, bId)
    writePi(aFile,
      piHeader(aId, cwd, now - 30_000) +
      piMessage('a-u1', 'user', 'History A user', now - 29_000) +
      piMessage('a-r1', 'assistant', 'History A reply', now - 28_000),
      now - 28_000)
    writePi(bFile,
      piHeader(bId, cwd, now - 10_000) +
      piMessage('b-u1', 'user', 'History B user', now - 9_000) +
      piMessage('b-r1', 'assistant', 'History B reply', now - 8_000),
      now - 8_000)

    const agents = new Agents()
    try {
      const record = { key, name: 'coordinator', kind: 'pi', cwd, workspace: 'overherdr', logs: [aFile], sessionId: aId, ownedSessions: [aId], started: now - 30_000 }
      agents.records[key] = record
      const learn = (value: string) => (agents as unknown as { learnSession: (k: string, a: object) => void }).learnSession(key, { agent_session: { kind: 'path', value } })
      learn(bFile)
      expect(record.sessionId).toBe(bId)
      expect(record.logs).toEqual([aFile, bFile])
      expect(record.ownedSessions).toEqual([aId, bId])
      const chats = chatsFor({ [key]: record })
      let chat = await settledHistory(chats, key)
      expect(textsOf(chat.messages)).toEqual(['History A user', 'History A reply', 'History B user', 'History B reply'])

      // deliberate /resume back to an older session: the previously current newer session stays as history
      learn(aFile)
      expect(record.sessionId).toBe(aId)
      expect(record.logs).toEqual([aFile, bFile])
      expect(record.ownedSessions).toEqual([aId, bId])
      chat = await settledHistory(chats, key)
      expect(textsOf(chat.messages)).toEqual(['History A user', 'History A reply', 'History B user', 'History B reply'])
    } finally {
      agents.stop()
    }
  })

  test('already-linked foreign transcript is not rendered when the ownership ledger proves it foreign, and chat updates keep it out without touching files or record', async () => {
    const key = 'p:test:saved'
    const cwd = join(piRoot, 'saved')
    const dir = piSessionDir(cwd)
    const now = Date.now()
    const coordId = '88888888-8888-4888-8888-888888888888'
    const helperId = '99999999-9999-4999-8999-999999999999'
    const coord = piFile(dir, now - 20_000, coordId)
    const helper = piFile(dir, now - 10_000, helperId)
    writePi(coord,
      piHeader(coordId, cwd, now - 20_000) +
      piMessage('c1', 'user', 'Saved coordinator prompt', now - 19_000) +
      piMessage('a1', 'assistant', 'Saved coordinator reply', now - 18_000),
      now - 5_000)
    const helperText =
      piHeader(helperId, cwd, now - 10_000) +
      piMessage('h1', 'user', 'Saved helper research prompt', now - 9_000) +
      piMessage('a2', 'assistant', 'Saved helper brief reply', now - 8_000)
    writePi(helper, helperText, now - 1_000)
    const record = { key, name: 'coordinator', kind: 'pi', cwd, workspace: 'overherdr', logs: [coord, helper], sessionId: coordId, started: now - 20_000 }
    const helperOwner = { key: 'p:test:saved-helper', name: 'helper', kind: 'pi', cwd, workspace: 'overherdr', logs: [helper], sessionId: helperId, ownedSessions: [helperId], started: now - 10_000 }
    const pending = [{ id: 'pending-1', key, text: 'Pending message stays', at: now + 99_999 }]
    const chats = chatsFor({ [key]: record, [helperOwner.key]: helperOwner }, { waiting: () => pending })

    let chat = await settledHistory(chats, key)
    expect(textsOf(chat.messages)).toEqual(['Saved coordinator prompt', 'Saved coordinator reply', 'Pending message stays'])
    expect(chat.messages.find((m) => m.text === 'Pending message stays')?.waiting).toBe(true)

    for (const n of [1, 2]) {
      const at = now + n * 10_000
      appendFileSync(coord, piMessage(`u${n}`, 'user', `Saved coordinator update ${n}`, at) + piMessage(`r${n}`, 'assistant', `Saved coordinator update reply ${n}`, at + 1_000))
      utimesSync(coord, new Date(at + 1_000), new Date(at + 1_000))
      chats.pull(key)
      chat = await settledHistory(chats, key)
      expect(textsOf(chat.messages)).toContain(`Saved coordinator update ${n}`)
      expect(textsOf(chat.messages)).not.toContain('Saved helper research prompt')
      expect(textsOf(chat.messages)).not.toContain('Saved helper brief reply')
      expect(textsOf(chat.messages)).toContain('Pending message stays')
    }
    expect(record.logs).toEqual([coord, helper])
    expect(readFileSync(helper, 'utf8')).toBe(helperText)
  })

  test('follow without herdr active only switches to already-owned history and never guesses an unknown same-cwd log', async () => {
    const key = 'p:test:follow-owned'
    const cwd = join(piRoot, 'follow-owned')
    const dir = piSessionDir(cwd)
    const now = Date.now()
    const aId = '12121212-1212-4212-8212-121212121212'
    const bId = '13131313-1313-4313-8313-131313131313'
    const helperId = '14141414-1414-4414-8414-141414141414'
    const aFile = piFile(dir, now - 100_000, aId)
    const bFile = piFile(dir, now - 50_000, bId)
    const helper = piFile(dir, now - 20_000, helperId)
    writePi(aFile, piHeader(aId, cwd, now - 100_000) + piMessage('a1', 'user', 'Owned history A', now - 99_000), now - 90_000)
    writePi(bFile, piHeader(bId, cwd, now - 50_000) + piMessage('b1', 'user', 'Owned history B', now - 49_000), now - 40_000)
    const helperText = piHeader(helperId, cwd, now - 20_000) + piMessage('h1', 'user', 'Unknown helper prompt', now - 19_000)
    writePi(helper, helperText, now - 500)
    const agents = new Agents()
    try {
      const record = { key, name: 'coordinator', kind: 'pi', cwd, workspace: 'overherdr', logs: [aFile], sessionId: bId, ownedSessions: [aId, bId], started: now - 100_000 }
      agents.records[key] = record
      // /resume back to owned history A: its file changed after the command, while the unknown helper is even newer
      appendFileSync(aFile, piMessage('a2', 'user', 'Resumed A', now - 1))
      utimesSync(aFile, new Date(now - 1), new Date(now - 1))
      agents.follow(key, now, [0])
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(record.sessionId).toBe(aId)
      expect(record.logs).toEqual([aFile])
      expect(readFileSync(helper, 'utf8')).toBe(helperText)

      // /new without herdr naming it: a new transcript is followed once it contains a message this chat itself sent
      const unknownKey = `${key}-new`
      const newId = '15151515-1515-4515-8515-151515151515'
      const newFile = piFile(dir, now, newId)
      const helperTwoId = '16161616-1616-4616-8616-161616161616'
      const helperTwo = piFile(dir, now - 30_000, helperTwoId)
      writePi(helperTwo, piHeader(helperTwoId, cwd, now - 30_000) + piMessage('h2', 'user', 'Unposted helper prompt', now - 29_000), now - 500)
      writePi(newFile, piHeader(newId, cwd, now) + piMessage('n1', 'user', 'Message sent from this chat', now + 1), now - 800)
      const unknown = { key: unknownKey, name: 'coordinator2', kind: 'pi', cwd, workspace: 'overherdr', logs: [bFile], sessionId: bId, ownedSessions: [bId], started: now - 50_000 }
      agents.records[unknownKey] = unknown
      const typed = (agents as unknown as { typed: { id: string; key: string; text: string; at: number }[] }).typed
      typed.push({ id: 'sent-1', key: unknownKey, text: 'Message sent from this chat', at: now + 10 })
      agents.follow(unknownKey, now, [0])
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unknown.sessionId).toBe(newId)
      expect(unknown.logs).toEqual([bFile, newFile])
      expect(unknown.ownedSessions).toEqual([bId, newId])
      expect(readFileSync(helper, 'utf8')).toBe(helperText)
      expect(readFileSync(helperTwo, 'utf8')).toContain('Unposted helper prompt')

      // common message (e.g. "continue") in both the coordinator's new transcript and an independent same-cwd helper
      // leaves the choice ambiguous: neither is attached by freshness
      const commonKey = `${key}-common`
      const commonId = '17171717-1717-4717-8717-171717171717'
      const commonHelpId = '18181818-1818-4818-8818-181818181818'
      const commonFile = piFile(dir, now + 40, commonId)
      const commonHelp = piFile(dir, now + 30, commonHelpId)
      writePi(commonFile, piHeader(commonId, cwd, now + 20) + piMessage('cm1', 'user', 'continue', now + 100), now + 110)
      const common: AgentRecord = { key: commonKey, name: 'coordinator3', kind: 'pi', cwd, workspace: 'overherdr', logs: [], sessionId: bId, ownedSessions: [bId], started: now + 10 }
      agents.records[commonKey] = common
      typed.push({ id: 'sent-2', key: commonKey, text: 'continue', at: now + 50 })
      // an old helper message from before the command is not evidence for this /new, even when its file was touched now
      writePi(commonHelp, piHeader(commonHelpId, cwd, now - 10_000) + piMessage('ch1', 'user', 'continue', now - 9_000), now + 120)
      agents.follow(commonKey, now + 40, [0])
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(common.sessionId).toBe(bId)
      expect(common.logs).toEqual([])
      // when helper and coordinator both got the same new message, the choice is ambiguous and freshness is not used
      writePi(commonHelp, piHeader(commonHelpId, cwd, now - 10_000) + piMessage('ch2', 'user', 'continue', now + 105), now + 130)
      agents.follow(commonKey, now + 40, [0])
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(common.sessionId).toBe(bId)
      expect(common.logs).toEqual([])
      // once only the coordinator's new transcript has the new message, it is followed
      utimesSync(commonHelp, new Date(now + 20), new Date(now + 20))
      writePi(commonHelp, piHeader(commonHelpId, cwd, now - 10_000) + piMessage('ch3', 'user', 'unposted helper prompt', now - 9_000), now + 20)
      agents.follow(commonKey, now + 40, [0])
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(common.sessionId).toBe(commonId)
      expect(common.logs).toEqual([commonFile])
    } finally {
      agents.stop()
    }
  })

  test('an older record without an ownership ledger keeps its linked Pi logs instead of guessing by path or time', async () => {
    const key = 'p:test:legacy'
    const cwd = join(piRoot, 'legacy')
    const dir = piSessionDir(cwd)
    const now = Date.now()
    const oldId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const curId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const old = piFile(dir, now - 30_000, oldId)
    const cur = piFile(dir, now - 10_000, curId)
    writePi(old, piHeader(oldId, cwd, now - 30_000) + piMessage('o1', 'user', 'Legacy earlier history', now - 29_000), now - 29_000)
    writePi(cur, piHeader(curId, cwd, now - 10_000) + piMessage('c1', 'user', 'Legacy current', now - 9_000), now - 9_000)
    // no ownedSessions: older records kept no ownership history, so neither transcript is pruned
    const record = { key, name: 'coordinator', kind: 'pi', cwd, workspace: 'overherdr', logs: [old, cur], sessionId: curId, started: now - 30_000 }
    const chats = chatsFor({ [key]: record })
    const chat = await settledHistory(chats, key)
    expect(textsOf(chat.messages)).toEqual(['Legacy earlier history', 'Legacy current'])
    expect(record.logs).toEqual([old, cur])
  })

  test('a legacy earlier transcript that was unreadable when ownership was first kept is not dropped when it arrives later', async () => {
    const key = 'p:test:late'
    const cwd = join(piRoot, 'late')
    const dir = piSessionDir(cwd)
    const now = Date.now()
    const oldId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const curId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const old = piFile(dir, now - 30_000, oldId)
    const cur = piFile(dir, now - 10_000, curId)
    // the older transcript is temporarily unavailable when the record first gains an ownership ledger
    writePi(cur, piHeader(curId, cwd, now - 10_000) + piMessage('c1', 'user', 'Current coordinator message', now - 9_000), now - 9_000)
    const record: AgentRecord = { key, name: 'coordinator', kind: 'pi', cwd, workspace: 'overherdr', logs: [old, cur], sessionId: curId, started: now - 30_000 }
    const agents = new Agents()
    try {
      agents.records[key] = record
      const learn = (value: string) => (agents as unknown as { learnSession: (k: string, a: object) => void }).learnSession(key, { agent_session: { kind: 'path', value } })
      learn(cur)
      expect(record.ownedSessions).toEqual([curId])
      writePi(old, piHeader(oldId, cwd, now - 30_000) + piMessage('o1', 'user', 'Earlier history arrives late', now - 29_000), now - 29_000)
      const chats = chatsFor({ [key]: record })
      const chat = await settledHistory(chats, key)
      expect(textsOf(chat.messages)).toEqual(['Earlier history arrives late', 'Current coordinator message'])
    } finally {
      agents.stop()
    }
  })

  test('a legacy linked helper transcript does not block that helper\'s own chat from attaching its active session', async () => {
    const coordKey = 'p:test:legacy-coord'
    const helperKey = 'p:test:legacy-helper'
    const cwd = join(piRoot, 'legacy-helper')
    const dir = piSessionDir(cwd)
    const now = Date.now()
    const coordId = '21212121-2121-4212-8212-212121212121'
    const helperId = '23232323-2323-4323-8323-232323232323'
    const coord = piFile(dir, now - 20_000, coordId)
    const helper = piFile(dir, now - 10_000, helperId)
    writePi(coord, piHeader(coordId, cwd, now - 20_000) + piMessage('c1', 'user', 'Coordinator prompt', now - 19_000), now - 5_000)
    writePi(helper, piHeader(helperId, cwd, now - 10_000) + piMessage('h1', 'user', 'Helper own prompt', now - 9_000), now - 1_000)
    const coordRecord: AgentRecord = { key: coordKey, name: 'coordinator', kind: 'pi', cwd, workspace: 'overherdr', logs: [coord, helper], sessionId: coordId, started: now - 20_000 }
    const helperRecord: AgentRecord = { key: helperKey, name: 'helper', kind: 'pi', cwd, workspace: 'overherdr', logs: [], started: now - 10_000 }
    const agents = new Agents()
    try {
      agents.records[coordKey] = coordRecord
      agents.records[helperKey] = helperRecord
      const learn = (key: string, value: string) => (agents as unknown as { learnSession: (k: string, a: object) => void }).learnSession(key, { agent_session: { kind: 'path', value } })
      learn(coordKey, coord)
      expect(coordRecord.ownedSessions).toEqual([coordId])
      learn(helperKey, helper)
      expect(helperRecord.sessionId).toBe(helperId)
      expect(helperRecord.logs).toEqual([helper])
      expect(helperRecord.ownedSessions).toEqual([helperId])
      const chats = chatsFor({ [coordKey]: coordRecord, [helperKey]: helperRecord })
      const helperChat = await settledHistory(chats, helperKey)
      expect(textsOf(helperChat.messages)).toEqual(['Helper own prompt'])
      const coordChat = await settledHistory(chats, coordKey)
      expect(textsOf(coordChat.messages)).toEqual(['Coordinator prompt'])
      expect(coordRecord.logs).toEqual([coord, helper])
      expect(readFileSync(helper, 'utf8')).toContain('Helper own prompt')
    } finally {
      agents.stop()
    }
  })

  test('an isolated Pi session transition attaches, updates ownership and keeps both sessions visible', async () => {
    const key = 'p:test:isolated'
    const cwd = join(piRoot, 'isolated')
    const now = Date.now()
    const aId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const bId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const run = join(piRoot, 'autopilot-runtime', 'run-1', 'worker')
    const captures = join(run, 'captures')
    const original = (id: string) => join(piRoot, 'sandbox-home', '.pi', 'agent', 'sessions', '--cwd--', `${new Date(now).toISOString().replace(/[:.]/g, '-')}_${id}.jsonl`)
    const captured = (file: string) => capturedTranscript(captures, 'pi', relative(homedir(), file))
    const aFile = captured(original(aId))
    const bFile = captured(original(bId))
    writePi(aFile, piHeader(aId, cwd, now - 30_000) + piMessage('a1', 'user', 'Isolated history A', now - 29_000), now - 29_000)
    writePi(bFile, piHeader(bId, cwd, now - 10_000) + piMessage('b1', 'user', 'Isolated history B', now - 9_000), now - 9_000)
    const record = { key, name: 'coordinator', kind: 'pi', cwd, workspace: 'overherdr', logs: [aFile], sessionId: aId, ownedSessions: [aId], started: now - 30_000, isolation: { run: 'run-1', home: join(run, 'home'), captures, control: join(run, 'control'), path: join(run, 'launcher') } }
    const agents = new Agents()
    try {
      agents.records[key] = record
      const learn = (value: string) => (agents as unknown as { learnSession: (k: string, a: object) => void }).learnSession(key, { agent_session: { kind: 'path', value } })
      learn(original(bId))
      expect(record.sessionId).toBe(bId)
      expect(record.logs).toEqual([aFile, bFile])
      expect(record.ownedSessions).toEqual([aId, bId])
      const chats = chatsFor({ [key]: record })
      const chat = await settledHistory(chats, key)
      expect(textsOf(chat.messages)).toEqual(['Isolated history A', 'Isolated history B'])
    } finally {
      agents.stop()
    }
  })
})
