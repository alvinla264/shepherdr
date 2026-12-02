// A regular space's coordinator switched to another CLI (the restart sheet, shepherdr restart): its last note is asked
// for once while its pane still holds it, and the coordinator that takes over starts in the same space and folder with
// it and the chat so far; chat alone when it is gone, answers nothing in time, writes something that isn't its note, or
// when the ask could only be queued. Its own CLI resumes without being asked. No herdr and no CLI runs here: what
// Agents would start is stubbed, and the pane protections it keeps for a restart (#31) are its own, tested in
// restart-lifecycle.test.ts.
import { afterAll, describe, expect, test } from 'bun:test'
import { execSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.SHEPHERDR_HOME = mkdtempSync(join(tmpdir(), 'shep-switch-'))
process.env.HERDR_SOCKET_PATH = join(process.env.SHEPHERDR_HOME, 'no-herdr.sock')
delete process.env.SHEPHERDR_MAIN
const { LiveSource } = await import('../server/live/source.ts')
const { placeId } = await import('../server/live/places.ts')

const src = new LiveSource()
afterAll(() => src.stop())

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'shep-switch-repo-'))
  execSync('git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
  return dir
}

/** what Agents and the engine really are, put back after each test: none of these tests starts a CLI or touches herdr */
const real = {
  record: src.agents.record,
  restart: src.agents.restart,
  ensure: src.agents.ensure,
  finish: src.agents.finish,
  info: src.agents.info,
  paneOf: src.agents.paneOf,
  status: src.agents.status,
  send: src.agents.send,
  drop: src.agents.drop,
  stopTurn: src.agents.stopTurn,
  installed: src.engine.installed,
  lastReply: src.chats.lastReply,
  chat: src.chats.chat,
}

/** the launch a restart asks Agents to make, as far as a test reads it */
interface Launch {
  key: string
  kind?: string
  model?: string
  effort?: string
  cwd?: string
  workspace?: string
  system?: string
  first?: string
}

/**
 * The world a restart sees: the outgoing coordinator's record and pane, what its chat says, and what a send or a start
 * answers. `gone`: its pane no longer holds it. `queued`: herdr only queues the words (a menu is open, or it is still
 * starting). `note`: what it answers the ask with, `CODE` in it replaced by the code the ask asked for, `late`
 * milliseconds from now. `earlier`: what its chat already said. `messages`: what the chat holds, read once the ask went
 * in, so a reply can carry that same code.
 */
function world(
  o: {
    kind?: string
    gone?: boolean
    working?: boolean
    stubborn?: boolean
    queued?: boolean
    note?: string
    late?: number
    earlier?: string
    messages?: unknown[] | ((code: string) => unknown[])
  } = {},
) {
  const kind = o.kind ?? 'pi'
  const asked: string[] = []
  const dropped: string[] = []
  const starts: Launch[] = []
  const ensured: string[] = []
  const finished: string[] = []
  const reply: Record<string, string | undefined> = {}
  // the code this request asked its note to start with: a reply only answers it with that one
  let code = ''
  src.engine.installed = () => true
  src.agents.record = ((key: string) => ({ key, name: 'shep-switch', kind, model: '', effort: '', cwd: '/tmp', workspace: 'switch', logs: [], started: 0 })) as never
  src.agents.paneOf = (async () => (o.gone ? undefined : { pane_id: 'p1', state: 'agent' })) as never
  src.agents.status = (() => (o.working ? 'working' : 'idle')) as never
  src.agents.stopTurn = (async () => {
    if (o.stubborn) throw new Error('its turn will not stop')
  }) as never
  src.agents.finish = (async (key: string) => {
    finished.push(key)
  }) as never
  src.agents.info = (() => undefined) as never
  src.agents.ensure = (async (spec: Launch) => {
    ensured.push(spec.key)
    return null
  }) as never
  src.agents.drop = ((_key: string, id: string) => {
    dropped.push(id)
    return true
  }) as never
  src.agents.send = (async (key: string, text: string) => {
    asked.push(text)
    code = /HANDOFF-([A-Z0-9]{4})/.exec(text)?.[1] ?? ''
    if (o.queued) return { waiting: true, item: { id: 'queued' } }
    if (o.note !== undefined) {
      const answer = o.note.replaceAll('CODE', code)
      if (o.late) setTimeout(() => { reply[key] = answer }, o.late)
      else reply[key] = answer
    }
    return { waiting: false, item: { id: 'sent' } }
  }) as never
  src.agents.restart = (async (spec: Launch, before?: () => Promise<string | undefined>) => {
    starts.push({
      key: spec.key,
      kind: spec.kind,
      model: spec.model,
      effort: spec.effort,
      cwd: spec.cwd,
      workspace: spec.workspace,
      system: spec.system,
      first: await before?.(),
    })
    return null
  }) as never
  src.chats.lastReply = ((key: string) => (key in reply ? reply[key] : o.earlier)) as never
  src.chats.chat = (() => ({ messages: typeof o.messages === 'function' ? o.messages(code) : (o.messages ?? []) })) as never
  return { asked, dropped, starts, ensured, finished, reply }
}

const restore = () => {
  Object.assign(src.agents, {
    record: real.record,
    restart: real.restart,
    ensure: real.ensure,
    finish: real.finish,
    info: real.info,
    paneOf: real.paneOf,
    status: real.status,
    send: real.send,
    drop: real.drop,
    stopTurn: real.stopTurn,
  })
  src.engine.installed = real.installed
  src.chats.lastReply = real.lastReply
  src.chats.chat = real.chat
}

/** a space with a regular coordinator, and the key its chat goes by */
async function space(name: string) {
  const dir = repo()
  const p = await src.places.add(dir, name)
  return { p, dir, key: placeId.space(p.name) }
}

const said = (text: string, who: 'you' | 'agent' = 'you', at = 1) => ({ id: `m${at}`, who, text, at })

describe('a coordinator switched to another CLI', () => {
  test('takes over in the same space and folder with the note it wrote, once and without a credential, and the chat so far', async () => {
    const { p, dir, key } = await space('switchone')
    const raw = 'HANDOFF-CODE: Rate limiting is done. MOV-2 is in flight; next the retry test.\nToken ghp_abcdefghijklmnopqrstuvwxyz0123456789'
    const w = world({ note: raw, earlier: 'Earlier words in the chat', messages: (code) => [said('Switch this one to Codex', 'you', 1), said(raw.replaceAll('CODE', code), 'agent', 2)] })
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(r).toMatchObject({ ok: true, on: 'Codex' })
      // asked once, while its pane still held it, with a code of this request's own
      expect(w.asked).toHaveLength(1)
      expect(w.asked[0]).toContain('so this coordinator is about to be replaced')
      expect(w.asked[0]).toMatch(/starting with HANDOFF-[A-Z0-9]{4}:/)
      expect(w.starts).toHaveLength(1)
      const start = w.starts[0]
      // the same space and folder, on the CLI it was switched to, with its role's own prompt
      expect(start.key).toBe(key)
      expect(start.kind).toBe('codex')
      expect(start.cwd).toBe(dir)
      expect(start.workspace).toBe(p.name)
      expect(start.system).toContain('the coordinator of the space')
      expect(w.ensured).toEqual([])
      const first = start.first!
      expect(first.startsWith('<shepherdr><restart>')).toBe(true)
      expect(first).toContain('Restarted: the human restarted this chat on Codex')
      expect(first).toContain('The coordinator that ran it before you wrote:')
      // its words once, without the mark it wrote them after, and never the credential it wrote them with
      expect(first.split('Rate limiting is done.')).toHaveLength(2)
      expect(first).not.toContain('HANDOFF-')
      expect(first).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789')
      expect(first).toContain('[redacted]')
      // the chat so far, in the same space; the ask itself is never handed on
      expect(first).toContain('The chat so far, latest last:')
      expect(first).toContain('Human: Switch this one to Codex')
      expect(first).not.toContain('about to be replaced')
      // one card in the same chat, and the space where it was
      expect(src.chats.log(key).posted.find((m) => m.card?.restart)?.card?.text).toBe('Restarted on Codex')
      expect(src.places.byName(p.name)?.path).toBe(p.path)
    } finally {
      restore()
    }
  })

  test('starts with the chat alone when no note arrives in time', async () => {
    const { key } = await space('switchlate')
    const w = world({ earlier: 'Earlier words in the chat', messages: [said('Switch it to Codex')] })
    const wait = src.switchWait
    // a note that never comes: the bound is a few milliseconds here, not 30 seconds
    src.switchWait = 120
    const t0 = Date.now()
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      const took = Date.now() - t0
      expect(r).toMatchObject({ ok: true, on: 'Codex' })
      expect(w.asked).toHaveLength(1)
      // it waited the bound out rather than starting at once
      expect(took).toBeGreaterThanOrEqual(100)
      expect(w.starts).toHaveLength(1)
      const first = w.starts[0].first!
      expect(first).not.toContain('The coordinator that ran it before you wrote:')
      expect(first).toContain('The chat so far, latest last:')
      expect(first).toContain('Human: Switch it to Codex')
      expect(src.chats.log(key).posted.find((m) => m.card?.restart)).toBeDefined()
    } finally {
      src.switchWait = wait
      restore()
    }
  })

  test('is not asked at all when its pane no longer holds it', async () => {
    const { key } = await space('switchgone')
    const w = world({ gone: true, earlier: 'Earlier words in the chat', messages: [said('Switch it to Codex')] })
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(r).toMatchObject({ ok: true, on: 'Codex' })
      expect(w.asked).toHaveLength(0)
      expect(w.starts).toHaveLength(1)
      const first = w.starts[0].first!
      expect(first).not.toContain('The coordinator that ran it before you wrote:')
      expect(first).toContain('Human: Switch it to Codex')
    } finally {
      restore()
    }
  })

  test('never leaves a note request that could only be queued for the replacement', async () => {
    const { key } = await space('switchqueued')
    const w = world({ queued: true, note: 'HANDOFF-CODE: A note nobody asked to keep', messages: [said('Switch it to Codex')] })
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(r).toMatchObject({ ok: true, on: 'Codex' })
      expect(w.asked).toHaveLength(1)
      // the queued words are taken back out of herdr's outbox: they can never go in to the agent that takes over
      expect(w.dropped).toEqual(['queued'])
      expect(w.starts).toHaveLength(1)
      const first = w.starts[0].first!
      expect(first).not.toContain('A note nobody asked to keep')
      expect(first).not.toContain('about to be replaced')
      expect(first).toContain('Human: Switch it to Codex')
    } finally {
      restore()
    }
  })

  test('takes a fresh reply that is not this request’s note as no note at all', async () => {
    const { key } = await space('switchother')
    // its turn was on something else when the ask went in: those words are no note for the one that takes over
    const w = world({
      note: 'I finished the queue task; the retry test is next.',
      earlier: 'Earlier words in the chat',
      messages: [said('Switch it to Codex'), said('I finished the queue task; the retry test is next.', 'agent', 2)],
    })
    const wait = src.switchWait
    // long enough to read the reply once (a second in), then the bound ends it
    src.switchWait = 1500
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(r).toMatchObject({ ok: true, on: 'Codex' })
      expect(w.asked).toHaveLength(1)
      const first = w.starts[0].first!
      expect(first).not.toContain('The coordinator that ran it before you wrote:')
      // it is the chat's own words, left where they were
      expect(first).toContain('pi: I finished the queue task; the retry test is next.')
      expect(first).toContain('Human: Switch it to Codex')
    } finally {
      src.switchWait = wait
      restore()
    }
  })

  test('hands on nothing of a note whose turn is still running at the bound, and no credential from its chat', async () => {
    const { key } = await space('switchmidturn')
    // it is read in while it is still writing and stays at work to the bound: no note, and the chat that does go carries
    // no credential — a JWT straddling the 400-character cut needs redaction before the cut
    const late = `HANDOFF-CODE: half a note, still writing\n${'x'.repeat(340)} eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.c2lnbmF0dXJl and more`
    const w = world({ working: true, note: late, earlier: 'Earlier words in the chat', messages: (code) => [said('Switch it to Codex'), said(late.replaceAll('CODE', code), 'agent', 2)] })
    const wait = src.switchWait
    // it is read in at a second, and its turn is still running at the bound
    src.switchWait = 1500
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(r).toMatchObject({ ok: true, on: 'Codex' })
      expect(w.starts).toHaveLength(1)
      const first = w.starts[0].first!
      // no note section: its turn never ended
      expect(first).not.toContain('The coordinator that ran it before you wrote:')
      expect(first).not.toContain('eyJ')
      expect(first).toContain('[redacted]')
      expect(first).toContain('Human: Switch it to Codex')
    } finally {
      src.switchWait = wait
      restore()
    }
  })

  test('starts one coordinator when the restart is retried while the note is asked for, and leaves tasks and worktrees alone', async () => {
    const { p, dir, key } = await space('switchtwice')
    // a task of the space with a real worktree and branch, mid-work
    const wt = join(mkdtempSync(join(tmpdir(), 'shep-switch-wt-')), 'task')
    execSync(`git worktree add -q -b work/MOV-1 ${wt}`, { cwd: dir })
    writeFileSync(join(wt, 'work.txt'), 'task work\n')
    execSync('git add -A && git commit -qm work', { cwd: wt, shell: '/bin/sh' })
    src.engine.tasks.push({ id: 'MOV-1', project: key, title: 'Open', desc: 'Open', branch: 'work/MOV-1', base: 'main', worktree: wt, added: 1 } as never)
    const w = world({ note: 'HANDOFF-CODE: One coordinator only. Next: the retry test.', late: 200, messages: [] })
    try {
      const once = src.act({ type: 'restart', chat: key, kind: 'codex' })
      await Bun.sleep(50)
      // the sheet's button pressed again while the note is still being written
      const again = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(again).toMatchObject({ ok: false, error: expect.stringContaining('is starting again already') })
      expect(await once).toMatchObject({ ok: true, on: 'Codex' })
      // one ask, one launch, no other way of starting it, and no pane closed by this side
      expect(w.asked).toHaveLength(1)
      expect(w.starts).toHaveLength(1)
      expect(w.ensured).toEqual([])
      expect(w.finished).toEqual([])
      expect(w.starts[0].first).toContain('One coordinator only.')
      // the running task's branch, worktree and work are still there
      const kept = src.engine.tasks.find((x) => x.id === 'MOV-1')!
      expect(kept.worktree).toBe(wt)
      expect(execSync('git branch --list', { cwd: dir, encoding: 'utf8' })).toContain('work/MOV-1')
      expect(execSync('git worktree list', { cwd: dir, encoding: 'utf8' }).trim().split('\n')).toHaveLength(2)
      expect(execSync('git status --porcelain', { cwd: wt, encoding: 'utf8' }).trim()).toBe('')
      expect(readFileSync(join(wt, 'work.txt'), 'utf8').trim()).toBe('task work')
      // the space on disk still points at its folder
      const saved = (JSON.parse(readFileSync(join(process.env.SHEPHERDR_HOME!, 'spaces.json'), 'utf8')) as { name: string; path: string }[]).find((x) => x.name === p.name)
      expect(saved?.path).toBe(dir)
    } finally {
      const i = src.engine.tasks.findIndex((x) => x.id === 'MOV-1')
      if (i >= 0) src.engine.tasks.splice(i, 1)
      restore()
    }
  })

  test('takes a note that arrives in the last moment of the wait', async () => {
    const { key } = await space('switchlast')
    const w = world({ note: 'HANDOFF-CODE: late, but in time.', late: 1400, earlier: 'Earlier words in the chat', messages: [said('Switch it to Codex')] })
    const wait = src.switchWait
    src.switchWait = 1600
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(r).toMatchObject({ ok: true, on: 'Codex' })
      expect(w.starts).toHaveLength(1)
      expect(w.starts[0].first).toContain('The coordinator that ran it before you wrote:')
      expect(w.starts[0].first).toContain('late, but in time.')
    } finally {
      src.switchWait = wait
      restore()
    }
  })

  test('starts the replacement even when the outgoing turn will not stop', async () => {
    const { key } = await space('switchstuck')
    const w = world({ note: 'HANDOFF-CODE: done: one. Next: two.', stubborn: true, earlier: 'Earlier words in the chat', messages: [said('Switch it to Codex')] })
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(r).toMatchObject({ ok: true, on: 'Codex' })
      expect(w.starts).toHaveLength(1)
      const first = w.starts[0].first!
      expect(first).toContain('The coordinator that ran it before you wrote:')
      expect(first).toContain('done: one. Next: two.')
    } finally {
      restore()
    }
  })

  test('replaces nothing when the space was turned on Autopilot while its note was asked for', async () => {
    const { key } = await space('switchpilot')
    const w = world({ note: 'HANDOFF-CODE: done: one.', messages: [said('Switch it to Codex')] })
    const send = src.agents.send
    // the human turns Autopilot on from another device while the note is being written
    src.agents.send = (async (chat: string, text: string) => {
      src.places.setMode(key, 'autopilot')
      return send(chat, text)
    }) as never
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining('while its note was asked for') })
      // the pilot's coordinator is left alone: nothing of this regular switch started
      expect(w.starts).toHaveLength(0)
      expect(w.ensured).toEqual([])
      expect(w.finished).toEqual([])
    } finally {
      src.places.setMode(key, 'regular')
      restore()
    }
  })

  test('restarts nothing while an Autopilot transition holds its coordinator', async () => {
    const { key } = await space('switchtransition')
    const w = world({ note: 'HANDOFF-CODE: done: one.', messages: [said('Switch it to Codex')] })
    let release = () => {}
    const held = new Promise<void>((done) => (release = done))
    const busy = src.pilots.transition(key, () => held)
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining('changing to or from Autopilot') })
      expect(w.asked).toHaveLength(0)
      expect(w.starts).toHaveLength(0)
    } finally {
      release()
      await busy
      restore()
    }
  })

  test('its own CLI, with another model and effort, resumes without being asked for a note', async () => {
    const { key } = await space('switchsame')
    const w = world({ earlier: 'Earlier words in the chat', messages: [said('Use the other model')] })
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'pi', model: 'openai/gpt-6.1-terra', effort: 'high' })
      expect(r).toMatchObject({ ok: true })
      expect(w.asked).toHaveLength(0)
      expect(w.dropped).toEqual([])
      expect(w.starts).toHaveLength(1)
      // the model and effort it was restarted on are the ones passed, not the CLI's own
      expect(w.starts[0].model).toBe('openai/gpt-6.1-terra')
      expect(w.starts[0].effort).toBe('high')
      const first = w.starts[0].first!
      expect(first).toContain('with your session as it was')
      expect(first).toContain('<no-reply>restarted</no-reply>')
      expect(first).not.toContain('The chat so far')
      expect(first).not.toContain('The coordinator that ran it before you wrote:')
    } finally {
      restore()
    }
  })
})
