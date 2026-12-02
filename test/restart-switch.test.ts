// A regular space's coordinator switched to another CLI (the restart sheet, shepherdr restart): its last note is asked
// for once while its pane still holds it, and the coordinator that takes over starts in the same space and folder with
// it and the chat so far; chat alone when it is gone, when it answers nothing in time, or when the ask could only be
// queued. Its own CLI resumes without being asked. No herdr and no CLI runs here: what Agents would start is stubbed.
import { afterAll, describe, expect, test } from 'bun:test'
import { execSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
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

/**
 * The world a restart sees: the outgoing coordinator's record and pane, what its chat says, and what a send or a start
 * answers. `gone`: its pane no longer holds it. `queued`: herdr only queues the words (a menu is open, or it is still
 * starting). `note`: what it answers the ask with, `late` milliseconds from now. `earlier`: what its chat already said.
 */
function world(o: { kind?: string; gone?: boolean; working?: boolean; queued?: boolean; note?: string; late?: number; earlier?: string; messages?: unknown[] } = {}) {
  const kind = o.kind ?? 'pi'
  const asked: string[] = []
  const dropped: string[] = []
  const starts: { key: string; first?: string }[] = []
  const ensured: string[] = []
  const reply: Record<string, string | undefined> = {}
  src.engine.installed = () => true
  src.agents.record = ((key: string) => ({ key, name: 'shep-switch', kind, model: '', effort: '', cwd: '/tmp', workspace: 'switch', logs: [], started: 0 })) as never
  src.agents.paneOf = (async () => (o.gone ? undefined : { pane_id: 'p1', state: 'agent' })) as never
  src.agents.status = (() => (o.working ? 'working' : 'idle')) as never
  src.agents.stopTurn = (async () => undefined) as never
  src.agents.finish = (async () => undefined) as never
  src.agents.info = (() => undefined) as never
  src.agents.ensure = (async (spec: { key: string }) => {
    ensured.push(spec.key)
    return null
  }) as never
  src.agents.drop = ((_key: string, id: string) => {
    dropped.push(id)
    return true
  }) as never
  src.agents.send = (async (key: string, text: string) => {
    asked.push(text)
    if (o.queued) return { waiting: true, item: { id: 'queued' } }
    if (o.note !== undefined) {
      if (o.late) setTimeout(() => { reply[key] = o.note }, o.late)
      else reply[key] = o.note
    }
    return { waiting: false, item: { id: 'sent' } }
  }) as never
  src.agents.restart = (async (spec: { key: string }, before?: () => Promise<string | undefined>) => {
    starts.push({ key: spec.key, first: await before?.() })
    return null
  }) as never
  src.chats.lastReply = ((key: string) => (key in reply ? reply[key] : o.earlier)) as never
  src.chats.chat = (() => ({ messages: o.messages ?? [] })) as never
  return { asked, dropped, starts, ensured, reply }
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
  const p = await src.places.add(repo(), name)
  return { p, key: placeId.space(p.name) }
}

const said = (text: string, who: 'you' | 'agent' = 'you', at = 1) => ({ id: `m${at}`, who, text, at })

describe('a coordinator switched to another CLI', () => {
  test('takes over with the note it wrote, once and without a credential, and the chat so far', async () => {
    const { p, key } = await space('switchone')
    const note = 'Rate limiting is done. MOV-2 is in flight; next the retry test.'
    const raw = `${note}\nToken ghp_abcdefghijklmnopqrstuvwxyz0123456789`
    const w = world({ note: raw, earlier: 'Earlier words in the chat', messages: [said('Switch this one to Codex', 'you', 1), said(raw, 'agent', 2)] })
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(r).toMatchObject({ ok: true, on: 'Codex' })
      // asked once, while its pane still held it
      expect(w.asked).toHaveLength(1)
      expect(w.asked[0]).toContain('so this coordinator is about to be replaced')
      expect(w.starts).toHaveLength(1)
      expect(w.starts[0].key).toBe(key)
      const first = w.starts[0].first!
      expect(first.startsWith('<shepherdr><restart>')).toBe(true)
      expect(first).toContain('Restarted: the human restarted this chat on Codex')
      expect(first).toContain('The coordinator that ran it before you wrote:')
      // its words said once, and never the credential it wrote them with
      expect(first.split('Rate limiting is done.')).toHaveLength(2)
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

  test('is started with the chat alone when no note arrives in time', async () => {
    const { key } = await space('switchlate')
    const w = world({ earlier: 'Earlier words in the chat', messages: [said('Switch it to Codex')] })
    const wait = src.switchWait
    // a note that never comes: the bound is a few milliseconds here, not 30 seconds
    src.switchWait = 60
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(r).toMatchObject({ ok: true, on: 'Codex' })
      expect(w.asked).toHaveLength(1)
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
    const w = world({ queued: true, note: 'A note nobody asked to keep', messages: [said('Switch it to Codex')] })
    const wait = src.switchWait
    // nothing waited for: the request came back to Shepherdr at once
    src.switchWait = 5000
    try {
      const r = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(r).toMatchObject({ ok: true, on: 'Codex' })
      expect(w.asked).toHaveLength(1)
      expect(w.dropped).toEqual(['queued'])
      expect(w.starts).toHaveLength(1)
      const first = w.starts[0].first!
      expect(first).not.toContain('A note nobody asked to keep')
      expect(first).not.toContain('about to be replaced')
      expect(first).toContain('Human: Switch it to Codex')
    } finally {
      src.switchWait = wait
      restore()
    }
  })

  test('starts one coordinator when the restart is retried while the note is asked for, and touches no task', async () => {
    const { p, key } = await space('switchtwice')
    const t = { id: 'MOV-1', project: key, title: 'Open', desc: 'Open', branch: 'work/MOV-1', base: 'main', added: 1 }
    src.engine.tasks.push(t as never)
    const w = world({ note: 'One coordinator only. Next: the retry test.', late: 200, messages: [] })
    try {
      const once = src.act({ type: 'restart', chat: key, kind: 'codex' })
      await Bun.sleep(50)
      // the sheet's button pressed again while the note is still being written
      const again = await src.act({ type: 'restart', chat: key, kind: 'codex' })
      expect(again).toMatchObject({ ok: false, error: expect.stringContaining('is starting again already') })
      expect(await once).toMatchObject({ ok: true, on: 'Codex' })
      // one ask, one launch, and no second way of starting it
      expect(w.asked).toHaveLength(1)
      expect(w.starts).toHaveLength(1)
      expect(w.ensured).toEqual([])
      expect(w.starts[0].first).toContain('One coordinator only.')
      // its running task and branches are as they were
      const kept = src.engine.tasks.find((x) => x.id === 'MOV-1')!
      expect(kept.branch).toBe('work/MOV-1')
      expect(kept.desc).toBe('Open')
      expect(kept.worktree).toBeUndefined()
      expect(src.places.byName(p.name)?.path).toBe(p.path)
    } finally {
      const i = src.engine.tasks.findIndex((x) => x.id === 'MOV-1')
      if (i >= 0) src.engine.tasks.splice(i, 1)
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
