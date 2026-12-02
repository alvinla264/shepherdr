// A space's folder moves as a handoff, like a switch to another CLI: refused while a task is open (or an old worktree
// still holds work) and while the human keeps other tabs or panes in its herdr space, the leaving coordinator asked for
// a note, the new one started fresh in the new folder with it (never a second coordinator beside the old), and a card
// in the chat says "Moved to …". A start that fails leaves the space exactly where it was, with its old coordinator.
import { afterAll, describe, expect, test } from 'bun:test'
import { execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.SHEPHERDR_HOME = mkdtempSync(join(tmpdir(), 'shep-move-'))
process.env.HERDR_SOCKET_PATH = join(process.env.SHEPHERDR_HOME, 'no-herdr.sock')
delete process.env.SHEPHERDR_MAIN
const { LiveSource } = await import('../server/live/source.ts')
const { placeId } = await import('../server/live/places.ts')
const { herdr } = await import('../server/live/herdr.ts')
const { movedLine, moveNoteAsk } = await import('../server/live/prompts.ts')
const { redact } = await import('../server/live/handoff.ts')

const src = new LiveSource()
afterAll(() => src.stop())

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'shep-move-repo-'))
  execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
  return dir
}

/** what Shepherdr started, in place of herdr (no agent runs in a test), and whether the old one was closed first */
const started: { key: string; cwd: string; fresh?: boolean; first?: string }[] = []
const state = { closed: false, running: false }
const stubbed = () => {
  state.closed = false
  state.running = false
  src.agents.finish = (async () => {
    state.closed = true
    state.running = false
  }) as never
  // a live coordinator is one that started after the old one closed
  src.agents.info = (() => (state.running ? { pane_id: 'p1', agent: 'pi' } : undefined)) as never
  src.agents.ensure = (async (spec: never) => {
    if (!state.closed) throw new Error('started before the old coordinator closed')
    started.push(spec)
    state.running = true
    state.closed = false
    return { pane_id: 'p1', agent: 'pi' }
  }) as never
  src.agents.record = (() => undefined) as never
  src.agents.paneOf = (async () => undefined) as never
  src.agents.status = (() => 'gone') as never
  src.agents.drop = (() => false) as never
}
stubbed()

/** an open task of a space, as the engine keeps it: enough for the move's refusal (nothing runs here) */
const openTask = (id: string, project: string) => {
  src.engine.tasks.push({ id, project, title: 'Open', desc: 'Open', branch: `work/${id}`, base: 'main', added: Date.now() } as never)
}

const saved = (name: string) => (JSON.parse(readFileSync(join(process.env.SHEPHERDR_HOME!, 'spaces.json'), 'utf8')) as { name: string; path: string }[]).find((p) => p.name === name)?.path

describe('a space folder move', () => {
  test('is refused while a task of the space is open, and nothing changes', async () => {
    const from = repo()
    const to = repo()
    const p = await src.places.add(from, 'moveopen')
    openTask('MOV-1', placeId.space(p.name))
    const r = await src.cli(['space', 'move', 'moveopen', to], {})
    expect(r.code).toBe(1)
    expect(r.out).toContain('MOV-1 is still open')
    expect(src.places.byName('moveopen')?.path).toBe(from)
    expect(saved('moveopen')).toBe(from)
    expect(started).toHaveLength(0)
  })

  test('is refused while a finished task still keeps work in a worktree in the old folder', async () => {
    const from = repo()
    const to = repo()
    const p = await src.places.add(from, 'movekept')
    const kept = mkdtempSync(join(tmpdir(), 'shep-move-kept-'))
    mkdirSync(join(kept, 'src'), { recursive: true })
    src.engine.tasks.push({ id: 'MOV-2', project: placeId.space(p.name), title: 'Kept', desc: 'Kept', branch: 'work/MOV-2', base: 'main', added: Date.now(), merged: true, closed: false, worktree: kept } as never)
    const r = await src.cli(['space', 'move', 'movekept', to], {})
    expect(r.code).toBe(1)
    expect(r.out).toContain('MOV-2 still holds work in a worktree in the old folder')
    expect(src.places.byName('movekept')?.path).toBe(from)
  })

  test('refuses a folder that is not a repository, and another space’s folder', async () => {
    const from = repo()
    const other = repo()
    const p = await src.places.add(from, 'movetarget')
    await src.places.add(other, 'movetaken')
    const plain = mkdtempSync(join(tmpdir(), 'shep-move-plain-'))
    const no = await src.cli(['space', 'move', 'movetarget', plain], {})
    expect(no.code).toBe(1)
    expect(no.out).toContain('not a git repository')
    const taken = await src.cli(['space', 'move', 'movetarget', other], {})
    expect(taken.code).toBe(1)
    expect(taken.out).toContain('movetaken')
    expect(src.places.byName(p.name)?.path).toBe(from)
  })

  test('refuses while the human keeps another tab or a split pane there, so nothing of theirs goes with it', async () => {
    const from = repo()
    const to = repo()
    const p = await src.places.add(from, 'movetabs')
    const was = herdr.workspaces
    try {
      herdr.workspaces = (async () => [{ workspace_id: 'w1', label: p.name, tab_count: 2, pane_count: 2 }]) as never
      const r = await src.cli(['space', 'move', 'movetabs', to], {})
      expect(r.code).toBe(1)
      expect(r.out).toContain('another tab')
      expect(src.places.byName('movetabs')?.path).toBe(from)
      // one tab, split in two panes: the human's editor may be in the other pane
      herdr.workspaces = (async () => [{ workspace_id: 'w1', label: p.name, tab_count: 1, pane_count: 2 }]) as never
      const split = await src.cli(['space', 'move', 'movetabs', to], {})
      expect(split.code).toBe(1)
      expect(split.out).toContain('another pane')
      expect(src.places.byName('movetabs')?.path).toBe(from)
    } finally {
      herdr.workspaces = was
    }
  })

  test('refuses when a task starts while the coordinator writes its note, before anything moves', async () => {
    const from = repo()
    const to = repo()
    const p = await src.places.add(from, 'movelate')
    let reply: string | undefined = 'Earlier words'
    src.agents.paneOf = (async () => ({ pane_id: 'p1', state: 'agent' })) as never
    src.agents.status = (() => 'idle') as never
    src.agents.send = (async () => {
      reply = 'Moving along.'
      // a task of the space starts during the wait for the note
      openTask('MOV-3', placeId.space(p.name))
      return { waiting: false, item: { id: 'i1' } }
    }) as never
    const last = src.chats.lastReply
    src.chats.lastReply = () => reply
    try {
      const r = await src.cli(['space', 'move', 'movelate', to], {})
      expect(r.code).toBe(1)
      expect(r.out).toContain('MOV-3 is still open')
      expect(src.places.byName('movelate')?.path).toBe(from)
      expect(saved('movelate')).toBe(from)
      expect(started).toHaveLength(0)
    } finally {
      src.chats.lastReply = last
      src.agents.paneOf = (async () => undefined) as never
      src.agents.status = (() => 'gone') as never
      src.agents.send = (async () => ({ waiting: false, item: { id: 'i1' } })) as never
    }
  })

  test('refuses when the space’s own coordinator asks, which would wait on its own turn for the note', async () => {
    const from = repo()
    const to = repo()
    const p = await src.places.add(from, 'moveself')
    const r = await src.cli(['space', 'move', 'moveself', to], { chat: placeId.space(p.name) })
    expect(r.code).toBe(1)
    expect(r.out).toContain('has to write a handoff note')
    expect(src.places.byName('moveself')?.path).toBe(from)
    expect(started).toHaveLength(0)
  })

  test('asks the leaving coordinator for a note, closes it, starts the new one fresh with it, then says "Moved to" in chat', async () => {
    const from = repo()
    const to = repo()
    const p = await src.places.add(from, 'moveok')
    const key = placeId.space(p.name)
    // the coordinator still runs in the old folder and answers once, with a credential in its note
    let reply: string | undefined = 'Earlier words in the chat'
    src.agents.paneOf = (async () => ({ pane_id: 'p1', state: 'agent' })) as never
    src.agents.send = (async (_key: string, text: string) => {
      expect(text).toContain(moveNoteAsk('whatever').slice(0, 20))
      reply = 'Rate limiting is done. The retry test is still red.\nToken ghp_abcdefghijklmnopqrstuvwxyz0123456789'
      return { waiting: false, item: { id: 'i1' } }
    }) as never
    src.agents.status = (() => 'idle') as never
    const last = src.chats.lastReply
    src.chats.lastReply = () => reply
    try {
      const r = await src.cli(['space', 'move', 'moveok', to], {})
      expect(r.code).toBe(0)
      expect(r.out).toContain(`Moved moveok to ${to}`)
      expect(started).toHaveLength(1)
      expect(state.running).toBe(true)
      expect(started[0].cwd).toBe(to)
      expect(started[0].fresh).toBe(true)
      expect(started[0].first).toContain('Moved: the human moved this space')
      expect(started[0].first).toContain('Rate limiting is done.')
      // the note is said once, not twice through the chat it also appears in
      expect(started[0].first!.split('Rate limiting is done.').length).toBe(2)
      expect(started[0].first).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789')
      expect(started[0].first).toContain('[redacted]')
      expect(src.places.byName('moveok')?.path).toBe(to)
      expect(saved('moveok')).toBe(to)
      const card = src.chats.chat(key).messages.find((m) => m.card?.text === `Moved to ${to}`)
      expect(card?.card?.text).toBe(`Moved to ${to}`)
    } finally {
      src.chats.lastReply = last
      src.agents.paneOf = (async () => undefined) as never
      src.agents.status = (() => 'gone') as never
    }
  })

  test('waits for the outgoing coordinator’s turn to end before it takes its note', async () => {
    const from = repo()
    const to = repo()
    await src.places.add(from, 'movebusy')
    // it answers, then stays at work: the note is read, but the move never cuts its turn short to take it
    let reply: string | undefined = 'Earlier words in the chat'
    src.agents.paneOf = (async () => ({ pane_id: 'p1', state: 'agent' })) as never
    src.agents.status = (() => 'working') as never
    src.agents.send = (async () => {
      reply = 'Moving along.'
      return { waiting: false, item: { id: 'i1' } }
    }) as never
    const last = src.chats.lastReply
    src.chats.lastReply = () => reply
    const wait = src.moveWait
    src.moveWait = 1500
    const t0 = Date.now()
    try {
      const r = await src.cli(['space', 'move', 'movebusy', to], {})
      // the whole bound, not the first reply: about a second in, its turn was still running
      expect(Date.now() - t0).toBeGreaterThanOrEqual(1400)
      expect(r.code).toBe(0)
      expect(started.at(-1)!.first).toContain('Moving along.')
    } finally {
      src.moveWait = wait
      src.chats.lastReply = last
      src.agents.paneOf = (async () => undefined) as never
      src.agents.status = (() => 'gone') as never
    }
  })

  test('a coordinator that does not start leaves the space where it was, with its old session and coordinator', async () => {
    const from = repo()
    const to = repo()
    const p = await src.places.add(from, 'movefail')
    // the record the space had: a session id of its own
    const rec = { key: placeId.space(p.name), name: 'shep-movefail', kind: 'pi', cwd: from, model: '', effort: '', sessionId: 'old-session', logs: [] as string[], started: 1, workspace: p.name }
    src.agents.record = (() => rec) as never
    let attempts = 0
    src.agents.ensure = (async (spec: { cwd: string }) => {
      attempts++
      if (spec.cwd === to) {
        // a launch that got as far as taking over the record, then failed
        rec.sessionId = 'new-session'
        rec.cwd = to
        throw new Error('herdr is not here')
      }
      // the old coordinator, started again in the old folder, is live (info reads the same state)
      state.running = true
      return { pane_id: 'p2', agent: 'pi' }
    }) as never
    try {
      const r = await src.cli(['space', 'move', 'movefail', to], {})
      expect(r.code).toBe(1)
      expect(r.out).toContain('herdr is not here')
      expect(r.out).toContain(`It is still in ${from}`)
      expect(src.places.byName('movefail')?.path).toBe(from)
      expect(saved('movefail')).toBe(from)
      // the new one in the new folder failed, then the old coordinator was started again in the old folder
      expect(attempts).toBe(2)
      expect(rec.sessionId).toBe('old-session')
      expect(rec.cwd).toBe(from)
    } finally {
      stubbed()
    }
  })
})

describe('the move package', () => {
  test('says where it moved to, the note and the chat, and no credential', () => {
    const text = movedLine({ from: '~/dev/old', to: '~/dev/new', note: 'Done: one. Next: two.\nkey sk-abcdefghijklmnopqrstuvwxyz', chat: 'Human: move it\nCoordinator: on it' })
    expect(text).toContain('from ~/dev/old to ~/dev/new')
    expect(text).toContain('Done: one. Next: two.')
    expect(text).toContain('Human: move it')
    expect(text).not.toContain('sk-abcdefghijklmnopqrstuvwxyz')
  })
  test('leaves out the empty parts, and is capped', () => {
    expect(movedLine({ from: 'a', to: 'b' })).not.toContain('wrote:')
    expect(movedLine({ from: 'a', to: 'b', note: 'x'.repeat(5000) }).length).toBeLessThan(3000)
  })
  test('redact keeps prose about a token from being stripped', () => {
    expect(redact('Do not change token validation.').text).toBe('Do not change token validation.')
  })
})
