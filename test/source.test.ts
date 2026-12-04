// The shepherdr command: who may merge, choice cards, files, modes, adding projects.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.SHEPHERDR_HOME = mkdtempSync(join(tmpdir(), 'shep-source-'))
process.env.HERDR_SOCKET_PATH = join(process.env.SHEPHERDR_HOME, 'no-herdr.sock')
delete process.env.SHEPHERDR_MAIN
const { LiveSource } = await import('../server/live/source.ts')
const { Chats } = await import('../server/live/chats.ts')
const { HOME_KEY, HOST, NAME, placeId, Places } = await import('../server/live/places.ts')
const { herdr } = await import('../server/live/herdr.ts')
const { spaceSession } = await import('../server/live/browser.ts')
const { hidden, Agents } = await import('../server/live/agents.ts')
const { isAgentProcess } = await import('../server/live/agent-process.ts')
const { heartbeatFile } = await import('../server/live/heartbeat.ts')
const { carryOn } = await import('../server/live/retry.ts')
const { Worktrees } = await import('../server/live/engine/worktrees.ts')
const { fakeHerdr } = await import('./fake-herdr.ts')
const { setModels, TABLE } = await import('../server/live/models.ts')

const src = new LiveSource()
// herdr makes task worktrees: a stand-in on real git; no terminal opens for their agents (no herdr is there)
const fake = fakeHerdr()
fake.h.createTab = async () => {
  throw new Error('herdr is not here')
}
Object.assign(src.engine, { wt: new Worktrees(fake.h as never) })
afterAll(() => src.stop())

/** what a test waits for has come true, however slow the machine (a timer, another process) */
const until = async (f: () => boolean, ms = 8000) => {
  for (const t0 = Date.now(); !f(); await Bun.sleep(20)) if (Date.now() - t0 > ms) throw new Error('timed out')
}

/** a project with a task whose agent has committed work on its branch (herdr isn't there: its agent can't start) */
async function workedTask(name: string) {
  const dir = mkdtempSync(join(tmpdir(), 'shep-src-repo-'))
  execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
  const p = await src.places.add(dir, name)
  const t = src.engine.add({ project: p.name, title: 'Worked', by: 'test' })
  for (let i = 0; !t.worktree && i < 200; i++) await Bun.sleep(20)
  // never in the folder the tests run from
  if (!t.worktree) throw new Error(`${t.id} got no worktree: ${t.trouble}`)
  execSync('echo x > x.txt && git add -A && git commit -qm work', { cwd: t.worktree!, shell: '/bin/sh' })
  return { t, dir, place: placeId.space(p.name) }
}

describe('merging from the command', () => {
  test("a task's agent merges its own task, and only its own", async () => {
    const { t, dir } = await workedTask('own')
    const other = await workedTask('other')
    const no = await src.cli(['merge', other.t.id], { chat: `${t.id}/Agent` })
    expect(no.code).toBe(1)
    expect(no.out).toContain('only its own task')
    expect(other.t.merged).toBeFalsy()
    const r = await src.cli(['merge', t.id], { chat: `${t.id}/Agent` })
    expect(r.out).toContain(`Merged ${t.id} into main`)
    expect(r.out).toContain('do nothing more in them')
    expect(existsSync(join(dir, 'x.txt'))).toBe(true)
    expect(src.engine.statusOf(t)).toBe('done')
  })
  test("shepherdr pr and checks: a task's agent works on its own only, and a repo with no GitHub says so", async () => {
    const { t } = await workedTask('prs')
    const other = await workedTask('prs2')
    const no = await src.cli(['pr', other.t.id], { chat: `${t.id}/Agent` })
    expect(no.code).toBe(1)
    expect(no.out).toContain('its own task')
    const r = await src.cli(['pr', t.id], { chat: `${t.id}/Agent` })
    expect(r.code).toBe(0)
    expect(r.out).toContain('No pull request')
    expect((await src.cli(['checks', t.id], { chat: `${t.id}/Agent` })).out).toContain('No GitHub checks')
  })
  test("a Done card links the task's pull request", async () => {
    const { t, place } = await workedTask('prcard')
    const pr = { number: 7, url: 'https://github.com/acme/app/pull/7' }
    ;(src as unknown as { onCard(t: unknown, s: string, sub: string): void }).onCard({ ...t, pr, posted: 'done|x' }, 'done', 'x')
    expect(src.chats.chat(place).messages.find((m) => m.card?.status === 'done')?.card?.pr).toEqual(pr)
  })
  test("a merged task gets a Done card in its project's chat, which takes reactions like a message", async () => {
    const { t, place } = await workedTask('carded')
    await src.engine.done(t.id, 'Added x.txt.')
    expect((await src.cli(['merge', t.id], {})).out).toContain('Merged')
    // (herdr isn't here, so its start went wrong: that card comes first)
    const cards = () => src.chats.chat(place).messages.filter((m) => m.card?.status === 'done')
    // one line of a few words: its summary is in the task
    expect(cards().map((m) => [m.card!.status, m.card!.text, m.text])).toEqual([['done', 'is merged', `${t.id} is merged`]])
    // a tap on it sends the reaction as a chat line quoting the card
    const sent: string[] = []
    const send = src.agents.send
    src.agents.send = (async (_k: string, text: string) => (sent.push(text), { waiting: false })) as typeof send
    try {
      expect(await src.act({ type: 'react', chat: place, message: cards()[0].id, emoji: '🎉' })).toEqual({})
    } finally {
      src.agents.send = send
    }
    expect(sent).toEqual([`<reaction from="${src.user}" emoji="🎉" to="${t.id} is merged"/>`])
    // read back from the log, it lands on the card
    const ev = (src.chats as unknown as { events: Map<string, unknown[]> }).events
    ev.set(place, [...(ev.get(place) ?? []), { kind: 'user', id: 'r1', at: Date.now() + 10, text: sent[0] }])
    expect(cards()[0].reactions).toEqual([{ emoji: '🎉', by: 'me' }])
  })
  test("a coordinator's <no-reply> after the news shows nothing in the chat; its words do", async () => {
    const { t, place } = await workedTask('noted')
    expect((await src.cli(['merge', t.id], {})).out).toContain('Merged')
    const ev = (src.chats as unknown as { events: Map<string, unknown[]> }).events
    const at = Date.now() + 10
    ev.set(place, [
      ...(ev.get(place) ?? []),
      { kind: 'user', id: 'n1', at, text: hidden(`${t.id} was merged.`, 'news', { task: t.id, event: 'merged' }) },
      { kind: 'agent', id: 'a1', at: at + 1, text: '<no-reply>merged, nothing next</no-reply>' },
    ])
    const agentSaid = () => src.chats.chat(place).messages.filter((m) => m.who === 'agent' && !m.card)
    expect(agentSaid()).toEqual([])
    expect(src.chats.lastReply(place)).toBe('')
    ev.set(place, [...(ev.get(place) ?? []), { kind: 'agent', id: 'a2', at: at + 2, text: '<no-reply>merged</no-reply>\nNext: start SHE-9.' }])
    expect(agentSaid().map((m) => m.text)).toEqual(['<no-reply>merged</no-reply>\nNext: start SHE-9.'])
  })
  test('a coordinator merges when the human asks, and you from a terminal', async () => {
    const a = await workedTask('coord')
    expect((await src.cli(['task', 'merge', a.t.id], { chat: a.place })).out).toContain('Merged')
    const b = await workedTask('term')
    expect((await src.cli(['merge', b.t.id], {})).out).toContain('Merged')
    expect(existsSync(join(b.dir, 'x.txt'))).toBe(true)
  })
  test('task list shows Done tasks newest finished first, after the rest', async () => {
    const a = await workedTask('first')
    const b = await workedTask('second')
    const open = await workedTask('open')
    expect((await src.cli(['merge', a.t.id], {})).out).toContain('Merged')
    await Bun.sleep(5)
    expect((await src.cli(['merge', b.t.id], {})).out).toContain('Merged')
    const ids = [a.t.id, b.t.id, open.t.id]
    const listed = (JSON.parse((await src.cli(['task', 'list', '--json'], {})).out) as { id: string }[]).map((t) => t.id).filter((id) => ids.includes(id))
    expect(listed).toEqual([open.t.id, b.t.id, a.t.id])
    expect(src.engine.view(b.t).doneAt).toBe(b.t.doneAt!)
    expect(src.engine.view(open.t).doneAt).toBeUndefined()
  })
  test('the old task settings and their flags are gone', async () => {
    expect((await src.cli(['set', 'merge.by', 'by itself'], {})).code).toBe(1)
    expect((await src.cli(['review', 'X-1', '--verdict', 'pass'], {})).code).toBe(1)
    expect((await src.cli(['task', 'pick', 'X-1', 'A'], {})).code).toBe(1)
  })
})

describe('closing from the command', () => {
  /** a project with a task whose agent made no changes */
  async function emptyTask(name: string) {
    const dir = mkdtempSync(join(tmpdir(), 'shep-src-repo-'))
    execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
    const p = await src.places.add(dir, name)
    const t = src.engine.add({ project: p.name, title: 'Answer', by: 'test' })
    for (let i = 0; !t.worktree && i < 200; i++) await Bun.sleep(20)
    if (!t.worktree) throw new Error(`${t.id} got no worktree: ${t.trouble}`)
    return { t, dir, place: placeId.space(p.name) }
  }

  test('a coordinator closes a task with nothing to merge: Done, and its card says so', async () => {
    const { t, place } = await emptyTask('closed')
    const other = await emptyTask('notyours')
    const no = await src.cli(['task', 'close', t.id], { chat: `${other.t.id}/Agent` })
    expect(no.code).toBe(1)
    expect(no.out).toContain('Coordinators close tasks')
    const r = await src.cli(['task', 'close', t.id, '--summary', 'Answered in chat.'], { chat: place })
    expect(r.code).toBe(0)
    expect(r.out).toContain(`Closed ${t.id}: it is Done`)
    expect(r.out).toContain('its working folder and branch are gone')
    expect(src.engine.statusOf(t)).toBe('done')
    expect(src.engine.view(t).sub).toBe('Nothing to merge')
    const cards = src.chats.chat(place).messages.filter((m) => m.card?.status === 'done')
    expect(cards.map((m) => m.text)).toEqual([`${t.id} is done, nothing to merge`])
    expect((await src.cli(['task', 'close', t.id], { chat: place })).out).toContain('Done already (nothing to merge)')
    expect((await src.cli(['merge', t.id], { chat: place })).out).toContain('nothing to merge')
  })

  test("a task agent's ready on a branch with no changes is Done at once; done, its old name, still works", async () => {
    const { t, place } = await emptyTask('research')
    const r = await src.cli(['ready', t.id, '--summary', 'The answer is 42.'], { chat: `${t.id}/Agent` })
    expect(r.out).toContain('nothing to merge')
    expect(r.out).toContain('do nothing more in them')
    expect(src.engine.statusOf(t)).toBe('done')
    const cards = src.chats.chat(place).messages.filter((m) => m.card?.status === 'done')
    expect(cards.map((m) => m.card!.text)).toEqual(['is done, nothing to merge'])
    expect((await src.cli(['done', t.id], { chat: `${t.id}/Agent` })).out).toContain('Done already (nothing to merge)')
  })

  test('a summary past 160 characters is refused, for the agent to rewrite; the facts go apart, kept off the card', async () => {
    const { t, place } = await emptyTask('short')
    const long = await src.cli(['ready', t.id, '--summary', 'x'.repeat(161)], { chat: `${t.id}/Agent` })
    expect(long.code).toBe(1)
    expect(long.out).toContain('That summary is 161 characters: write a shorter one, 160 at most')
    expect(src.engine.statusOf(t)).not.toBe('done')
    // a facts line written at the summary's end comes apart, and doesn't count
    const r = await src.cli(['ready', t.id, '--summary', `Cards are short. Facts: branch work/1-x · ${'checks passed · '.repeat(12)}`], { chat: `${t.id}/Agent` })
    expect(r.code).toBe(0)
    expect(src.engine.view(t).said).toBe('Cards are short.')
    expect(src.engine.view(t).facts).toStartWith('branch work/1-x · checks passed')
    const card = src.chats.chat(place).messages.find((m) => m.card?.status === 'done')!.card!
    expect(JSON.stringify(card)).not.toContain('Cards are short')
    expect(JSON.stringify(card)).not.toContain('checks passed')
  })
})

describe('deleting a task from the command', () => {
  test("only a coordinator deletes; work main lacks is refused unless --force; then it is gone from every list", async () => {
    const { t, dir, place } = await workedTask('deleting')
    const key = `${t.id}/Agent`
    const no = await src.cli(['task', 'delete', t.id], { chat: key })
    expect(no.code).toBe(1)
    expect(no.out).toContain('only a coordinator')
    const held = await src.cli(['task', 'delete', t.id], { chat: place })
    expect(held.code).toBe(1)
    expect(held.out).toContain(`Not deleted: ${t.id} holds`)
    expect(held.out).toContain('--force')
    expect(src.engine.task(t.id)).toBe(t)
    // its chat had a log and a file
    src.chats.post(key, { id: 'x', text: 'A card' })
    const file = await src.upload(key, 'a.txt', new TextEncoder().encode('a'))
    const r = await src.cli(['task', 'delete', '--force', t.id], { chat: place })
    expect(r.out).toContain(`Deleted ${t.id}`)
    expect(src.engine.task(t.id)).toBeUndefined()
    expect(existsSync(t.worktree!)).toBe(false)
    expect(execSync('git branch --list "work/*"', { cwd: dir, encoding: 'utf8' }).trim()).toBe('')
    expect(existsSync(join(process.env.SHEPHERDR_HOME!, 'chatlog', `${key.replace('/', '_')}.json`))).toBe(false)
    expect(existsSync(file)).toBe(false)
    expect(src.agents.record(key)).toBeUndefined()
    expect((await src.cli(['task', 'list'], {})).out).not.toContain(t.id)
  })

  test('a merged task can be deleted; its commits stay on main', async () => {
    const { t, dir } = await workedTask('delmerged')
    expect((await src.cli(['merge', t.id], {})).out).toContain('Merged')
    const r = await src.cli(['task', 'delete', t.id], {})
    expect(r.out).toContain(`Its commits stay on main`)
    expect(src.engine.task(t.id)).toBeUndefined()
    expect(existsSync(join(dir, 'x.txt'))).toBe(true)
  })
})

describe('To do from the command', () => {
  test('task add starts its agent; shepherdr todo shows it as To do, and a message to its agent is the go', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shep-src-repo-'))
    execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
    const p = await src.places.add(dir, 'later')
    const place = placeId.space(p.name)
    // a title too long for one line on a phone is refused, and nothing is added
    const before = src.engine.tasks.length
    const long = await src.cli(['task', 'add', 'Reply to any message, plus what the best chats do', '--desc', 'x'], { chat: place })
    expect(long.code).toBe(1)
    expect(long.out).toContain('49 characters')
    expect(long.out).toContain('32 at most')
    expect(src.engine.tasks.length).toBe(before)
    expect((await src.cli(['automation', 'add', 'Nightly', '--task', 'x'.repeat(33), '--when', 'FREQ=DAILY'], { chat: place })).code).toBe(1)
    const add = await src.cli(['task', 'add', 'Noted', '--desc', 'For later.', '--later'], { chat: place })
    expect(add.out).toContain('Its agent (Claude Code) reads the brief now and waits for a go')
    const id = add.out.match(/([A-Z]+-\d+)/)![1]
    const other = await src.cli(['task', 'add', 'Next', '--desc', 'x'], { chat: place })
    expect(src.engine.task(add.out.match(/([A-Z]+-\d+)/)![1])!.desc).toStartWith("For later.\n\nDon't start yet: wait for a go.")
    // the old ways are gone
    expect((await src.cli(['task', 'start', id], { chat: place })).code).toBe(1)
    expect((await src.cli(['task', 'edit', id, '--desc', 'x'], { chat: place })).code).toBe(1)
    // herdr isn't here: its agents can't start. Let that settle before the tests after this one
    const t = src.engine.task(id)!
    const next = src.engine.task(other.out.match(/([A-Z]+-\d+)/)![1])!
    for (let i = 0; !(t.trouble && next.trouble) && i < 250; i++) await Bun.sleep(20)
    expect((await src.cli(['todo', id], { chat: `${next.id}/Agent` })).code).toBe(1)
    expect((await src.cli(['todo', id], { chat: `${id}/Agent` })).out).toContain('To do until it gets a go')
    expect(t.todo).toBe(true)
    // the go is a message to its agent: it waits for the agent, and the task is no longer To do
    await src.cli(['task', 'tell', id, 'Go.'], { chat: place })
    expect(src.agents.waiting(`${id}/Agent`).map((o) => o.text)).toEqual(['Go.'])
    expect(t.todo).toBeUndefined()
    src.agents.outbox = src.agents.outbox.filter((o) => o.key !== `${id}/Agent`)
  })
})

describe('Queued from the command', () => {
  test('task add --after queues it; task queue changes or clears it; what is not there, or a circle, is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shep-src-repo-'))
    execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
    const p = await src.places.add(dir, 'queue')
    const place = placeId.space(p.name)
    const idOf = (out: string) => out.match(/([A-Z]+-\d+)/)![1]
    const first = idOf((await src.cli(['task', 'add', 'First', '--desc', 'x'], { chat: place })).out)
    const add = await src.cli(['task', 'add', 'Then', '--desc', 'y', '--after', first], { chat: place })
    expect(add.out).toContain(`queued after ${first}`)
    const then = idOf(add.out)
    expect(src.engine.task(then)!.after).toEqual([first])
    expect((await src.cli(['task', 'add', 'Bad', '--desc', 'y', '--after', 'NOPE-1'], { chat: place })).out).toContain('No task NOPE-1')
    expect((await src.cli(['task', 'add', 'Bad', '--desc', 'y', '--after'], { chat: place })).out).toContain('--after needs the tasks')
    expect((await src.cli(['task', 'add', 'Bad', '--desc', 'y', '--after', 'vm-x:ELA-1'], { chat: place })).out).toContain('no machine called vm-x')
    const loop = await src.cli(['task', 'queue', first, '--after', then], { chat: place })
    expect(loop.code).toBe(1)
    expect(loop.out).toContain(`circle: ${first} → ${then} → ${first}`)
    expect((await src.cli(['task', 'queue', then], { chat: place })).code).toBe(1)
    expect((await src.cli(['task', 'queue', then, '--after', 'none'], { chat: place })).out).toContain('waits for nothing more')
    expect(src.engine.task(then)!.after).toBeUndefined()
    expect((await src.cli(['help'], {})).out).toContain('shepherdr task queue <id> --after')
    // another machine's task, as that machine last showed it: refused while it can't be reached
    const links = (src.peers as unknown as { links: Map<string, unknown> }).links
    const theirs = { id: 'ELA-3', name: 'Their API', status: 'work', place: 'p:vm-x:api', age: '1m', state: 'Working', on: 'Claude Code', created: '' }
    links.set('vm-x', { rec: { machine: 'vm-x', url: 'http://127.0.0.1:9', lastSeen: 0 }, reachable: false, snap: { places: [], tasks: [theirs] }, chats: new Map(), watching: { chats: [], term: null }, waiting: [] })
    expect((await src.cli(['task', 'add', 'Use it', '--desc', 'y', '--after', 'vm-x:ELA-3'], { chat: place })).out).toContain("can't reach vm-x")
    ;(links.get('vm-x') as { reachable: boolean }).reachable = true
    expect((await src.cli(['task', 'add', 'Use it', '--desc', 'y', '--after', 'vm-x:ELA-9'], { chat: place })).out).toContain('vm-x has no task ELA-9')
    const used = await src.cli(['task', 'add', 'Use it', '--desc', 'y', '--after', 'Vm-X:ela-3'], { chat: place })
    expect(used.out).toContain('queued after vm-x:ELA-3')
    const use = src.engine.task(idOf(used.out))!
    theirs.status = 'done'
    src.engine.recheck()
    expect(use.after).toBeUndefined()
    links.delete('vm-x')
    // herdr isn't here: its agents can't start. Let that settle before the tests after this one
    const ts = [first, then, use.id].map((id) => src.engine.task(id)!)
    for (let i = 0; !ts.every((t) => t.trouble) && i < 250; i++) await Bun.sleep(20)
    src.agents.outbox = src.agents.outbox.filter((o) => !ts.some((t) => o.key === `${t.id}/Agent`))
  })
})

describe("a task's CLI, model and effort", () => {
  test('task add takes --agent, --model and --effort for one task; what makes no sense is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shep-src-repo-'))
    execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
    const p = await src.places.add(dir, 'harness-source')
    const place = placeId.space(p.name)
    const before = src.engine.tasks.length
    for (const [args, says] of <[string[], string][]>[
      [['--agent', 'nope'], 'No CLI called nope'],
      [['--effort', 'extreme'], '--effort takes default, low, medium, high, xhigh, max on Claude Code'],
      [['--effort', 'ultra', '--model', 'sonnet'], '--effort takes default, low, medium, high, xhigh, max on Sonnet 5.5'],
      [['--model', 'opus 9'], '--model opus 9: Claude Code has no such model. It takes claude-fable-5-1, claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5, or default'],
      [['--model', 'opus;rm'], 'Write a model id'],
      [['--prio', 'high'], 'Task add takes no --prio'],
      [['--effort'], '--effort needs a value'],
      [['--agent', 'gemini', '--model', 'x'], 'gemini does not support Shepherdr chat: no chat log reader is available'],
    ]) {
      const r = await src.cli(['task', 'add', 'Odd', '--desc', 'x', ...args], { chat: place })
      expect(r.code).toBe(1)
      expect(r.out).toContain(says)
    }
    expect(src.engine.tasks.length).toBe(before)
    const r = await src.cli(['task', 'add', 'On Codex', '--desc', 'x', '--agent', 'codex', '--model', 'GPT-6-Sol', '--effort', 'Ultra'], { chat: place })
    expect(r.out).toContain('Its agent (Codex, gpt-6-sol, ultra effort) starts on the brief now')
    const t = src.engine.task(r.out.match(/([A-Z]+-\d+)/)![1])!
    expect(t.agent).toEqual({ kind: 'codex', model: 'gpt-6-sol', effort: 'ultra' })
    // default: the CLI's own, whatever Settings say
    src.settings.set('task.model', 'opus')
    const d = await src.cli(['task', 'add', 'Plain', '--desc', 'x', '--model', 'default'], { chat: place })
    expect(src.engine.task(d.out.match(/([A-Z]+-\d+)/)![1])!.agent).toEqual({ kind: 'claude', model: '', effort: undefined })
    src.settings.set('task.model', null)
    for (let i = 0; !t.trouble && i < 250; i++) await Bun.sleep(20)
  })
  test("its brief's Reviewer line names the reviewer: Settings', or task add's --reviewer flags for one task", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shep-src-repo-'))
    execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
    const place = placeId.space((await src.places.add(dir, 'reviewer-source')).name)
    for (const [args, says] of <[string[], string][]>[
      [['--reviewer', 'gemini'], '--reviewer gemini: Pick one of: Codex · Claude Code · pi.'],
      [['--reviewer-effort', 'extreme'], '--reviewer-effort takes default, low, medium, high, xhigh, max, ultra on Codex'],
      [['--reviewer-model', 'opus'], 'Codex has no such model'],
    ]) {
      const r = await src.cli(['task', 'add', 'Odd', '--desc', 'x', ...args], { chat: place })
      expect(r.code).toBe(1)
      expect(r.out).toContain(says)
    }
    const id = (out: string) => out.match(/([A-Z]+-\d+)/)![1]
    const plain = src.engine.task(id((await src.cli(['task', 'add', 'Plain review', '--desc', 'x'], { chat: place })).out))!
    expect(plain.reviewer).toEqual({ kind: 'codex', model: undefined, effort: undefined })
    expect(plain.desc).toContain('- Reviewer: a headless Codex or a Codex subagent (its default model and effort).\n')
    src.settings.set('reviewer.model', 'gpt-6-sol')
    const own = src.engine.task(id((await src.cli(['task', 'add', 'Claude review', '--desc', 'x', '--reviewer', 'claude', '--reviewer-effort', 'High'], { chat: place })).out))!
    // another CLI drops Settings' model, which names one of Codex's
    expect(own.reviewer).toEqual({ kind: 'claude', model: undefined, effort: 'high' })
    expect(own.desc).toContain('- Reviewer: a headless Claude Code or a Claude Code subagent (its default model, high effort). (set by coordinator for this task)')
    const codex = src.engine.task(id((await src.cli(['task', 'add', 'Codex review', '--desc', 'x', '--reviewer-effort', 'low'], { chat: place })).out))!
    expect(codex.desc).toContain('- Reviewer: a headless Codex or a Codex subagent (model gpt-6-sol, low effort). (set by coordinator for this task)')
    src.settings.set('reviewer.model', null)
  })
  test('task add --set changes a line of its Settings block for that task alone, marked as set by its coordinator', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shep-src-repo-'))
    execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
    const place = placeId.space((await src.places.add(dir, 'set-source')).name)
    const bad = await src.cli(['task', 'add', 'Odd', '--desc', 'x', '--set', 'merge=whenever'], { chat: place })
    expect(bad.code).toBe(1)
    expect(bad.out).toContain('--set merge: Pick one of')
    const id = (out: string) => out.match(/([A-Z]+-\d+)/)![1]
    const t = src.engine.task(id((await src.cli(['task', 'add', 'One round', '--desc', 'x', '--set', 'review.rounds=1', '--set', 'merge=after GitHub checks', '--set', 'reviewer=claude'], { chat: place })).out))!
    // shepherdr merge waits for GitHub's checks, as the brief says, whatever Settings say later
    expect(t.waitChecks).toBe(true)
    expect(t.reviewer?.kind).toBe('claude')
    expect(t.desc).toContain('- Review rounds: 1. One round, no review again. (set by coordinator for this task)')
    expect(t.desc).toContain("- Merge: after GitHub checks. Merge it yourself once it works and GitHub's checks pass (shepherdr checks " + t.id)
    expect(t.desc).toContain('- Reviewer: a headless Claude Code or a Claude Code subagent (its default model and effort). (set by coordinator for this task)')
    // the rest stays Settings', unmarked
    expect(t.desc).toContain('- Must fix: major. Findings are tagged critical/major/minor/trivial; fix critical and major.\n')
  })
  test('shepherdr models lists what each CLI and model take', async () => {
    const out = (await src.cli(['models'], {})).out
    expect(out).toContain('Claude Code (--agent claude), effort levels low, medium, high, xhigh, max:\n  claude-fable-5-1')
    expect(out).toContain('claude-haiku-5-5             Haiku 5.5: low, medium, high, xhigh, max')
    expect(out).toContain('gpt-6-luna                   GPT-6-Luna: low, medium, high, xhigh, max\n')
    expect(out).toContain('pi (--agent pi), effort levels off, minimal, low, medium, high, xhigh, max:\n  any model id it knows')
    expect((await src.cli(['models', 'gemini'], {})).out).toContain('Shepherdr passes it no model or effort')
  })
  test('shepherdr show prints the settings and the lines every brief ends with', async () => {
    const out = (await src.cli(['show'], {})).out
    expect(out).toContain('brief.review           on')
    expect(out).toContain('review.mustFix         major')
    expect(out).toContain('review.rounds          3 rounds')
    expect(out).not.toContain('brief.plan')
    expect(out).toContain('reviewer.agent         Codex')
    expect(out).toContain('reviewer.model         default')
    expect(out).toContain('reviewer.effort        default')
    // the Reviewer's picks are still listed where the brief's words are, not with what Shepherdr runs
    expect(out.slice(out.indexOf('What agents are told'), out.indexOf('How Shepherdr runs:'))).toContain('reviewer.agent         Codex')
    expect(out).toContain('- Reviewer: a headless Codex or a Codex subagent (its default model and effort).')
    expect(out).toContain('What agents are told (')
    expect(out).toContain('How Shepherdr runs:')
    expect(out).toContain('--set review.rounds=1')
    expect(out).toContain('coordinator.agent      Claude Code')
    expect(out).toContain("Every new task's brief ends with:\nSettings:")
  })
  test("a coordinator first starts on Settings' CLI, model and effort for coordinators", async () => {
    // one that ran before keeps what it runs on until it is restarted (SHE-249): a new space's has never run
    const seen: { kind: string; model?: string; effort?: string }[] = []
    const ensure = src.agents.ensure
    src.agents.ensure = (async (spec: { kind: string; model?: string; effort?: string }) => (seen.push(spec), null)) as never
    try {
      const dir = mkdtempSync(join(tmpdir(), 'shep-src-repo-'))
      execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
      const place = placeId.space((await src.places.add(dir, 'coord-settings')).name)
      expect(src.agents.record(place)).toBeUndefined()
      src.settings.set('coordinator.agent', 'Codex')
      src.settings.set('coordinator.effort', 'high')
      await (src as unknown as { coordinator(id: string): Promise<unknown> }).coordinator(place)
      expect(seen.at(-1)).toMatchObject({ kind: 'codex', model: '', effort: 'high' })
    } finally {
      src.agents.ensure = ensure
      src.settings.set('coordinator.agent', null)
      src.settings.set('coordinator.effort', null)
    }
  })
  test('each CLI is started with its own flags for model and effort', () => {
    const rec = (kind: string, model?: string, effort?: string) => ({ key: 'k', name: 'n', kind, cwd: '/', workspace: 'w', logs: [], started: 0, model, effort, access: 'full' as const })
    // Claude Code also gets its own hooks' settings file (readers/hooks.ts)
    const hooks = ['--settings', join(process.env.SHEPHERDR_HOME!, 'hooks', 'n.settings.json')]
    expect(src.agents.args(rec('claude', 'claude-opus-5-5', 'xhigh'), false)).toEqual([...hooks, '--model', 'claude-opus-5-5', '--effort', 'xhigh'])
    // picked in its chat's menu by name
    expect(src.agents.args(rec('claude', 'Sonnet 5.5', 'lowest'), false)).toEqual([...hooks, '--model', 'claude-sonnet-5-5', '--effort', 'low'])
    expect(src.agents.args(rec('claude', 'default', 'default'), false)).toEqual(hooks)
    // a level its model lacks goes in as the nearest it has
    expect(src.agents.args(rec('claude', 'Haiku 5.5', 'ultra'), false)).toEqual([...hooks, '--model', 'claude-haiku-5-5', '--effort', 'max'])
    // Codex also pins its own tools' environment, so the CLI and everything it starts carry this chat's owner
    expect(src.agents.args(rec('codex', 'gpt-6-luna', 'ultra'), false).slice(2)).toEqual(['--dangerously-bypass-approvals-and-sandbox', '-m', 'gpt-6-luna', '-c', 'model_reasoning_effort="max"'])
    expect(src.agents.args(rec('pi', 'openai/gpt-5.5', 'lowest'), false)).toEqual(['--model', 'openai/gpt-5.5', '--thinking', 'minimal'])
    expect(src.agents.args(rec('gemini', 'x', 'high'), false)).toEqual([])
  })
})

describe('choice cards', () => {
  test('--ordinary is the only way a card answers in one tap: an unmarked ask carries no flag at all', async () => {
    const chat = placeId.home()
    const asked = async (args: string[]) => {
      expect((await src.cli(['ask', ...args], { chat })).code).toBe(0)
      const q = src.chats.log(chat).posted.at(-1)!.question!
      await src.act({ type: 'answer', chat, question: q.id, choice: 0 }).catch(() => undefined)
      return q
    }
    // an ordinary question: flagged, and nothing else about it changes
    const fast = await asked(['Rerun CI on main?', '--ordinary', '--choice', 'Rerun it', '--choice', 'Leave it'])
    expect(fast).toMatchObject({ ordinary: true, kind: 'Form', title: 'Rerun CI on main?' })
    // unmarked: the flag is absent, so the card keeps pick-then-Send
    expect((await asked(['Rerun CI on main?', '--choice', 'Rerun it', '--choice', 'Leave it'])).ordinary).toBeUndefined()
    // and a help listing offers the switch, saying what it is for
    const help = await src.cli(['help'], { chat })
    expect(help.out).toContain('--ordinary')
    expect(help.out).toContain('never permissions, startup approvals or plans')
  })

  test('unrelated chat leaves a question open and goes to the agent only as chat; the card can still answer once', async () => {
    const chat = placeId.home()
    const said: string[] = []
    const send = src.agents.send
    src.agents.send = (async (_k: string, text: string) => (said.push(text), { waiting: false })) as typeof send
    try {
      expect((await src.cli(['ask', 'Rerun CI on main?', '--choice', 'Rerun it', '--choice', 'Leave it'], { chat })).code).toBe(0)
      const qid = src.asks()[chat]
      expect(qid).toStartWith('ask:')
      await src.act({ type: 'send', chat, text: 'Also look at the toolbar' })
      expect(said).toEqual(['Also look at the toolbar'])
      expect(src.asks()[chat]).toBe(qid)
      expect(src.chats.chat(chat).messages.find((m) => m.question?.id === qid)?.question?.sent).toBeUndefined()
      expect(await src.act({ type: 'answer', chat, question: qid, choice: 1 })).toMatchObject({ ok: true })
      expect(said).toEqual(['Also look at the toolbar', `<answer from="${src.user}" question="Rerun CI on main?">Leave it</answer>`])
      expect(src.asks()[chat]).toBeUndefined()
      expect(await src.act({ type: 'answer', chat, question: qid, choice: 0 })).toMatchObject({ ok: false })
      expect(said).toHaveLength(2)
    } finally {
      src.agents.send = send
    }
  })

  test('a card of several questions sends one answer line per question, each with its question; one question is the line it always was', async () => {
    const chat = placeId.home()
    const said: string[] = []
    const send = src.agents.send
    src.agents.send = (async (_k: string, text: string) => (said.push(text), { waiting: false })) as never
    try {
      // one question: exactly the line it was before cards could ask several
      await src.cli(['ask', 'Rerun CI on main?', '--choice', 'Rerun it', '--choice', 'Leave it'], { chat })
      const single = src.chats.log(chat).posted.findLast((p) => p.question)!.question!.id
      await src.act({ type: 'answer', chat, question: single, choice: 0 })
      expect(said).toEqual([`<answer from="${src.user}" question="Rerun CI on main?">Rerun it</answer>`])
      said.length = 0
      // several: the card's title, then each question with its own choices, descriptions and typed answer
      const r = await src.cli(['ask', 'Release prep', '--question', 'Which branch?', '--choice', 'main', '--choice', 'next', '--desc', 'next=the release branch', '--question', 'Where to?', '--choice', 'Staging', '--choice', 'Production', '--other'], { chat })
      expect(r.code).toBe(0)
      const q = src.chats.log(chat).posted.findLast((p) => p.question)!.question!
      expect(q).toMatchObject({ title: 'Release prep', kind: 'Question', choices: [] })
      expect(q.parts?.map((p) => p.title)).toEqual(['Which branch?', 'Where to?'])
      expect(q.parts?.[0].choices).toEqual([{ label: 'main' }, { label: 'next', description: 'the release branch' }])
      expect(q.parts?.[1]).toMatchObject({ other: true })
      await src.cli(['ask', 'Check the toolbar?', '--choice', 'Check it', '--choice', 'Later'], { chat })
      const companion = src.chats.log(chat).posted.findLast((p) => p.question)!.question!.id
      await src.act({ type: 'send', chat, text: 'An unrelated update' })
      await src.act({ type: 'send', chat, text: 'Another unrelated update' })
      expect(said).toEqual(['An unrelated update', 'Another unrelated update'])
      const reload = () => new Chats(src.agents, (k) => k, () => src.user).chat(chat)
      expect(reload().messages.find((m) => m.question?.id === q.id)?.question?.sent).toBeUndefined()
      said.length = 0
      // a required question left blank: refused, and nothing goes to the agent
      expect(await src.act({ type: 'answer', chat, question: q.id, choice: -1, parts: [{ choice: 1 }] })).toMatchObject({ ok: false })
      expect(said).toEqual([])
      // both, in one Send: one line each, each with its question under the card's title
      await src.act({ type: 'answer', chat, question: q.id, choice: -1, parts: [{ choice: 1 }, { other: 'A canary box' }] })
      expect(said[0]).toBe(
        [`<answer from="${src.user}" question="Which branch?" card="Release prep">next</answer>`, `<answer from="${src.user}" question="Where to?" card="Release prep">A canary box</answer>`].join('\n'),
      )
      // the card is answered as a whole: no question of it waits, and a second answer is refused
      expect(src.chats.log(chat).answers[q.id]).toBe(-1)
      expect(src.asks()[chat]).toBe(companion)
      expect(reload().messages.find((m) => m.question?.id === q.id)?.question).toMatchObject({ sent: -1, parts: [{ sent: 1 }, { sent: -1, said: 'A canary box' }] })
      expect(reload().messages.find((m) => m.question?.id === companion)?.question?.sent).toBeUndefined()
      expect(await src.act({ type: 'answer', chat, question: q.id, choice: -1, parts: [{ choice: 0 }, { choice: 0 }] })).toMatchObject({ ok: false })
      expect(said).toHaveLength(1)
      expect(await src.act({ type: 'answer', chat, question: companion, choice: 1 })).toMatchObject({ ok: true })
      expect(said[1]).toBe(`<answer from="${src.user}" question="Check the toolbar?">Later</answer>`)
      expect(src.asks()[chat]).toBeUndefined()
    } finally {
      src.agents.send = send
    }
  })

  test('dismissal targets one card and its asking agent once, including concurrent clicks, reload and retries', async () => {
    const chat = placeId.home()
    const said: { key: string; text: string }[] = []
    const send = src.agents.send
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    src.agents.send = (async (key: string, text: string) => {
      said.push({ key, text })
      await held
      return { waiting: false }
    }) as typeof send
    try {
      await src.cli(['ask', 'Same title', '--choice', 'Yes', '--choice', 'No'], { chat })
      const first = src.chats.log(chat).posted.at(-1)!.question!.id
      await src.cli(['ask', 'Same title', '--question', 'First?', '--choice', 'A', '--choice', 'B', '--question', 'Second?', '--choice', 'C', '--choice', 'D'], { chat })
      const second = src.chats.log(chat).posted.at(-1)!.question!.id
      expect(await src.act({ type: 'dismiss', chat: 'another/Agent', question: first })).toMatchObject({ ok: false })
      const a = src.act({ type: 'dismiss', chat, question: first })
      const b = src.act({ type: 'dismiss', chat, question: first })
      expect(await src.act({ type: 'answer', chat, question: first, choice: 0 })).toMatchObject({ ok: false })
      release()
      expect(await a).toMatchObject({ ok: true })
      expect(await b).toMatchObject({ ok: true })
      expect(said).toEqual([{ key: chat, text: `<question-dismissed from="${src.user}" id="${first}" title="Same title"/>` }])
      const reload = () => new Chats(src.agents, (k) => k, () => src.user)
      expect(reload().chat(chat).messages.find((m) => m.question?.id === first)?.question).toMatchObject({ sent: -2 })
      expect(reload().openCard(chat)).toBe('ask')
      expect(src.asks()[chat]).toBe(second)
      const cached = src.chats
      src.chats = reload()
      try {
        expect(await src.act({ type: 'dismiss', chat, question: first })).toMatchObject({ ok: true })
      } finally {
        src.chats = cached
      }
      expect(said).toHaveLength(1)
      // A multi-question card dismisses as one event, never one fabricated answer per part.
      expect(await src.act({ type: 'dismiss', chat, question: second })).toMatchObject({ ok: true })
      expect(said[1]).toEqual({ key: chat, text: `<question-dismissed from="${src.user}" id="${second}" title="Same title"/>` })
      const restored = reload().chat(chat).messages.find((m) => m.question?.id === second)?.question
      expect(restored).toMatchObject({ sent: -2, parts: [{ title: 'First?' }, { title: 'Second?' }] })
      expect(restored?.parts?.every((p) => p.sent === undefined)).toBe(true)
      expect(src.asks()[chat]).toBeUndefined()
      expect(await src.act({ type: 'answer', chat, question: second, choice: -1, parts: [{ choice: 0 }, { choice: 0 }] })).toMatchObject({ ok: false })
      expect(said).toHaveLength(2)
      src.chats.post(chat, { id: 'dismissed-later', who: 'you', text: 'A later topic' })
      expect(reload().openCard(chat)).toBeUndefined()
    } finally {
      release()
      src.agents.send = send
    }
  })

  test('failed dismissal delivery leaves the question open for retry; answered and native cards cannot be dismissed', async () => {
    const chat = placeId.home()
    const send = src.agents.send
    const said: string[] = []
    src.agents.send = (async (_key: string, text: string) => {
      if (!said.length) {
        said.push('refused')
        throw new Error('The agent did not take it')
      }
      said.push(text)
      return { waiting: false }
    }) as typeof send
    try {
      await src.cli(['ask', 'Try later?', '--choice', 'Yes', '--choice', 'No'], { chat })
      const qid = src.chats.log(chat).posted.at(-1)!.question!.id
      await expect(src.act({ type: 'dismiss', chat, question: qid })).rejects.toThrow('The agent did not take it')
      expect(src.chats.chat(chat).messages.find((m) => m.question?.id === qid)?.question?.sent).toBeUndefined()
      expect(await src.act({ type: 'dismiss', chat, question: qid })).toMatchObject({ ok: true })
      expect(await src.act({ type: 'dismiss', chat, question: qid })).toMatchObject({ ok: true })
      expect(said).toHaveLength(2)
      await src.cli(['ask', 'Answered instead?', '--choice', 'Yes', '--choice', 'No'], { chat })
      const answered = src.chats.log(chat).posted.at(-1)!.question!.id
      await src.act({ type: 'answer', chat, question: answered, choice: 0 })
      expect(await src.act({ type: 'dismiss', chat, question: answered })).toMatchObject({ ok: false })
      src.chats.post(chat, { id: 'not-an-ask', question: { id: 'plan:keep', title: 'A plan', kind: 'Plan', choices: [], to: chat } })
      expect(await src.act({ type: 'dismiss', chat, question: 'plan:keep' })).toMatchObject({ ok: false })
      expect(await src.act({ type: 'dismiss', chat, question: 'menu:keep' })).toMatchObject({ ok: false })
      expect(said).toHaveLength(3)
      src.chats.answer(chat, 'plan:keep', 0)
    } finally {
      src.agents.send = send
    }
  })

  test('a question marked optional may be left blank, and --ordinary is refused on a card of several', async () => {
    const chat = placeId.home()
    const said: string[] = []
    const send = src.agents.send
    src.agents.send = (async (_k: string, text: string) => (said.push(text), { waiting: false })) as never
    try {
      await src.cli(['ask', 'Release prep', '--question', 'Which branch?', '--choice', 'main', '--choice', 'next', '--question', 'Rerun CI?', '--choice', 'Rerun it', '--choice', 'Leave it', '--optional'], { chat })
      const q = src.chats.log(chat).posted.findLast((p) => p.question)!.question!
      expect(q.parts?.[1].optional).toBe(true)
      expect(await src.act({ type: 'answer', chat, question: q.id, choice: -1, parts: [{ choice: 0 }] })).toMatchObject({ ok: true })
      expect(said[0]).toBe(`<answer from="${src.user}" question="Which branch?" card="Release prep">main</answer>`)
      // every question optional, and nothing at all answered: refused, so the agent never waits on an empty card
      await src.cli(['ask', 'Anything else?', '--question', 'Bump the version?', '--choice', 'Patch', '--choice', 'Minor', '--optional', '--question', 'Tag it?', '--choice', 'Tag', '--choice', 'No tag', '--optional'], { chat })
      const blank = src.chats.log(chat).posted.findLast((p) => p.question)!.question!
      expect(await src.act({ type: 'answer', chat, question: blank.id, choice: -1, parts: [] })).toMatchObject({ ok: false })
      expect(src.chats.log(chat).answers[blank.id]).toBeUndefined()
      expect(said.length).toBe(1)
      // and it answers once one question is picked, so no other test's card is hidden behind it
      expect(await src.act({ type: 'answer', chat, question: blank.id, choice: -1, parts: [{ choice: 0 }] })).toMatchObject({ ok: true })
      // a card of several is always answered together with Send: one that claims one-tap is refused
      expect((await src.cli(['ask', 'Release prep', '--ordinary', '--question', 'Which branch?', '--choice', 'main', '--choice', 'next'], { chat })).code).toBe(1)
      // a --choice belongs to the --question before it
      expect((await src.cli(['ask', 'Release prep', '--choice', 'main', '--question', 'Which branch?', '--choice', 'main', '--choice', 'next'], { chat })).code).toBe(1)
    } finally {
      src.agents.send = send
    }
  })

  test('an Other answer typed on the card is quoted, and sent from the card', async () => {
    const chat = placeId.home()
    await src.cli(['ask', 'Which branch?', '--choice', 'main', '--choice', 'next', '--other'], { chat })
    const qid = src.asks()[chat]
    await src.act({ type: 'answer', chat, question: qid, choice: -1, other: 'release-2' }).catch(() => undefined)
    const card = src.chats.chat(chat).messages.find((m) => m.question?.id === qid)
    expect(card?.question).toMatchObject({ sent: -1, said: 'release-2' })
    expect(card?.question?.via).toBeUndefined()
  })
})

describe("a coordinator's question", () => {
  test('sends no alert of its own (the main machine\'s home space picks what buzzes); a second answer is refused', async () => {
    const chat = placeId.home()
    const alerts: import('../shared/types.ts').Alert[] = []
    const off = src.on('alert', (a) => void alerts.push(a))
    try {
      await src.cli(['ask', 'Rerun CI?', '--choice', 'Rerun it', '--choice', 'Leave it'], { chat })
      const qid = src.asks()[chat]
      expect(alerts.filter((a) => a.tag === `ask:${chat}` || a.card)).toEqual([])
      await src.act({ type: 'answer', chat, question: qid, choice: 1 }).catch(() => undefined)
      expect(src.chats.log(chat).answers[qid]).toBe(1)
      // an old alert's button: refused, the answer stays
      expect(await src.act({ type: 'answer', chat, question: qid, choice: 0 })).toMatchObject({ ok: false })
      expect(src.chats.log(chat).answers[qid]).toBe(1)
    } finally {
      off()
    }
  })
})

describe("an alert's button", () => {
  test('an unanswered posted question still accepts its alert button after unrelated chat, only once', async () => {
    const chat = placeId.home()
    await src.cli(['ask', 'Ship it?', '--choice', 'Ship', '--choice', 'Wait'], { chat })
    const qid = src.asks()[chat]
    src.chats.post(chat, { id: 'later', who: 'you', text: 'Hold on, one more thing' })
    await src.act({ type: 'answer', chat, question: qid, choice: 1, fromAlert: true }).catch(() => undefined)
    expect(src.chats.log(chat).answers[qid]).toBe(1)
    expect(await src.act({ type: 'answer', chat, question: qid, choice: 0, fromAlert: true })).toMatchObject({ ok: false })
    expect(src.chats.log(chat).answers[qid]).toBe(1)
  })
})

describe("a coordinator's alert about a task", () => {
  test('says what the task needs, then the why, in place of the task\'s own alert', async () => {
    const { t } = await workedTask('alerted')
    for (let i = 0; src.engine.statusOf(t) !== 'need' && i < 100; i++) await Bun.sleep(20)
    expect(src.engine.statusOf(t)).toBe('need')
    const alerts: import('../shared/types.ts').Alert[] = []
    const off = src.on('alert', (a) => void alerts.push(a))
    try {
      await src.cli(['alert', 'Needs a look', '--body', 'It could not start', '--task', t.id], { chat: placeId.home() })
    } finally {
      off()
    }
    const a = alerts.at(-1)!
    expect(a).toMatchObject({ from: 'Shepherdr', tag: t.id, go: { task: t.id } })
    expect(a.title).toStartWith(`${t.id} · `)
    expect(a.body).toEndWith('\nhome: Needs a look: It could not start')
  })
})

describe("a task's question on its needs-you card in its space's chat", () => {
  const engine = () => src.engine as unknown as { emit(e: string, ...a: unknown[]): void }
  const told = (place: string) => {
    const said: string[] = []
    const send = src.agents.send
    src.agents.send = (async (k: string, text: string) => (k === place && said.push(text), { waiting: false })) as never
    return { said, off: () => void (src.agents.send = send) }
  }

  test('a choice card answered on the card: it goes to the task, both copies say where, the coordinator hears it', async () => {
    const { t, place } = await workedTask('askcopy')
    await until(() => src.engine.statusOf(t) === 'need')
    const key = `${t.id}/Agent`
    await src.cli(['ask', 'Which colour?', '--choice', 'Blue', '--choice', 'Green'], { chat: key })
    const qid = src.chats.log(key).posted.findLast((p) => p.question)!.question!.id
    engine().emit('card', t, 'need', 'Question for you')
    // kept on the card as it goes up, before anyone opens the space's chat
    expect(src.chats.log(place).posted.findLast((p) => p.card?.task === t.id)?.card?.ask?.questions?.[0]?.id).toBe(qid)
    const card = () => src.chat(place)!.messages.findLast((m) => m.card?.task === t.id)!.card!
    expect(card().ask).toMatchObject({ chat: key, open: true, questions: [{ id: qid, title: 'Which colour?', choices: [{ label: 'Blue' }, { label: 'Green' }] }] })
    const { said, off } = told(place)
    try {
      await src.act({ type: 'answer', chat: key, question: qid, choice: 1, space: place }).catch(() => undefined)
    } finally {
      off()
    }
    expect(src.chats.log(key).answers[qid]).toBe(1)
    expect(card().ask).toMatchObject({ open: false, answered: { where: 'space' }, questions: [{ sent: 1, elsewhere: { label: 'Answered here ·', chat: key, name: `${t.id} chat` } }] })
    expect(src.chats.chat(key).messages.find((m) => m.question?.id === qid)?.question).toMatchObject({ sent: 1, elsewhere: { label: 'Answered in', chat: place } })
    expect(said.join('\n')).toContain("don't answer it too")
    // answered once: the task's own chat can't answer it again
    expect(await src.act({ type: 'answer', chat: key, question: qid, choice: 0 })).toMatchObject({ ok: false })
  })

  test('dismissal on a forwarded card notifies only its task agent, once; neither copy revives or answers', async () => {
    const { t, place } = await workedTask('dismisscopy')
    await until(() => src.engine.statusOf(t) === 'need')
    const key = `${t.id}/Agent`
    await src.cli(['ask', 'Keep this request?', '--choice', 'Yes', '--choice', 'No'], { chat: key })
    const qid = src.chats.log(key).posted.at(-1)!.question!.id
    engine().emit('card', t, 'need', 'Question for you')
    const delivered: { key: string; text: string }[] = []
    const send = src.agents.send
    src.agents.send = (async (key: string, text: string) => (delivered.push({ key, text }), { waiting: false })) as typeof send
    try {
      expect(await src.act({ type: 'dismiss', chat: key, question: qid, space: place })).toMatchObject({ ok: true })
      expect(await src.act({ type: 'dismiss', chat: key, question: qid })).toMatchObject({ ok: true })
      expect(delivered).toEqual([{ key, text: `<question-dismissed from="${src.user}" id="${qid}" title="Keep this request?"/>` }])
      expect(src.chats.chat(key).messages.find((m) => m.question?.id === qid)?.question).toMatchObject({ sent: -2, elsewhere: { label: 'Dismissed in', chat: place } })
      const copy = src.chat(place)!.messages.findLast((m) => m.card?.task === t.id)!.card!.ask!
      expect(copy).toMatchObject({ answered: { where: 'space' }, open: false, questions: [{ id: qid, sent: -2, elsewhere: { label: 'Dismissed here ·', chat: key } }] })
      expect(await src.act({ type: 'answer', chat: key, question: qid, choice: 0, space: place })).toMatchObject({ ok: false })
      expect(delivered).toHaveLength(1)
    } finally {
      src.agents.send = send
    }
  })

  test('answered in the task chat instead: the card follows, and says where', async () => {
    const { t, place } = await workedTask('askthere')
    await until(() => src.engine.statusOf(t) === 'need')
    const key = `${t.id}/Agent`
    await src.cli(['ask', 'Ship it?', '--choice', 'Ship', '--choice', 'Wait'], { chat: key })
    const qid = src.chats.log(key).posted.findLast((p) => p.question)!.question!.id
    engine().emit('card', t, 'need', 'Question for you')
    const card = () => src.chat(place)!.messages.findLast((m) => m.card?.task === t.id)!.card!
    expect(card().ask?.open).toBe(true)
    await src.act({ type: 'answer', chat: key, question: qid, choice: 0 }).catch(() => undefined)
    expect(card().ask).toMatchObject({ open: false, answered: { where: 'task' }, questions: [{ sent: 0, elsewhere: { label: 'Answered in', chat: key } }] })
    // a card from another space can't answer for it
    expect(await src.act({ type: 'answer', chat: key, question: qid, choice: 1, space: placeId.home() })).toMatchObject({ ok: false })
  })

  test('a plain question: its words and a reply that goes to the task', async () => {
    const { t, place } = await workedTask('askplain')
    await until(() => src.engine.statusOf(t) === 'need')
    const key = `${t.id}/Agent`
    src.chats.post(key, { id: 'plain-q', text: 'Keep the old API around?' })
    // its question cut to a status line, as the task's row shows it
    engine().emit('card', t, 'need', 'Keep the old API around?')
    const card = () => src.chat(place)!.messages.findLast((m) => m.card?.task === t.id)!.card!
    expect(card().ask).toMatchObject({ chat: key, open: true, reply: { id: 'plain-q', text: 'Keep the old API around?' } })
    const { said, off } = told(place)
    try {
      await src.act({ type: 'send', chat: key, text: 'Yes, one more release', reply: 'plain-q', space: place }).catch(() => undefined)
    } finally {
      off()
    }
    expect(card().ask).toMatchObject({ open: false, answered: { where: 'space', text: 'Yes, one more release' } })
    expect(said.join('\n')).toContain("don't answer it too")
    // another screen still showing the card can't send it twice
    expect(await src.act({ type: 'send', chat: key, text: 'Yes', reply: 'plain-q', space: place })).toMatchObject({ ok: false })
  })
})

describe('waiting on you', () => {
  test("a coordinator blocked on its CLI's own menu waits on you, like an open card: the sidebar counts it", () => {
    const chat = placeId.home()
    const agents = src.agents as unknown as { status: (k: string) => string }
    const status = agents.status
    agents.status = (k) => (k === chat ? 'blocked' : status.call(src.agents, k))
    try {
      const s = src.snapshot()
      expect(s.asks[chat]).toBe('blocked')
      expect(s.places[0].status).toBe('need')
    } finally {
      agents.status = status
    }
    expect(src.snapshot().asks[chat]).toBeUndefined()
  })
})

describe("a task's own progress (shepherdr status)", () => {
  test('its agent reports a line, % done and time left; the task shows it while it works, frozen while it waits on you, gone once done', async () => {
    const { t } = await workedTask('reported')
    const other = await workedTask('reported2')
    const key = `${t.id}/Agent`
    const agents = src.agents as unknown as { status: (k: string) => string }
    const { status } = agents
    let st = 'working'
    agents.status = (k) => (k === key ? st : status.call(src.agents, k))
    const view = () => src.snapshot().tasks.find((x) => x.id === t.id)!
    try {
      // herdr isn't here, so its agent couldn't start: say it did
      t.trouble = undefined
      src.engine.agentStatus(key)
      expect(view().status).toBe('work')
      const no = await src.cli(['status', other.t.id, 'Fixing', '--done', '10'], { chat: key })
      expect(no.code).toBe(1)
      expect(no.out).toContain('only its own task')
      expect((await src.cli(['status', t.id, 'Fixing'], { chat: key })).out).toContain('--done <0-100>')
      expect((await src.cli(['status', t.id, 'Fixing', '--done', '140'], { chat: key })).code).toBe(1)
      expect((await src.cli(['status', t.id, 'Fixing', '--done', '10', '--left', 'soon'], { chat: key })).out).toContain('--left takes a time')
      expect((await src.cli(['status', t.id, 'Fixing', '--done', '10', '--left', '200h'], { chat: key })).out).toContain('up to 99h')
      expect((await src.cli(['status', t.id, 'Fixing', '--done', '10', '--left'], { chat: key })).code).toBe(1)
      expect((await src.cli(['status', t.id, ',,, ,,,', '--done', '10'], { chat: key })).out).toContain('in words')
      const r = await src.cli(['status', t.id, 'Fixing the two failing tests', '--done', '40%', '--left', '1h20m'], { chat: key })
      expect(r.out).toBe(`Noted: ${t.id} shows "Fixing the two failing tests", 40% done, about 80 min left.\n`)
      expect(view().report).toEqual({ msg: 'Fixing the two failing tests', progress: 40, eta: 80, paused: undefined })
      // the CLI's task list shows its own line while it works
      expect((await src.cli(['task', 'list'], {})).out).toContain(`${t.id}    work  Worked  · Fixing the two failing tests`)
      // the minutes count down while it works
      t.report!.at -= 5 * 60_000
      expect(view().report!.eta).toBe(75)
      // waiting on you: frozen, and the time it waits does not count
      st = 'blocked'
      src.engine.agentStatus(key)
      expect(view().report).toMatchObject({ progress: 40, eta: 75, paused: true })
      // ten minutes go by while it waits
      t.report!.at -= 10 * 60_000
      t.report!.pausedAt! -= 10 * 60_000
      expect(view().report!.eta).toBe(75)
      st = 'working'
      src.engine.agentStatus(key)
      expect(view().report).toEqual({ msg: 'Fixing the two failing tests', progress: 40, eta: 75, paused: undefined })
      // a line too long is cut at a word, and it says so; no --left, no minutes
      const long = await src.cli(['status', t.id, 'Rebasing onto main and running every check again', '--done', '90'], { chat: key })
      expect(long.out).toBe(`Noted: ${t.id} shows "Rebasing onto main and running every" (cut to 40 characters), 90% done.\n`)
      expect(view().report!.eta).toBeUndefined()
      // done: its job is over, and so is its report
      st = 'idle'
      await src.cli(['done', t.id, '--summary', 'Fixed'], { chat: key })
      expect(view().status).toBe('ready')
      expect(view().report).toBeUndefined()
      expect(t.report).toBeUndefined()
      // Ready: a report would show nothing now, and come back stale later
      expect((await src.cli(['status', t.id, 'Tidying up', '--done', '99'], { chat: key })).out).toContain('is Ready')
      expect(t.report).toBeUndefined()
      // with no id it still says how Shepherdr is
      expect((await src.cli(['status'], {})).out).toContain('Shepherdr on ')
    } finally {
      agents.status = status
    }
  })
})

describe("a task's handoff note (shepherdr handoff)", () => {
  test('its agent writes one note, replaced in place, shown as a card; a credential is stripped and a long one cut', async () => {
    const { t } = await workedTask('handoff')
    const other = await workedTask('handoff2')
    const key = `${t.id}/Agent`
    // only its own task, and only in words
    expect((await src.cli(['handoff', other.t.id, 'Wrong task'], { chat: key })).out).toContain('only its own task')
    expect((await src.cli(['handoff', '  '], { chat: key })).code).toBe(1)
    expect((await src.cli(['handoff', 'hello.txt added; next the tests'], { chat: key })).out).toContain(`Noted: ${t.id}'s handoff note is set (31 characters)`)
    expect(t.handoff).toMatchObject({ text: 'hello.txt added; next the tests', by: 'Claude Code' })
    const first = t.handoff!.at
    // replaced in place: one note, one card (the same id), never appended
    const r = await src.cli(['handoff', 'tests pass; next the docs'], { chat: key })
    expect(r.out).toContain(`${t.id}'s handoff note is set`)
    expect(t.handoff!.text).toBe('tests pass; next the docs')
    expect(t.handoff!.at).toBeGreaterThanOrEqual(first)
    const notes = src.chats.chat(key).messages.filter((m) => m.card?.note)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.card!.note!.text).toBe('tests pass; next the docs')
    // an obvious credential never lands in the note, and it says so
    const secret = await src.cli(['handoff', 'push with ghp_abcdefghijklmnopqrstuvwxyz0123456789 then stop'], { chat: key })
    expect(secret.out).toContain('looked like a credential')
    expect(t.handoff!.text).not.toContain('ghp_')
    // a coordinator names the task; a note too long is cut at the cap, and it says so
    const long = 'word '.repeat(400)
    const named = await src.cli(['handoff', t.id, long], {})
    expect(named.code).toBe(0)
    expect(named.out).toContain('Cut to 900 characters')
    expect(t.handoff!.text.length).toBeLessThanOrEqual(900)
    expect((await src.cli(['handoff', 'No such task'], {})).code).toBe(1)
  })
})

describe('attachments', () => {
  const chat = placeId.home()
  /** what the human sent, as the CLI's log has it */
  const said = (id: string, text: string) => {
    const ev = (src.chats as unknown as { events: Map<string, unknown[]> }).events
    ev.set(chat, [...(ev.get(chat) ?? []), { kind: 'user', id, at: Date.now(), text }])
  }
  const attach = (name: string, path: string) => `<attachment from="Elias" name="${name}" path="${path}"/>`

  test('each file is a message of its own, right after the text it came with', async () => {
    const shot = await src.upload(chat, 'shot.png', new Uint8Array([1, 2, 3]))
    const notes = await src.upload(chat, 'notes.pdf', new Uint8Array([4]))
    said('u1', `Look at this\n${attach('shot.png', shot)}\n${attach('notes.pdf', notes)}`)
    // the same name again, a new file
    const again = await src.upload(chat, 'shot.png', new Uint8Array([9]))
    expect(again).not.toBe(shot)
    said('u2', attach('shot.png', again))
    const msgs = src.chats.chat(chat).messages.filter((m) => m.id.startsWith('u'))
    expect(msgs.map((m) => [m.id, m.text ?? m.file?.name])).toEqual([
      ['u1', 'Look at this'],
      ['u1:0', 'shot.png'],
      ['u1:1', 'notes.pdf'],
      ['u2', 'shot.png'],
    ])
    expect(msgs[1].file?.path).toBe(shot)
  })
  test('a reaction to a file lands on that file, not on a later one of the same name', async () => {
    const first = src.chats.chat(chat).messages.find((x) => x.id === 'u1:0')!
    // what a tap sends names the file by its path
    const sent: string[] = []
    const send = src.agents.send
    src.agents.send = (async (_k: string, text: string) => (sent.push(text), { waiting: false })) as typeof send
    try {
      expect(await src.act({ type: 'react', chat, message: first.id, emoji: '❤️' })).toEqual({})
    } finally {
      src.agents.send = send
    }
    expect(sent).toEqual([`<reaction from="${src.user}" emoji="❤️" file="shot.png" path="${first.file!.path}"/>`])
    // and read back from the log, it marks the first shot.png (u2 is a later one)
    said('u3', sent[0])
    // the agent's own reaction to it, too
    const ev = (src.chats as unknown as { events: Map<string, unknown[]> }).events
    ev.get(chat)!.push({ kind: 'agent', id: 'a3', at: Date.now(), text: `<react emoji="👀" file="shot.png" path="${first.file!.path}"/>\nLooking.` })
    const msgs = src.chats.chat(chat).messages
    expect(msgs.find((x) => x.id === 'u1:0')?.reactions).toEqual([{ emoji: '❤️', by: 'me' }, { emoji: '👀', by: 'them' }])
    expect(msgs.find((x) => x.id === 'u2')?.reactions).toBeUndefined()
    // a line naming only the file (an older one) goes to the latest of that name
    said('u3c', '[Elias reacted 🎉 to "notes.pdf"]')
    expect(src.chats.chat(chat).messages.find((x) => x.id === 'u1:1')?.reactions).toEqual([{ emoji: '🎉', by: 'me' }])
  })
  test('a reply goes in quoting the message it answers, and reads back as a quote that jumps to it', async () => {
    const ev = (src.chats as unknown as { events: Map<string, unknown[]> }).events
    ev.get(chat)!.push({ kind: 'agent', id: 'r1', at: Date.now(), text: 'Tests pass on the branch. Want me to merge?' })
    const sent: string[] = []
    const send = src.agents.send
    src.agents.send = (async (_k: string, text: string) => (sent.push(text), { waiting: false })) as typeof send
    try {
      await src.act({ type: 'send', chat, text: 'Yes\nmerge it', reply: 'r1', cid: 'cr1' })
      // a message no longer there: the words go plain
      await src.act({ type: 'send', chat, text: 'Plain', reply: 'gone' })
    } finally {
      src.agents.send = send
    }
    expect(sent).toEqual([`<reply from="${src.user}" to="Tests pass on the branch. Want me to merge?">Yes\nmerge it</reply>`, 'Plain'])
    said('r2', sent[0])
    // the agent answers your reply with one of its own, quoting your words
    ev.get(chat)!.push({ kind: 'agent', id: 'r3', at: Date.now(), text: '<reply to="Yes merge it"/>\nMerged.' })
    // a reply to a file, with a file of its own and no words
    said('r4', `<reply from="Elias" to="shot.png"></reply>\n${attach('b.png', '/inbox/b.png')}`)
    const msgs = src.chats.chat(chat).messages
    const r2 = msgs.find((m) => m.id === 'r2')!
    expect(r2.text).toBe('Yes\nmerge it')
    expect(r2.reply).toEqual({ id: 'r1', who: 'agent', text: 'Tests pass on the branch. Want me to merge?' })
    expect(msgs.find((m) => m.id === 'r3')).toMatchObject({ text: 'Merged.', reply: { id: 'r2', who: 'you', text: 'Yes merge it' } })
    expect(msgs.find((m) => m.id === 'r4')).toMatchObject({ file: { name: 'b.png' }, reply: { who: 'you', text: 'shot.png', file: true } })
    // a quote of something no longer in the chat still shows, without a way to jump
    // (an older bracket line, from a log kept before tags)
    said('r5', '[Elias replied to "Long gone": Still?]')
    expect(src.chats.chat(chat).messages.find((m) => m.id === 'r5')).toMatchObject({ text: 'Still?', reply: { text: 'Long gone' } })
    expect(src.chats.chat(chat).messages.find((m) => m.id === 'r5')?.reply?.id).toBeUndefined()
    // a reply to an older "Done." keeps to it, though a newer one starts the same way
    ev.get(chat)!.push({ kind: 'agent', id: 'd1', at: Date.now(), text: 'Done.' }, { kind: 'agent', id: 'd2', at: Date.now(), text: 'Done.' })
    const sent2: string[] = []
    src.agents.send = (async (_k: string, text: string) => (sent2.push(text), { waiting: false })) as typeof send
    try {
      await src.act({ type: 'send', chat, text: 'Which one?', reply: 'd1' })
    } finally {
      src.agents.send = send
    }
    said('d3', sent2[0])
    expect(src.chats.chat(chat).messages.find((m) => m.id === 'd3')?.reply?.id).toBe('d1')
  })
  test('only files attached in that chat, from the inbox, are served', async () => {
    const shot = src.chats.chat(chat).messages.find((x) => x.id === 'u1:0')!.file!.path
    expect(await (await src.attachment(chat, shot))?.bytes()).toEqual(new Uint8Array([1, 2, 3]))
    // not in this chat
    expect(await src.attachment(placeId.space('elsewhere'), shot)).toBeNull()
    // never attached
    expect(await src.attachment(chat, join(process.env.SHEPHERDR_HOME!, 'config.json'))).toBeNull()
    // attached, but leading out of the inbox: by dots or by a link
    const secret = join(process.env.SHEPHERDR_HOME!, 'secret.txt')
    writeFileSync(secret, 'no')
    const dots = join(process.env.SHEPHERDR_HOME!, 'inbox', 'x', '..', '..', 'secret.txt')
    mkdirSync(join(process.env.SHEPHERDR_HOME!, 'inbox', 'x'), { recursive: true })
    const link = join(process.env.SHEPHERDR_HOME!, 'inbox', 'x', 'mf1-link.txt')
    symlinkSync(secret, link)
    said('u4', `${attach('secret.txt', dots)}\n${attach('link.txt', link)}`)
    expect(await src.attachment(chat, dots)).toBeNull()
    expect(await src.attachment(chat, link)).toBeNull()
  })
  test('a file still in the message box shows there before it is sent, in its own chat only', async () => {
    const waiting = await src.upload(chat, 'draft.png', new Uint8Array([5]))
    expect(await (await src.attachment(chat, waiting))?.bytes()).toEqual(new Uint8Array([5]))
    expect(await src.attachment(placeId.space('elsewhere'), waiting)).toBeNull()
    // another file in that chat's inbox folder that leads out of it by a link is still refused
    const secret = join(process.env.SHEPHERDR_HOME!, 'secret2.txt')
    writeFileSync(secret, 'no')
    const link = join(waiting, '..', 'mf2-link.txt')
    symlinkSync(secret, link)
    expect(await src.attachment(chat, link)).toBeNull()
  })
})

describe('what you send shows at once', () => {
  const chat = placeId.home()
  const said = (id: string, text: string, at = Date.now()) => {
    const ev = (src.chats as unknown as { events: Map<string, unknown[]> }).events
    ev.set(chat, [...(ev.get(chat) ?? []), { kind: 'user', id, at, text }])
  }
  /** the agent's state for a while, as herdr would say it */
  const as = async <T,>(st: string, fn: () => Promise<T>) => {
    const status = src.agents.status
    src.agents.status = () => st as ReturnType<typeof status>
    try {
      return await fn()
    } finally {
      src.agents.status = status
    }
  }
  /** its agent in its pane, as herdr would have it: the chat's CLI in the pane's foreground (there is no herdr here) */
  const inPane = (name: string) => {
    const agents = src.agents
    const kind = agents.records[chat]?.kind ?? 'claude'
    const info = agents.panes.info
    // there is no herdr here to read a menu off: these tests are about typing, and beforeInput reads one first
    const readMenu = src.chats.readMenu
    src.chats.readMenu = async () => false
    agents.live.set(name, { agent: kind, agent_status: 'idle', cwd: '/x', name, pane_id: `pane-${name}`, tab_id: 't', workspace_id: 'w' })
    agents.panes.info = async () => ({ shell_pid: 1, foreground_process_group_id: 2, foreground_processes: [{ pid: 2, name: kind, argv: [kind] }] })
    return () => {
      agents.live.delete(name)
      agents.panes.info = info
      src.chats.readMenu = readMenu
    }
  }
  test("an agent that won't start, or won't take it, is an error the screen shows, not a wait", async () => {
    // what earlier tests left waiting
    src.agents.outbox = src.agents.outbox.filter((o) => o.key !== chat)
    // herdr isn't running here: the agent can't be started
    await expect(src.act({ type: 'send', chat, text: 'Hello?', cid: 'c0' })).rejects.toThrow(/herdr|agent/)
    // ready, in its pane, but typing it in fails
    const agents = src.agents
    const record = agents.records[chat]
    agents.records[chat] = { ...(record ?? {}), key: chat, name: 'nearly' } as (typeof agents.records)[string]
    const done = inPane('nearly')
    try {
      await as('idle', async () => {
        await expect(src.act({ type: 'send', chat, text: 'Hello?', cid: 'c0' })).rejects.toThrow("The agent didn't take it")
      })
      expect(agents.waiting(chat).some((o) => o.cid === 'c0')).toBe(false)
    } finally {
      done()
      if (record) agents.records[chat] = record
      else delete agents.records[chat]
    }
  })
  test('one that waited and then could not go in fails in the chat; sent again, it is on its way once more', async () => {
    src.agents.outbox = src.agents.outbox.filter((o) => o.key !== chat)
    expect(await as('blocked', () => src.act({ type: 'send', chat, text: 'Later', cid: 'c9' }))).toMatchObject({ waiting: true })
    // the agent is ready, but typing it in fails
    const agents = src.agents
    const record = agents.records[chat]
    agents.records[chat] = { ...(record ?? {}), key: chat, name: 'later' } as (typeof agents.records)[string]
    const done = inPane('later')
    try {
      await as('idle', () => agents.deliver(chat))
    } finally {
      done()
      if (record) agents.records[chat] = record
      else delete agents.records[chat]
    }
    const c = src.chats.chat(chat)
    expect(c.messages.some((m) => m.cid === 'c9')).toBe(false)
    expect(c.failed).toEqual([{ cid: 'c9', error: expect.stringContaining("The agent didn't take it") }])
    await as('blocked', () => src.act({ type: 'send', chat, text: 'Later', cid: 'c9' }))
    expect(src.chats.chat(chat).failed).toBeUndefined()
    src.agents.outbox = src.agents.outbox.filter((o) => o.key !== chat)
  })
  test("it comes back with the screen's id: while it waits, and once the log has it", async () => {
    // an agent on a menu: it waits, and says why
    const r = (await as('blocked', () => src.act({ type: 'send', chat, text: 'Ship  it\nnow', cid: 'c1' }))) as { waiting: boolean; at: number }
    expect(r.waiting).toBe(true)
    expect(Math.abs(r.at - Date.now())).toBeLessThan(5000)
    expect(r).toMatchObject({ waitsFor: 'menu' })
    const shown = await as('blocked', async () => src.chats.chat(chat).messages.filter((m) => m.cid === 'c1'))
    expect(shown.map((m) => [m.text, m.waiting, m.waitsFor])).toEqual([['Ship  it\nnow', true, 'menu']])
    // the screen heard no answer and sends it again: it still goes in once
    await as('blocked', () => src.act({ type: 'send', chat, text: 'Ship  it\nnow', cid: 'c1' }))
    expect(src.agents.waiting(chat).filter((o) => o.cid === 'c1')).toHaveLength(1)
    // it goes in, and the log has it with its own spacing: the message keeps the id
    const item = src.agents.outbox.find((o) => o.cid === 'c1')!
    src.agents.outbox = src.agents.outbox.filter((o) => o !== item)
    ;(src.agents as unknown as { went(o: typeof item): void }).went(item)
    said('s1', 'Ship it\n now')
    const back = src.chats.chat(chat).messages.filter((m) => m.cid === 'c1')
    expect(back.map((m) => [m.id, m.waiting])).toEqual([['s1', undefined]])
    // the same words again, typed in the terminal, are not it: the id went to the first
    said('s2', 'Ship it now')
    expect(src.chats.chat(chat).messages.find((m) => m.id === 's2')?.cid).toBeUndefined()
  })
  test('one waiting on a menu fails once the agent is gone or herdr out of reach for a while', async () => {
    const agents = src.agents
    for (const [lost, error] of [
      [false, 'The agent stopped before it went in.'],
      [true, 'Lost herdr before it went in.'],
    ] as const) {
      agents.outbox = agents.outbox.filter((o) => o.key !== chat)
      const cid = `strand-${lost}`
      await as('blocked', () => src.act({ type: 'send', chat, text: 'Later', cid }))
      // the agent stops, or herdr goes away while the agent was working
      const reachable = agents.reachable
      agents.reachable = !lost
      try {
        await as(lost ? 'blocked' : 'gone', async () => {
          const t = Date.now()
          agents.checkStranded(t)
          // a moment gone (the agent starting again) is no reason yet
          agents.checkStranded(t + 10_000)
          expect(agents.waiting(chat).some((o) => o.cid === cid)).toBe(true)
          agents.checkStranded(t + agents.strandAfter)
        })
      } finally {
        agents.reachable = reachable
      }
      expect(agents.waiting(chat).some((o) => o.cid === cid)).toBe(false)
      expect(src.chats.chat(chat).failed).toContainEqual({ cid, error })
    }
    // back while it waited: it goes on waiting
    const reachable = agents.reachable
    agents.reachable = true
    await as('blocked', () => src.act({ type: 'send', chat, text: 'Later', cid: 'back' }))
    await as('gone', async () => agents.checkStranded(Date.now()))
    await as('blocked', async () => agents.checkStranded(Date.now() + agents.strandAfter))
    expect(agents.waiting(chat).some((o) => o.cid === 'back')).toBe(true)
    agents.reachable = reachable
    agents.outbox = agents.outbox.filter((o) => o.key !== chat)
  })
  test('dismissal queued behind a menu survives reload and retries without a second event or answer', async () => {
    const agents = src.agents
    agents.outbox = agents.outbox.filter((o) => o.key !== chat)
    await src.cli(['ask', 'Dismiss while blocked?', '--choice', 'Yes', '--choice', 'No'], { chat })
    const qid = src.chats.log(chat).posted.at(-1)!.question!.id
    await as('blocked', async () => {
      expect(await src.act({ type: 'dismiss', chat, question: qid })).toMatchObject({ ok: true })
      const fresh = new Chats(agents, (k) => k, () => src.user)
      expect(fresh.chat(chat).messages.find((m) => m.question?.id === qid)?.question?.sent).toBe(-2)
      expect(await src.act({ type: 'dismiss', chat, question: qid })).toMatchObject({ ok: true })
      const queued = agents.waiting(chat)
      expect(queued).toHaveLength(1)
      expect(queued[0]).toMatchObject({ key: chat, text: `<question-dismissed from="${src.user}" id="${qid}" title="Dismiss while blocked?"/>` })
      const reloaded = new Agents()
      try {
        expect(reloaded.waiting(chat).filter((o) => o.text === queued[0].text)).toHaveLength(1)
      } finally {
        reloaded.stop()
      }
    })
    agents.outbox = agents.outbox.filter((o) => o.key !== chat)
    agents.save()
  })

  test('requested news waiting in the outbox is neither stranded nor shown as a failed message', async () => {
    const agents = src.agents
    // forwarding to the home space is on, so a requested-news line for it may be waiting there at all
    src.settings.set('home.forwardedNews', 'on')
    try {
      agents.outbox = agents.outbox.filter((o) => o.key !== chat)
      const cid = `requested-news:waiting-${Date.now()}`
      await as('blocked', () => agents.send(chat, hidden('SHE-1 is ready', 'news'), { cid }))
      expect(agents.waiting(chat).some((o) => o.cid === cid)).toBe(true)
      const reachable = agents.reachable
      agents.reachable = false
      try {
        await as('gone', async () => agents.checkStranded(Date.now() + agents.strandAfter))
      } finally {
        agents.reachable = reachable
      }
      // it waits for the coordinator; the mailbox keeps it until it is in
      expect(agents.waiting(chat).some((o) => o.cid === cid)).toBe(true)
      expect(src.chats.chat(chat).failed?.some((f) => f.cid === cid) ?? false).toBe(false)
      agents.outbox = agents.outbox.filter((o) => o.cid !== cid)
      agents.save()
    } finally {
      src.settings.set('home.forwardedNews', null)
    }
  })
  test('news forwarded to a home space waits quietly for a coordinator that cannot start, as it did before it had an id', async () => {
    const agents = src.agents
    src.settings.set('home.forwardedNews', 'on')
    try {
      agents.outbox = agents.outbox.filter((o) => o.key !== chat)
      const cid = `forwarded-news:${Date.now()}`
      // its agent can't start: what a screen sent hears so, while the news waits for the agent that comes next
      const sent = await as('gone', () =>
        agents.send(chat, hidden('shop: SHE-1 is ready to merge', 'news', { task: 'SHE-1', event: 'ready' }), {
          cid,
          ensure: async () => {
            throw new Error('its CLI did not start')
          },
        }),
      )
      expect(sent).toMatchObject({ waiting: true })
      expect(agents.waiting(chat).some((o) => o.cid === cid)).toBe(true)
      agents.outbox = agents.outbox.filter((o) => o.key !== chat)
      agents.save()
    } finally {
      src.settings.set('home.forwardedNews', null)
    }
  })
  test('a news line is not typed when forwarding is turned off while its pane is being looked at', async () => {
    const agents = src.agents
    const record = agents.records[chat]
    const prompt = herdr.prompt
    agents.records[chat] = { ...(record ?? {}), key: chat, name: 'newsflip', kind: 'codex' } as (typeof agents.records)[string]
    const done = inPane('newsflip')
    const typed: string[] = []
    src.settings.set('home.forwardedNews', 'on')
    try {
      herdr.prompt = (async (_name: string, text: string) => void typed.push(text)) as typeof prompt
      // the setting is turned off while the pane is looked at, after the check that let the line in and before anything
      // was typed
      agents.panes.info = (async () => {
        src.settings.set('home.forwardedNews', 'off')
        return { shell_pid: 1, foreground_process_group_id: 2, foreground_processes: [{ pid: 2, name: 'codex', argv: ['codex'] }] }
      }) as never
      const cid = `forwarded-news:${Date.now()}`
      const sent = await as('idle', () => agents.send(chat, hidden('shop: SHE-2 is ready to merge', 'news', { task: 'SHE-2', event: 'ready' }), { cid }))
      expect(sent).toMatchObject({ waiting: false })
      expect(typed).toEqual([])
      expect(agents.waiting(chat).some((o) => o.cid === cid)).toBe(false)
    } finally {
      herdr.prompt = prompt
      done()
      if (record) agents.records[chat] = record
      else delete agents.records[chat]
      agents.outbox = agents.outbox.filter((o) => o.key !== chat)
      agents.save()
      src.settings.set('home.forwardedNews', null)
    }
  })
  test('sent again while the first is still on its way, it goes in once', async () => {
    const agents = src.agents
    agents.outbox = agents.outbox.filter((o) => o.key !== chat)
    const prompt = herdr.prompt
    const record = agents.records[chat]
    agents.records[chat] = { ...(record ?? {}), key: chat, name: 'held' } as (typeof agents.records)[string]
    const done = inPane('held')
    let typed = 0
    let let_go!: () => void
    herdr.prompt = (async () => {
      typed++
      await new Promise<void>((r) => (let_go = r))
    }) as typeof prompt
    try {
      await as('idle', async () => {
        const first = src.act({ type: 'send', chat, text: 'Once', cid: 'twice' })
        await new Promise((r) => setTimeout(r, 10))
        const second = src.act({ type: 'send', chat, text: 'Once', cid: 'twice' })
        await new Promise((r) => setTimeout(r, 10))
        let_go()
        expect(await first).toMatchObject({ waiting: false })
        expect(await second).toMatchObject({ waiting: false })
        // and once it is in, a third goes nowhere either
        await src.act({ type: 'send', chat, text: 'Once', cid: 'twice' })
      })
    } finally {
      herdr.prompt = prompt
      done()
      if (record) agents.records[chat] = record
      else delete agents.records[chat]
    }
    expect(typed).toBe(1)
  })
  test('a busy agent takes it at once, mid-turn; only a menu, a starting agent or a CLI command mid-turn holds it', async () => {
    const agents = src.agents
    agents.outbox = agents.outbox.filter((o) => o.key !== chat)
    const prompt = herdr.prompt
    const record = agents.records[chat]
    agents.records[chat] = { ...(record ?? {}), key: chat, name: 'steer' } as (typeof agents.records)[string]
    const done = inPane('steer')
    const typed: string[] = []
    let menu = false
    herdr.prompt = (async (_name: string, text: string) => {
      // herdr itself refuses while a menu is up
      if (menu) throw Object.assign(new Error('blocked'), { code: 'agent_blocked' })
      typed.push(text)
    }) as typeof prompt
    try {
      expect(await as('working', () => src.act({ type: 'send', chat, text: 'Also the README', cid: 'w1' }))).toMatchObject({ waiting: false })
      expect(typed).toEqual(['Also the README'])
      // a reaction goes in at once too
      await as('working', () => agents.send(chat, '<reaction from="Elias" emoji="👍" to="x"/>', { reaction: { message: 'm', emoji: '👍' } }))
      expect(typed).toHaveLength(2)
      // a CLI command waits for the turn to end
      expect(await as('working', () => agents.send(chat, '/compact', { idle: true }))).toMatchObject({ waiting: true, waitsFor: 'turn' })
      await as('working', () => agents.deliver(chat))
      expect(typed).toHaveLength(2)
      await as('idle', () => agents.deliver(chat))
      expect(typed.at(-1)).toBe('/compact')
      // a menu came up just as it was typed: it waits for the menu instead of failing
      menu = true
      expect(await as('working', () => src.act({ type: 'send', chat, text: 'Pick nothing', cid: 'w2' }))).toMatchObject({ waiting: true, waitsFor: 'menu' })
      expect(agents.waiting(chat).map((o) => o.cid)).toEqual(['w2'])
      // still up: it stays, without failing
      await as('blocked', () => agents.deliver(chat))
      expect(agents.waiting(chat)).toHaveLength(1)
      expect(src.chats.chat(chat).failed?.some((f) => f.cid === 'w2')).toBeFalsy()
      // the menu is gone and the agent works on: it goes in
      menu = false
      await as('working', () => agents.deliver(chat))
      expect(typed.at(-1)).toBe('Pick nothing')
      expect(agents.waiting(chat)).toHaveLength(0)
      // starting up: it waits for the CLI to take input
      expect(await as('idle', async () => agents.holdOf(chat))).toBeUndefined()
      const info = agents.info
      agents.info = () => ({ interactive_ready: false }) as ReturnType<typeof info>
      try {
        expect(await as('idle', async () => agents.holdOf(chat))).toBe('start')
      } finally {
        agents.info = info
      }
    } finally {
      herdr.prompt = prompt
      done()
      if (record) agents.records[chat] = record
      else delete agents.records[chat]
      agents.outbox = agents.outbox.filter((o) => o.key !== chat)
    }
  })
  test('your words behind a heartbeat that can’t go in never wait forever: it steps aside and they go in', async () => {
    const agents = src.agents
    agents.outbox = agents.outbox.filter((o) => o.key !== chat)
    const prompt = herdr.prompt
    const status = agents.status
    const holdFor = agents.holdFor
    const record = agents.records[chat]
    agents.records[chat] = { ...(record ?? {}), key: chat, name: 'beaten' } as (typeof agents.records)[string]
    const done = inPane('beaten')
    const typed: string[] = []
    herdr.prompt = (async (_name: string, text: string) => void typed.push(text)) as typeof prompt
    // herdr reads its agent as working, and so it stays: the turn it waits for never ends
    agents.status = () => 'working'
    const reachable = agents.reachable
    agents.reachable = true
    try {
      // a heartbeat of Shepherdr's own waits for the turn; your words queue behind it, saying why
      expect(await agents.send(chat, hidden('beat', 'heartbeat'), { idle: true })).toMatchObject({ waiting: true, waitsFor: 'turn' })
      expect(await agents.send(chat, 'Rename it to boards.', { cid: 'behind' })).toMatchObject({ waiting: true, waitsFor: 'turn' })
      expect(typed).toEqual([])
      // a moment on it still waits: the bound is not a short one
      agents.checkStranded(Date.now())
      expect(typed).toEqual([])
      // after it, the beat no longer stands in the way and your words go in, once, at once
      agents.holdFor = 0
      agents.checkStranded()
      await until(() => typed.includes('Rename it to boards.'))
      // let the deliver that went in finish (it reads the agent again at the end)
      await Bun.sleep(1600)
      expect(typed).toEqual(['Rename it to boards.'])
      // the beat keeps its place and goes in when it can: nothing of Shepherdr's is thrown away
      expect(agents.waiting(chat).map((o) => [o.cid, o.text])).toEqual([[undefined, hidden('beat', 'heartbeat')]])
      // they were never typed, and never failed: nothing to Retry, nothing counted twice
      expect(src.chats.chat(chat).failed?.some((f) => f.cid === 'behind') ?? false).toBe(false)
    } finally {
      herdr.prompt = prompt
      agents.status = status
      agents.holdFor = holdFor
      agents.reachable = reachable
      done()
      if (record) agents.records[chat] = record
      else delete agents.records[chat]
      agents.outbox = agents.outbox.filter((o) => o.key !== chat)
    }
  })
  test('an answer that has no id of its own is never dropped: it keeps its place while what has one is given back', async () => {
    const agents = src.agents
    agents.outbox = agents.outbox.filter((o) => o.key !== chat)
    const status = agents.status
    const holdFor = agents.holdFor
    const record = agents.records[chat]
    agents.records[chat] = { ...(record ?? {}), key: chat, name: 'answered' } as (typeof agents.records)[string]
    const done = inPane('answered')
    // a menu nobody answers stands in the way
    agents.status = () => 'blocked'
    const answer = '<answer from="Elias" question="Which branch?">main</answer>'
    try {
      // an answer typed on a card goes to the agent with no id of its own (it has no bubble to Retry from)
      await agents.send(chat, answer)
      expect(await agents.send(chat, 'Ship it', { cid: 'later' })).toMatchObject({ waiting: true, waitsFor: 'menu' })
      // ten minutes on: the message with an id is given back under its words, with Retry; the answer is kept
      agents.holdFor = 0
      agents.checkStranded()
      expect(agents.waiting(chat).map((o) => o.text)).toEqual([answer])
      expect(src.chats.chat(chat).failed).toContainEqual({ cid: 'later', error: 'Waited too long for the agent. Retry sends it now.' })
    } finally {
      agents.status = status
      agents.holdFor = holdFor
      done()
      if (record) agents.records[chat] = record
      else delete agents.records[chat]
      agents.outbox = agents.outbox.filter((o) => o.key !== chat)
    }
  })
  test('one that can’t go in for ten minutes is not lost: it says so under its words, with Retry', async () => {
    const agents = src.agents
    agents.outbox = agents.outbox.filter((o) => o.key !== chat)
    const prompt = herdr.prompt
    const status = agents.status
    const holdFor = agents.holdFor
    const record = agents.records[chat]
    agents.records[chat] = { ...(record ?? {}), key: chat, name: 'stuck' } as (typeof agents.records)[string]
    const done = inPane('stuck')
    const typed: string[] = []
    herdr.prompt = (async (_name: string, text: string) => void typed.push(text)) as typeof prompt
    // a menu stands in the way, and nobody answers it
    agents.status = () => 'blocked'
    try {
      expect(await agents.send(chat, 'Ship it', { cid: 'm1' })).toMatchObject({ waiting: true, waitsFor: 'menu' })
      // a while on it still waits, without failing
      agents.checkStranded(Date.now())
      expect(agents.waiting(chat).some((o) => o.cid === 'm1')).toBe(true)
      expect(src.chats.chat(chat).failed?.some((f) => f.cid === 'm1') ?? false).toBe(false)
      // ten minutes on: given back, its words kept for Retry, nothing typed (so nothing can go in twice)
      agents.holdFor = 0
      agents.checkStranded()
      expect(agents.waiting(chat).some((o) => o.cid === 'm1')).toBe(false)
      expect(src.chats.chat(chat).failed).toContainEqual({ cid: 'm1', error: 'Waited too long for the agent. Retry sends it now.' })
      expect(typed).toEqual([])
    } finally {
      herdr.prompt = prompt
      agents.status = status
      agents.holdFor = holdFor
      done()
      if (record) agents.records[chat] = record
      else delete agents.records[chat]
      agents.outbox = agents.outbox.filter((o) => o.key !== chat)
    }
  })
  test("the first message to an agent just started waits until herdr takes input for it, then goes in once; no 'Not sent'", async () => {
    const agents = src.agents
    agents.outbox = agents.outbox.filter((o) => o.key !== chat)
    const prompt = herdr.prompt
    const status = agents.status
    const record = agents.records[chat]
    agents.records[chat] = { ...(record ?? {}), key: chat, name: 'fresh' } as (typeof agents.records)[string]
    const done = inPane('fresh')
    // gone until it is started; then herdr lists it, but doesn't count it as its named agent yet
    let st = 'gone'
    let ready = false
    const typed: string[] = []
    agents.status = () => st as ReturnType<typeof status>
    herdr.prompt = (async (name: string, text: string) => {
      if (!ready) throw Object.assign(new Error(`agent ${name} is not an active named agent`), { code: 'agent_not_found' })
      typed.push(text)
    }) as typeof prompt
    try {
      const ensure = async () => void (st = 'idle')
      const r = await agents.send(chat, 'Hello there', { ensure, cid: 'first' })
      expect(r).toMatchObject({ waiting: true, waitsFor: 'start' })
      const mine = () => agents.waiting(chat).filter((o) => o.cid)
      expect(mine().map((o) => o.cid)).toEqual(['first'])
      // refreshes while herdr still refuses it: it keeps waiting, without failing
      await agents.deliver(chat)
      await agents.deliver(chat)
      expect(mine()).toHaveLength(1)
      expect(agents.holdOf(chat)).toBe('start')
      expect(src.chats.chat(chat).failed?.some((f) => f.cid === 'first')).toBeFalsy()
      // the agent is up: it goes in, once (news for this coordinator may go in too). A try may already be on its way
      ready = true
      await agents.deliver(chat)
      await until(() => typed.filter((x) => x === 'Hello there').length === 1)
      expect(typed.filter((x) => x === 'Hello there')).toHaveLength(1)
      expect(mine()).toHaveLength(0)
      expect(agents.holdOf(chat)).toBeUndefined()
      expect(src.chats.chat(chat).failed?.some((f) => f.cid === 'first')).toBeFalsy()
      // one that never comes up: after a while it fails, and Retry is offered
      ready = false
      const unreadyFor = agents.unreadyFor
      agents.unreadyFor = 0
      try {
        expect(await agents.send(chat, 'Anyone?', { cid: 'never' })).toMatchObject({ waiting: true, waitsFor: 'start' })
        // the try send started reads the screen first, so it may still be on its way: until it is over
        for (let i = 0; i < 100 && mine().length; i++) {
          await agents.deliver(chat)
          await new Promise((r) => setTimeout(r, 20))
        }
      } finally {
        agents.unreadyFor = unreadyFor
      }
      expect(mine()).toHaveLength(0)
      expect(src.chats.chat(chat).failed).toContainEqual({ cid: 'never', error: expect.stringContaining("The agent didn't take it") })
    } finally {
      herdr.prompt = prompt
      agents.status = status
      done()
      if (record) agents.records[chat] = record
      else delete agents.records[chat]
      agents.outbox = agents.outbox.filter((o) => o.key !== chat)
    }
  })
  test('its files carry the id too', async () => {
    const shot = await src.upload(chat, 'shot.png', new Uint8Array([1]))
    await as('blocked', () => src.act({ type: 'send', chat, text: '', attachments: [shot], cid: 'c2' }))
    expect(src.chats.chat(chat).messages.filter((m) => m.cid === 'c2').map((m) => m.file?.path)).toEqual([shot])
  })
})

describe('modes: regular and Autopilot', () => {
  test('a saved mode that is neither loads as regular and is dropped', () => {
    writeFileSync(join(process.env.SHEPHERDR_HOME!, 'modes.json'), JSON.stringify({ 'p:h:old': 'manual', 'p:h:co': 'copilot', 'p:h:auto': 'autopilot', 'p:h:reg': 'Regular' }))
    const places = new Places()
    expect([places.mode('p:h:old'), places.mode('p:h:co'), places.mode('p:h:auto'), places.mode('p:h:reg'), places.mode('p:h:new')]).toEqual(['regular', 'regular', 'autopilot', 'regular', 'regular'])
    places.save()
    expect(JSON.parse(readFileSync(join(process.env.SHEPHERDR_HOME!, 'modes.json'), 'utf8'))).toEqual({ 'p:h:auto': 'autopilot', 'p:h:reg': 'regular' })
  })
  test('shepherdr mode takes regular and autopilot, any case; a home space has no repository to isolate', async () => {
    // a home space holds no repository: Autopilot refuses before any coordinator starts
    expect((await src.cli(['mode', 'home', 'Autopilot'], {})).out).toContain('repository space')
    expect(src.places.mode(placeId.home(HOST))).toBe('regular')
    expect((await src.cli(['mode', 'home', 'regular'], {})).out.trim()).toBe('home: Autopilot off.')
    for (const m of ['copilot', 'manual', 'sleepy']) expect((await src.cli(['mode', 'home', m], {})).code).toBe(1)
  })
})

describe('news for coordinators', () => {
  test("every space starts regular; the main machine's home space hears every space's news, a task added only on Autopilot", async () => {
    const project = placeId.space('newsco')
    const home = placeId.home()
    const sent: string[] = []
    const send = src.agents.send
    src.agents.send = (async (k: string) => (k === project || k === home ? sent.push(k) : 0, { waiting: false })) as never
    const modes = { ...src.places.modes }
    const news = (kind: 'added' | 'ready', at = project) => (sent.length = 0, src.engine.emit('news', at, 'NC-1 is ready', kind, { task: 'NC-1', event: kind }), [...sent].sort())
    // forwarding to the home space is on for this test's premise
    src.settings.set('home.forwardedNews', 'on')
    try {
      for (const id of [project, home]) delete src.places.modes[id]
      expect(news('ready')).toEqual([home, project].sort())
      expect(news('added')).toEqual([])
      src.places.modes[project] = 'regular'
      src.places.modes[home] = 'autopilot'
      // Autopilot with an owner: its news wakes it; without a run it would only be held
      const homeRun = src.pilots.begin(home, src.settings.pilot())
      homeRun.state = 'on'
      expect(news('ready')).toEqual([home, project].sort())
      expect(news('added')).toEqual([home])
      // the home space's own news goes to it once
      expect(news('ready', home)).toEqual([home])
    } finally {
      src.agents.send = send
      src.places.modes = modes
      src.settings.set('home.forwardedNews', null)
    }
  })
  test('off by default, a home space hears no other space\'s news, and its own news and machine health still reach it', async () => {
    const project = placeId.space('quietnews')
    const home = placeId.home()
    const said: string[] = []
    const send = src.agents.send
    src.agents.send = (async (k: string) => (said.push(k), { waiting: false })) as never
    const modes = { ...src.places.modes }
    const overview = (from: string, n: unknown) => (said.length = 0, (src as unknown as { overview(from: string, n: unknown): void }).overview(from, n), [...said].sort())
    try {
      for (const id of [project, home]) delete src.places.modes[id]
      expect(src.settings.forwardedNews()).toBe(false)
      // another space's news stops at that space's own coordinator
      said.length = 0
      src.engine.emit('news', project, 'QN-1 is ready to merge', 'ready', { task: 'QN-1', event: 'ready' })
      expect(said).toEqual([project])
      // the home space's own news still reaches it, once
      said.length = 0
      src.engine.emit('news', home, 'The home space has something to say', 'ready', { task: 'QN-2', event: 'ready' })
      expect(said).toEqual([home])
      // another machine's health still reaches the main home space
      expect(overview('Machine studio', { place: 'p:studio:~', line: 'Machine studio: memory is 92% used', kind: 'health' })).toEqual([home])
      // another machine's ordinary news does not
      expect(overview('studio · shop', { place: 'p:studio:shop', line: 'SH-4 is ready to merge', kind: 'ready', about: { task: 'SH-4', event: 'ready' } })).toEqual([])
      // an answer to a home space's own request is forwarded news too: while off, not even posted to its mailbox
      const mailbox = (src as unknown as { requestedNews: { post(n: unknown): void } }).requestedNews
      const post = mailbox.post
      const posted: { to: string }[] = []
      mailbox.post = ((n: { to: string }) => void posted.push(n)) as never
      const asked = { id: 'QN-3', project, title: 'Asked elsewhere', by: 'test', requester: home } as never
      src.engine.tasks.push(asked)
      try {
        src.engine.emit('news', project, 'QN-3 is ready to merge', 'ready', { task: 'QN-3', event: 'ready' })
        expect(posted).toEqual([])
        // while a normal space's answer to its own request still goes to its mailbox
        posted.length = 0
        ;(asked as { requester?: string }).requester = 'p:faraway:shop'
        src.engine.emit('news', project, 'QN-3 is ready to merge', 'ready', { task: 'QN-3', event: 'ready' })
        expect(posted.map((n) => n.to)).toEqual(['p:faraway:shop'])
        // another machine's home is no different: nothing is left in a mailbox for the moment it is turned on
        posted.length = 0
        ;(asked as { requester?: string }).requester = `p:faraway:${HOME_KEY}`
        src.engine.emit('news', project, 'QN-3 is ready to merge', 'ready', { task: 'QN-3', event: 'ready' })
        expect(posted).toEqual([])
        // turned on, a home space's answer is posted, and the same forwarded news is delivered exactly as before
        src.settings.set('home.forwardedNews', 'on')
        posted.length = 0
        ;(asked as { requester?: string }).requester = home
        src.engine.emit('news', project, 'QN-3 is ready to merge', 'ready', { task: 'QN-3', event: 'ready' })
        expect(posted.map((n) => n.to)).toEqual([home])
        posted.length = 0
        ;(asked as { requester?: string }).requester = `p:faraway:${HOME_KEY}`
        src.engine.emit('news', project, 'QN-3 is ready to merge', 'ready', { task: 'QN-3', event: 'ready' })
        expect(posted.map((n) => n.to)).toEqual([`p:faraway:${HOME_KEY}`])
        said.length = 0
        src.engine.emit('news', project, 'QN-1 is ready to merge', 'ready', { task: 'QN-1', event: 'ready' })
        expect([...said].sort()).toEqual([home, project].sort())
        expect(overview('studio · shop', { place: 'p:studio:shop', line: 'SH-4 is ready to merge', kind: 'ready', about: { task: 'SH-4', event: 'ready' } })).toEqual([home])
      } finally {
        mailbox.post = post
        src.engine.tasks.splice(src.engine.tasks.indexOf(asked), 1)
      }
    } finally {
      src.agents.send = send
      src.places.modes = modes
      src.settings.set('home.forwardedNews', null)
    }
  })
  test("a home space's requested task news comes only while forwarding is on, once, and never as ambient news", async () => {
    const project = placeId.space('quietasked')
    const home = placeId.home()
    const said: { chat: string; text: string }[] = []
    const send = src.agents.send
    const record = src.agents.records[home]
    const modes = { ...src.places.modes }
    src.agents.records[home] = { key: home, name: 'home', kind: 'codex', logs: [], cwd: '/', workspace: 'home', started: 1 }
    src.agents.save()
    src.agents.send = (async (chat: string, text: string) => (said.push({ chat, text }), { waiting: false })) as never
    const asked = { id: 'QN-4', project, title: 'Asked at home', by: 'test', requester: home } as never
    src.engine.tasks.push(asked)
    const drain = () => (src as unknown as { drainRequestedNews(): Promise<void> }).drainRequestedNews()
    const atHome = () => said.filter((n) => n.chat === home)
    const mailDir = join(process.env.SHEPHERDR_HOME!, 'requested-news')
    const queued = () =>
      existsSync(mailDir)
        ? readdirSync(mailDir)
            .filter((n) => n.endsWith('.json'))
            .map((n) => JSON.parse(readFileSync(join(mailDir, n), 'utf8')) as { to: string; text: string })
        : []
    const overview = (from: string, n: unknown) => (said.length = 0, (src as unknown as { overview(from: string, n: unknown): void }).overview(from, n), said.map((x) => x.chat))
    try {
      rmSync(mailDir, { recursive: true, force: true })
      for (const id of [project, home]) delete src.places.modes[id]
      expect(src.settings.forwardedNews()).toBe(false)
      // off: the home space that asked hears nothing of it, and nothing of it waits in its mailbox
      src.engine.emit('news', project, 'QN-4 is ready to merge', 'ready', { task: 'QN-4', event: 'ready' })
      await drain()
      await Bun.sleep(150)
      expect(atHome()).toEqual([])
      expect(queued().filter((n) => n.to === home)).toEqual([])
      // the owning space still hears its own news, once
      expect(said.filter((n) => n.chat === project)).toHaveLength(1)
      // cross-machine, another machine's news for this task is not fed to this home's overview either, and its health is
      expect(overview('studio · shop', { place: 'p:studio:shop', line: 'SH-5 is ready to merge', kind: 'ready', about: { task: 'SH-5', event: 'ready', requester: home } })).toEqual([])
      expect(overview('Machine studio', { place: 'p:studio:~', line: 'Machine studio: memory is 92% used', kind: 'health', about: { kind: 'memory', what: 'over' } })).toEqual([home])
      // on: it hears the answer once, through its mailbox, with no copy beside it from the overview
      src.settings.set('home.forwardedNews', 'on')
      said.length = 0
      src.engine.emit('news', project, 'QN-4 is ready to merge', 'ready', { task: 'QN-4', event: 'ready' })
      await until(() => atHome().some((n) => n.text.includes('You requested this task')))
      await Bun.sleep(150)
      expect(atHome()).toHaveLength(1)
      expect(atHome()[0]!.text).toContain('QN-4 is ready to merge')
      expect(overview('studio · shop', { place: 'p:studio:shop', line: 'SH-5 is ready to merge', kind: 'ready', about: { task: 'SH-5', event: 'ready', requester: home } })).toEqual([])
      // another home's requested task, and ordinary forwarded news, still feed this one's overview
      expect(overview('studio · shop', { place: 'p:studio:shop', line: 'SH-5 is ready to merge', kind: 'ready', about: { task: 'SH-5', event: 'ready', requester: `p:faraway:${HOME_KEY}` } })).toEqual([home])
      expect(overview('studio · shop', { place: 'p:studio:shop', line: 'SH-5 is ready to merge', kind: 'ready', about: { task: 'SH-5', event: 'ready' } })).toEqual([home])
    } finally {
      src.agents.send = send
      if (record) src.agents.records[home] = record
      else delete src.agents.records[home]
      src.agents.save()
      src.places.modes = modes
      src.engine.tasks.splice(src.engine.tasks.indexOf(asked), 1)
      src.settings.set('home.forwardedNews', null)
      rmSync(mailDir, { recursive: true, force: true })
    }
  })
  test("while forwarding is off, a home space's queued news is dropped, not said when it is turned on; a normal space's still comes", async () => {
    const project = placeId.space('queuednews')
    const home = placeId.home()
    const dir = mkdtempSync(join(tmpdir(), 'shep-news-queued-'))
    execSync('git init -q -b main', { cwd: dir, shell: '/bin/sh' })
    const place = await src.places.add(dir, 'queuedshop')
    const shop = placeId.space(place.name)
    const said: { chat: string; text: string }[] = []
    const send = src.agents.send
    const record = src.agents.records[home]
    const shopRecord = src.agents.records[shop]
    const modes = { ...src.places.modes }
    src.agents.records[home] = { key: home, name: 'home', kind: 'codex', logs: [], cwd: '/', workspace: 'home', started: 1 }
    src.agents.records[shop] = { key: shop, name: 'coordinator', kind: 'codex', logs: [], cwd: dir, workspace: place.name, started: 1 }
    src.agents.save()
    src.agents.send = (async (chat: string, text: string) => (said.push({ chat, text }), { waiting: false })) as never
    const mailbox = (src as unknown as { requestedNews: { post(n: unknown): void } }).requestedNews
    const drain = () => (src as unknown as { drainRequestedNews(): Promise<void> }).drainRequestedNews()
    const mailDir = join(process.env.SHEPHERDR_HOME!, 'requested-news')
    const queued = () =>
      existsSync(mailDir)
        ? readdirSync(mailDir)
            .filter((n) => n.endsWith('.json'))
            .map((n) => JSON.parse(readFileSync(join(mailDir, n), 'utf8')) as { to: string })
        : []
    const atHome = () => said.filter((n) => n.chat === home)
    // a home space's lines already waiting to be typed are the same forwarded news: an answer to its request, and a
    // line forwarded from another space
    const waiting = { id: 'queued-waiting', cid: 'requested-news:queued-waiting', key: home, text: 'queuednews: QN-6 is ready to merge. You requested this task.', at: Date.now() }
    const ambient = { id: 'queued-ambient', cid: 'forwarded-news:queued-ambient', key: home, text: '<shepherdr><news>queuednews: QN-5 is ready to merge.</news></shepherdr>', at: Date.now() }
    try {
      rmSync(mailDir, { recursive: true, force: true })
      for (const id of [project, home, shop]) delete src.places.modes[id]
      expect(src.settings.forwardedNews()).toBe(false)
      // a line for the home space waits in its mailbox from while forwarding was on, and one is waiting to be typed
      mailbox.post({ to: home, from: project, text: 'QN-6 is ready to merge', task: 'QN-6', event: 'ready' })
      // and a normal space that asked has one of its own
      mailbox.post({ to: shop, from: project, text: 'QN-7 is ready to merge', task: 'QN-7', event: 'ready' })
      src.agents.outbox.push(waiting, ambient)
      src.agents.save()
      // a line still waiting when delivery starts is refused while forwarding is off (deliver drops it), and taken when on
      expect(src.agents.acceptInput!(ambient)).toBe(false)
      expect(src.agents.acceptInput!(waiting)).toBe(false)
      // a normal space's own requested line is never held back by the setting
      expect(src.agents.acceptInput!({ ...waiting, key: shop })).toBe(true)
      // whichever drain gets there first (a timer's or this one), each item is taken one way or the other
      await drain()
      await until(() => !queued().some((n) => n.to === home || n.to === shop))
      // nothing of the home space's is said or kept; the normal space's answer still goes in
      expect(atHome()).toEqual([])
      expect(queued().filter((n) => n.to === home)).toEqual([])
      expect(src.agents.waiting(home).some((o) => o.cid === waiting.cid || o.cid === ambient.cid)).toBe(false)
      expect(said.filter((n) => n.chat === shop).map((n) => n.text.includes('QN-7 is ready to merge'))).toEqual([true])
      // turned on, the dropped lines are not said after all, and a line still waiting would now be taken
      src.settings.set('home.forwardedNews', 'on')
      expect(src.agents.acceptInput!(ambient)).toBe(true)
      await drain()
      await Bun.sleep(150)
      expect(atHome()).toEqual([])
      // queued while on, one comes once
      mailbox.post({ to: home, from: project, text: 'QN-8 is ready to merge', task: 'QN-8', event: 'ready' })
      await until(() => atHome().some((n) => n.text.includes('QN-8 is ready to merge')))
      await Bun.sleep(150)
      expect(atHome().map((n) => n.text.includes('QN-8 is ready to merge'))).toEqual([true])
    } finally {
      src.agents.send = send
      if (record) src.agents.records[home] = record
      else delete src.agents.records[home]
      if (shopRecord) src.agents.records[shop] = shopRecord
      else delete src.agents.records[shop]
      src.agents.outbox = src.agents.outbox.filter((o) => o.cid !== waiting.cid && o.cid !== ambient.cid)
      src.agents.save()
      src.places.modes = modes
      src.places.remove(place.name)
      src.settings.set('home.forwardedNews', null)
      rmSync(mailDir, { recursive: true, force: true })
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test("news the human sees as a card gets its coordinator's short reply after it; unseen news may get <no-reply>", async () => {
    const project = placeId.space('newsreply')
    const said = new Map<string, string>()
    const send = src.agents.send
    src.agents.send = (async (k: string, text: string) => (said.set(k, text), { waiting: false })) as never
    const modes = { ...src.places.modes }
    const engine = src.engine as unknown as { emit(e: string, ...a: unknown[]): void }
    src.settings.set('home.forwardedNews', 'on')
    try {
      for (const id of [project, placeId.home()]) delete src.places.modes[id]
      // a status's card goes up, then its news: the coordinator replies after the card, never quietly
      const t = { id: 'NR-1', project, posted: 'ready|' } as never
      engine.emit('card', t, 'ready', '')
      engine.emit('news', project, 'NR-1 is ready to merge', 'ready', { task: 'NR-1', event: 'ready' })
      expect(said.get(project)).toContain('A card in this chat already shows the human the news: reply after it in one or two short lines')
      expect(said.get(project)).toContain('Never <no-reply> to it.')
      // the main machine's home space sees no card: it may stay quiet, or alert what can't wait
      expect(said.get(placeId.home())).toContain('newsreply: NR-1 is ready to merge')
      expect(said.get(placeId.home())).toContain('alert the human with shepherdr alert')
      expect(said.get(placeId.home())).toContain('<no-reply>reason</no-reply>')
      // a second word on the same merge (what its cleanup kept) has no card of its own
      engine.emit('news', project, 'NR-1 was merged; kept notes.md', 'done', { task: 'NR-1', event: 'merged' })
      expect(said.get(project)).toContain('reply with only <no-reply>reason</no-reply>')
      // main went red: a one-line card in the project's chat, and the coordinator's reply after it
      engine.emit('news', project, 'main went red on GitHub at 1a2b3c4: Check failed (link).', 'red', { task: '', event: 'main-red' }, { red: 'main', text: 'went red: Check failed' })
      expect(src.chats.chat(project).messages.filter((m) => m.card?.red).map((m) => m.text)).toEqual(['main went red: Check failed'])
      expect(said.get(project)).toContain('Never <no-reply> to it.')
    } finally {
      src.agents.send = send
      src.places.modes = modes
      src.settings.set('home.forwardedNews', null)
    }
  })

  test("a coordinator that asked another space for a task hears that task's news once, and gets no card of its own", async () => {
    const ownedDir = mkdtempSync(join(tmpdir(), 'shep-news-owned-'))
    execSync('git init -q -b main', { cwd: ownedDir, shell: '/bin/sh' })
    const place = await src.places.add(ownedDir, 'newsowned')
    const originDir = mkdtempSync(join(tmpdir(), 'shep-news-origin-'))
    execSync('git init -q -b main', { cwd: originDir, shell: '/bin/sh' })
    const origin = await src.places.add(originDir, 'newsorigin')
    const requester = placeId.space(origin.name)
    const home = placeId.home()
    const project = placeId.space(place.name)
    const sent: { chat: string; text: string }[] = []
    const send = src.agents.send
    const record = src.agents.records[requester]
    const modes = { ...src.places.modes }
    src.agents.records[requester] = { key: requester, name: 'coordinator', kind: 'codex', logs: [], cwd: originDir, workspace: 'origin', started: 1 }
    src.agents.save()
    src.agents.send = (async (chat: string, text: string) => (sent.push({ chat, text }), { waiting: false })) as never
    const drain = () => (src as unknown as { drainRequestedNews(): Promise<void> }).drainRequestedNews()
    // the words of one piece of news, whichever other news (a task added, an agent's trouble) arrives meanwhile
    const toRequester = (words: string) => sent.filter((n) => n.chat === requester && n.text.includes(words))
    // forwarding to the home space is on for this test's "as they always did" premise
    src.settings.set('home.forwardedNews', 'on')
    try {
      // nothing another test left in the mailbox reaches this test's stub send
      rmSync(join(process.env.SHEPHERDR_HOME!, 'requested-news'), { recursive: true, force: true })
      for (const id of [requester, home, project]) delete src.places.modes[id]
      const asked = src.engine.add({ project: place.name, title: 'Asked elsewhere', by: 'test', requester })
      const cards = src.chats.chat(requester).messages.length
      src.engine.emit('news', project, `${asked.id} is ready to merge`, 'ready', { task: asked.id, event: 'ready' })
      await until(() => toRequester(`${asked.id} is ready to merge`).length > 0)
      expect(toRequester(`${asked.id} is ready to merge`)[0]!.text).toContain('You requested this task')
      // owner and main home still hear it, as they always did
      expect(sent.some((n) => n.chat === project && n.text.includes('is ready to merge'))).toBe(true)
      expect(sent.some((n) => n.chat === home && n.text.includes('is ready to merge'))).toBe(true)
      // its agent's terminal got the words; its chat got no card of its own
      expect(src.chats.chat(requester).messages).toHaveLength(cards)
      // replaying the mailbox does not say it twice
      await drain()
      expect(toRequester(`${asked.id} is ready to merge`)).toHaveLength(1)
      // a task asked for where it already lives is delivered to that space as it always was, never twice
      asked.requester = project
      src.engine.emit('news', project, `${asked.id} was merged`, 'done', { task: asked.id, event: 'merged' })
      await Bun.sleep(120)
      expect(toRequester(`${asked.id} was merged`)).toHaveLength(0)
      expect(sent.some((n) => n.chat === project && n.text.includes('was merged'))).toBe(true)
    } finally {
      src.agents.send = send
      if (record) src.agents.records[requester] = record
      else delete src.agents.records[requester]
      src.agents.save()
      src.places.modes = modes
      src.settings.set('home.forwardedNews', null)
    }
  })

  test('the command keeps only a known coordinator chat as the task\'s requester', async () => {
    const originDir = mkdtempSync(join(tmpdir(), 'shep-news-ask-'))
    // a repository with its base branch on it: adding a task checks it before the task is made
    execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: originDir, shell: '/bin/sh' })
    const origin = await src.places.add(originDir, 'newsask')
    const requester = placeId.space(origin.name)
    const record = src.agents.records[requester]
    src.agents.records[requester] = { key: requester, name: 'coordinator', kind: 'codex', logs: [], cwd: originDir, workspace: 'ask', started: 1 }
    src.agents.save()
    const add = src.engine.add
    const seen: { requester?: string }[] = []
    src.engine.add = ((o: Parameters<typeof add>[0]) => {
      seen.push(o)
      throw new Error('stop before an agent starts')
    }) as typeof add
    try {
      expect((await src.cli(['task', 'add', 'Anything', '--desc', 'x'], { chat: requester })).code).toBe(1)
      expect((await src.cli(['task', 'add', 'Anything', '--space', origin.name, '--desc', 'x'], { chat: 'invented' })).code).toBe(1)
      expect(seen[0]!.requester).toBe(requester)
      expect(seen[1]!.requester).toBeUndefined()
    } finally {
      src.engine.add = add
      if (record) src.agents.records[requester] = record
      else delete src.agents.records[requester]
      src.agents.save()
    }
  })

  test('a requested-news receipt outlives a restart: the same news is answered, not mailed again, and its stale queued copy goes', async () => {
    const chat = 'SHE-0/Agent'
    const cid = `requested-news:receipt-${Date.now()}`
    const item = { id: cid, cid, key: chat, text: 'SHE-1 is ready. You requested this task.', at: Date.now() }
    const agents = src.agents
    // the words went in, then the server stopped before its queued copy was taken out
    ;(agents as unknown as { went(o: typeof item): void }).went(item)
    agents.outbox.push(item)
    agents.save()
    const restarted = new Agents()
    try {
      expect(await restarted.send(chat, item.text, { cid })).toMatchObject({ waiting: false })
      // what waited is dropped before it could go in a second time
      await restarted.deliver(chat)
      expect(restarted.waiting(chat).some((o) => o.cid === cid)).toBe(false)
    } finally {
      restarted.stop()
      agents.outbox = agents.outbox.filter((o) => o !== item)
      agents.save()
    }
  })
})

describe('a task added on another machine', () => {
  test('the helper forwards its own options and the asking coordinator, and only a real coordinator counts', async () => {
    const peers = src.peers!
    const list = peers.list
    const ask = peers.fetch
    const chat = placeId.home()
    const record = src.agents.records[chat]
    src.agents.records[chat] = { key: chat, name: 'home', kind: 'codex', cwd: '/', workspace: 'home', logs: [], started: 1 }
    src.agents.save()
    const calls: { args: string[]; chat?: string }[] = []
    peers.list = (() => [{ rec: { machine: 'studio' }, snap: { places: [{ id: 'p:studio:gallery', name: 'Gallery', home: false }] } }]) as never
    peers.fetch = (async (_l: never, path: string, init: RequestInit) => {
      expect(path).toBe('/api/cli')
      calls.push(JSON.parse(String(init.body)))
      return Response.json({ code: 0, out: 'Added GAL-7: Gallery walls.' })
    }) as never
    try {
      const r = await src.cli(['task', 'add', 'Gallery walls', '--space', 'p:studio:gallery', '--desc', 'Full brief', '--later'], { chat })
      expect(r.code).toBe(0)
      expect(calls[0]!.args).toEqual(['task', 'add', 'Gallery walls', '--space', 'gallery', '--desc', 'Full brief', '--later'])
      expect(calls[0]!.chat).toBe(chat)
      // a name no coordinator record holds is no requester: none is forwarded
      await src.cli(['task', 'add', 'Nameless', '--space', 'p:studio:gallery'], { chat: placeId.space('gallery') })
      expect(calls[1]!.chat).toBeUndefined()
    } finally {
      peers.list = list
      peers.fetch = ask
      if (record) src.agents.records[chat] = record
      else delete src.agents.records[chat]
      src.agents.save()
    }
  })
})

describe("every machine's news reaches the main machine's home space", () => {
  test("another machine's needs-you, red main and health come over its worker's link in one line each; the space's coordinator has the whole", async () => {
    const { startApp } = await import('../server/app.ts')
    const { Emitter } = await import('../server/source.ts')
    // the other machine's worker: its app, its news as its LiveSource emits it
    const worker = Object.assign(new Emitter(), {
      kind: 'live',
      snapshot: () => ({ name: 'S', host: 'faraway', places: [{ id: 'p:faraway:shop', name: 'shop', machine: 'faraway', level: 1, status: 'need', mode: 'regular', chat: 'p:faraway:shop' }], machines: [{ id: 'm:faraway', machine: 'faraway', name: 'faraway', status: 'need' }], tasks: [{ id: 'FS-1', name: 'Colours', status: 'need', place: 'p:faraway:shop', age: '1m', state: '', on: '', created: '' }], automations: {}, asks: {}, settings: [], overrides: {}, user: 'u' }),
      chat: () => undefined,
      watch: () => {},
    })
    const app = startApp({ source: worker as never, dist: '/nonexistent', port: 0 })
    // news from before the main machine's link (its server restarting) waits for it
    worker.emit('news', { place: 'p:faraway:shop', line: 'FS-0 is ready to merge', kind: 'ready', about: { task: 'FS-0', event: 'ready' } })
    const home = placeId.home()
    const said: string[] = []
    const send = src.agents.send
    src.agents.send = (async (k: string, text: string) => (k === home && said.push(text), { waiting: false })) as never
    const alerts: { title: string; go: { place: string; task?: string }; task?: true }[] = []
    const off = src.on('alert', (a) => alerts.push(a))
    // forwarding to the home space is on for this test's premise
    src.settings.set('home.forwardedNews', 'on')
    try {
      const l = src.peers!.adopt('faraway', `http://127.0.0.1:${app.port}`)
      await until(() => l.ws?.readyState === WebSocket.OPEN)
      await until(() => said.length > 0)
      expect(said.shift()).toContain('faraway · shop: FS-0 is ready to merge.')
      worker.emit('news', { place: 'p:faraway:shop', line: 'FS-1 needs you: Which colour?', kind: 'need', about: { task: 'FS-1', event: 'needs-you' } })
      await until(() => said.length > 0)
      expect(said[0]).toContain('<news task="FS-1" event="needs-you">faraway · shop: FS-1 needs you: Which colour?.')
      expect(said[0]).toContain('Its own coordinator has the whole of it.')
      expect(said[0]).toContain('alert the human with shepherdr alert')
      // main red: only its first line, never the log under it
      worker.emit('news', { place: 'p:faraway:shop', line: 'main went red on GitHub at 1a2b3c4: Check failed (link).\nIts log ends:\n> boom', kind: 'red', about: { task: '', event: 'main-red' } })
      worker.emit('news', { place: 'p:faraway:~', line: "herdr isn't answering (since 10:00), so its agents can't hear anything", kind: 'health', about: { kind: 'herdr', what: 'over' } })
      // a task added: only while the main machine's home space is on Autopilot
      worker.emit('news', { place: 'p:faraway:shop', line: 'FS-2 was added: More', kind: 'added', about: { task: 'FS-2', event: 'added' } })
      await until(() => said.length >= 3)
      await Bun.sleep(100)
      expect(said.length).toBe(3)
      expect(said[1]).toContain('faraway · shop: main went red on GitHub at 1a2b3c4: Check failed (link).')
      expect(said[1]).not.toContain('boom')
      expect(said[2]).toContain('<health kind="herdr" what="over">Machine faraway: herdr isn')
      // its alert about that task opens on it, and buzzes while the task waits on you
      expect((await src.cli(['alert', 'FS-1 waits on a colour', '--task', 'FS-1'], { chat: home })).out.trim()).toBe('Alert sent.')
      expect(alerts.at(-1)).toMatchObject({ title: 'FS-1 waits on a colour', go: { place: 'p:faraway:shop', task: 'FS-1' }, task: true })
    } finally {
      off()
      src.agents.send = send
      src.settings.set('home.forwardedNews', null)
      app.stop(true)
    }
  })
  test("off, another machine's news is not forwarded to this home over its link either: health still comes, and on it comes once", async () => {
    const { startApp } = await import('../server/app.ts')
    const { Emitter } = await import('../server/source.ts')
    // the other machine's worker: its news as its LiveSource emits it
    const worker = Object.assign(new Emitter(), {
      kind: 'live',
      snapshot: () => ({ name: 'S', host: 'studio', places: [{ id: 'p:studio:shop', name: 'shop', machine: 'studio', level: 1, status: 'need', mode: 'regular', chat: 'p:studio:shop' }], machines: [{ id: 'm:studio', machine: 'studio', name: 'studio', status: 'need' }], tasks: [{ id: 'ST-1', name: 'Colours', status: 'need', place: 'p:studio:shop', age: '1m', state: '', on: '', created: '' }], automations: {}, asks: {}, settings: [], overrides: {}, user: 'u' }),
      chat: () => undefined,
      watch: () => {},
    })
    const app = startApp({ source: worker as never, dist: '/nonexistent', port: 0 })
    const home = placeId.home()
    const said: string[] = []
    const send = src.agents.send
    const record = src.agents.records[home]
    const modes = { ...src.places.modes }
    src.agents.records[home] = { key: home, name: 'home', kind: 'codex', logs: [], cwd: '/', workspace: 'home', started: 1 }
    src.agents.save()
    src.agents.send = (async (k: string, text: string) => (k === home && said.push(text), { waiting: false })) as never
    try {
      delete src.places.modes[home]
      expect(src.settings.forwardedNews()).toBe(false)
      const l = src.peers!.adopt('studio', `http://127.0.0.1:${app.port}`)
      await until(() => l.ws?.readyState === WebSocket.OPEN)
      // a task's news stops at the link, even one this home asked for; its machine's health still comes
      worker.emit('news', { place: 'p:studio:shop', line: 'ST-1 is ready to merge', kind: 'ready', about: { task: 'ST-1', event: 'ready' } })
      worker.emit('news', { place: 'p:studio:shop', line: 'ST-3 is ready to merge', kind: 'ready', about: { task: 'ST-3', event: 'ready', requester: home } })
      worker.emit('news', { place: 'p:studio:~', line: 'memory is 92% used', kind: 'health', about: { kind: 'memory', what: 'over' } })
      await until(() => said.length > 0)
      await Bun.sleep(150)
      expect(said).toHaveLength(1)
      expect(said[0]).toContain('memory is 92% used')
      // turned on, the news comes once, and the task this home asked for still keeps to its mailbox
      src.settings.set('home.forwardedNews', 'on')
      worker.emit('news', { place: 'p:studio:shop', line: 'ST-1 is ready to merge', kind: 'ready', about: { task: 'ST-1', event: 'ready' } })
      worker.emit('news', { place: 'p:studio:shop', line: 'ST-3 is ready to merge', kind: 'ready', about: { task: 'ST-3', event: 'ready', requester: home } })
      await until(() => said.some((t) => t.includes('ST-1 is ready to merge')))
      await Bun.sleep(150)
      expect(said.filter((t) => t.includes('ST-1 is ready to merge'))).toHaveLength(1)
      expect(said.filter((t) => t.includes('ST-3 is ready to merge'))).toHaveLength(0)
    } finally {
      src.agents.send = send
      if (record) src.agents.records[home] = record
      else delete src.agents.records[home]
      src.agents.save()
      src.places.modes = modes
      src.settings.set('home.forwardedNews', null)
      app.stop(true)
    }
  })
  test("a worker passes each piece of its machine's news on, for its link to carry to the main machine", () => {
    const got: { place: string; line: string; kind: string }[] = []
    const off = src.on('news', (n) => got.push(n))
    const send = src.agents.send
    src.agents.send = (async () => ({ waiting: false })) as never
    try {
      src.engine.emit('news', placeId.space('newsout'), 'NO-1 needs you: Signed out', 'need', { task: 'NO-1', event: 'needs-you' })
      expect(got).toEqual([{ place: placeId.space('newsout'), line: 'NO-1 needs you: Signed out', kind: 'need', about: { task: 'NO-1', event: 'needs-you' } } as never])
    } finally {
      off()
      src.agents.send = send
    }
  })
})

describe('Autopilot switch failures are truthful', () => {
  test('a home space cannot isolate, so Autopilot stays off with a reason and posts no card', async () => {
    const place = placeId.home(HOST)
    src.places.setMode(place, 'regular')
    const since = Date.now()
    const cards = () => src.chats.chat(place).messages.filter((m) => m.card?.mode && (m.at ?? 0) >= since)
    const result = (await src.act({ type: 'mode', place, mode: 'autopilot' })) as { error?: string }
    expect(result.error).toContain('repository space')
    expect(src.places.mode(place)).toBe('regular')
    expect(cards()).toEqual([])
    expect(await src.act({ type: 'mode', place, mode: 'copilot' as never })).toEqual({ ok: false, error: 'No such mode.' })
  })
})

describe("Autopilot's heartbeat", () => {
  const min = 60_000
  test('on its time rule, only while its coordinator is idle; the news its event rules name wakes it at once, the rest waits for it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shep-beat-'))
    execSync('git init -q -b main', { cwd: dir })
    const p = await src.places.add(dir, 'beat')
    const place = placeId.space(p.name)
    const sent: { k: string; text: string }[] = []
    const send = src.agents.send
    const status = src.agents.status
    const reachable = src.agents.reachable
    let st = 'working'
    src.agents.send = (async (k: string, text: string) => (sent.push({ k, text }), { waiting: false })) as typeof send
    src.agents.status = ((k: string) => (k === place ? st : 'gone')) as typeof status
    src.agents.reachable = true
    const beats = () => sent.filter((x) => x.k === place && x.text.includes('<heartbeat>'))
    // on a half hour: every 30 minutes runs on the clock's :00 and :30
    const t0 = Math.floor(Date.now() / (30 * min)) * 30 * min
    const run = src.pilots.begin(place, src.settings.pilot(p.name))
    run.state = 'on'
    // the heartbeat only wakes a run that is on; leaving Autopilot off around an edit keeps this fixture away from a real start
    const offFor = async (fn: () => Promise<void>) => {
      src.places.setMode(place, 'regular')
      run.state = 'stopped'
      try { await fn() } finally { src.places.setMode(place, 'autopilot'); run.state = 'on' }
    }
    try {
      src.places.setMode(place, 'autopilot')
      src.heartbeats.switched(place, true, t0)
      src.heartbeat(t0 + 29 * min)
      expect(beats()).toEqual([])
      // due, but busy: it waits for the turn to end
      src.heartbeat(t0 + 31 * min)
      expect(beats()).toEqual([])
      // all news (the default) wakes the coordinator at once, merged news too: none waits for the heartbeat
      src.engine.emit('news', place, 'BE-1 was added: Fix it', 'added', { task: 'BE-1', event: 'added' })
      src.engine.emit('news', place, 'BE-2 needs you: a question', 'need', { task: 'BE-2', event: 'needs-you' })
      src.engine.emit('news', place, 'BE-3 is merged', 'done', { task: 'BE-3', event: 'merged' })
      expect(sent.filter((x) => x.k === place).map((x) => x.text)).toEqual([
        expect.stringContaining('<news task="BE-1" event="added">BE-1 was added'),
        expect.stringContaining('<news task="BE-2" event="needs-you">BE-2 needs you'),
        expect.stringContaining('<news task="BE-3" event="merged">BE-3 is merged'),
      ])
      // only what needs you wakes it: other news waits for the next heartbeat
      expect(src.settings.set('heartbeat.on', 'needs-you', { space: p.name }).ok).toBe(true)
      src.engine.emit('news', place, 'BE-4 is ready to merge', 'ready', { task: 'BE-4', event: 'ready' })
      expect(sent.filter((x) => x.k === place).some((x) => x.text.includes('BE-4'))).toBe(false)
      st = 'idle'
      src.heartbeat(t0 + 32 * min)
      expect(beats()).toHaveLength(1)
      const beat = beats()[0].text
      expect(beat).toStartWith('<shepherdr><heartbeat>Heartbeat. Go through your HEARTBEAT.md: ')
      expect(beat).toContain('Your HEARTBEAT.md:\n# Heartbeat')
      expect(beat).not.toContain('BE-1')
      expect(beat).toContain('News since the last heartbeat')
      expect(beat).toContain('- BE-4 is ready to merge')
      src.settings.set('heartbeat.on', null, { space: p.name })
      expect(beat).toContain('<no-reply>heartbeat: nothing to do</no-reply>')
      // the quiet marker the coordinator answers with shows nothing in the chat
      expect((await src.cli(['heartbeat'], { chat: place })).out).toMatch(/heartbeat: Every 30 minutes \(.+\); last .+; next .+ once idle\. Wakes at once on: all news\./)
      // read and changed with the command, from any machine: the checklist itself, never its path
      expect((await src.cli(['heartbeat'], { chat: place })).out).toContain('HEARTBEAT.md:\n# Heartbeat')
      expect((await src.cli(['heartbeat', 'set'], { chat: place })).out).toContain('on stdin')
      await offFor(async () => {
        expect((await src.cli(['heartbeat', 'set', p.name], { stdin: '- Check the ROM builds\n' })).out).toContain('is saved')
      })
      const shown = (await src.cli(['heartbeat', p.name], {})).out
      expect(shown).toContain('HEARTBEAT.md:\n- Check the ROM builds')
      expect(shown).not.toContain(heartbeatFile(place))
      const show = (await src.cli(['show'], { chat: place })).out
      expect(show).toContain('Heartbeat on Autopilot: Every 30 minutes (')
      expect(show).toContain("news that wakes it at once: all news, the rest waits for the heartbeat. Each brings the place's HEARTBEAT.md")
      // once given, the next is the rule's next run
      src.heartbeat(t0 + 40 * min)
      expect(beats()).toHaveLength(1)
      src.heartbeat(t0 + 62 * min)
      expect(beats()).toHaveLength(2)
      // an empty HEARTBEAT.md, edited in Settings: no heartbeat
      await offFor(async () => {
        expect(await src.act({ type: 'setting', key: 'heartbeat.md', value: '', place })).toEqual({ ok: true })
      })
      expect(src.snapshot().settings.find((x) => x.level === place && x.name === 'Autopilot')!.rows.find((r) => r.key === 'heartbeat.md')).toMatchObject({ value: '', doc: true })
      src.heartbeat(t0 + 93 * min)
      expect(beats()).toHaveLength(2)
      // off Autopilot: no heartbeat however long it waits
      src.places.setMode(place, 'regular')
      run.state = 'stopped'
      src.heartbeats.switched(place, false)
      await src.act({ type: 'setting', key: 'heartbeat.md', value: '- check things', place })
      src.heartbeat(t0 + 300 * min)
      expect(beats()).toHaveLength(2)
    } finally {
      src.agents.send = send
      src.agents.status = status
      src.agents.reachable = reachable
    }
  })
  test('the quiet marker shows nothing in the chat', async () => {
    const { agentLines } = await import('../server/live/chatlines.ts')
    expect(agentLines('<no-reply>heartbeat: nothing to do</no-reply>').text).toBe('')
  })
})

describe('automations add tasks with fresh agents', () => {
  test('on a time rule and on an event, each run a new task from its template; paused, run now, edited, removed', async () => {
    const { t, place } = await workedTask('autos')
    const name = src.places.space(place)!.name
    const tasks = () => src.engine.tasks.filter((x) => x.project === place && x.by.startsWith('the automation'))
    const add = await src.cli(['automation', 'add', 'Nightly', '--task', 'Bump deps', '--brief', 'Bump and test.', '--when', 'FREQ=MINUTELY;INTERVAL=5', '--agent', 'codex'], { chat: place })
    expect(add.out).toMatch(/^Automation “Nightly” is on: Every 5 minutes \(.+\); next .+ \[--when "DTSTART:20260101T000000 RRULE:FREQ=MINUTELY;INTERVAL=5"\]\. It adds the task “Bump deps” to autos, with a fresh agent/)
    // its first run is the rule's first after it was made: as if made six minutes ago
    src.automations.find(place, 'Nightly')!.since = Date.now() - 6 * 60_000
    ;(src as unknown as { runSchedules(): void }).runSchedules()
    expect(tasks().map((x) => [x.title, x.by, x.agent?.kind])).toEqual([['Bump deps', 'the automation “Nightly”', 'codex']])
    expect(tasks()[0].desc).toStartWith('Bump and test.')
    // the next run is five minutes after the last
    ;(src as unknown as { runSchedules(): void }).runSchedules()
    expect(tasks()).toHaveLength(1)
    expect(src.snapshot().automations[place][0]).toMatchObject({ name: 'Nightly', when: expect.stringMatching(/^Every 5 minutes \(/), what: 'Bump deps', on: true, next: expect.any(Array), runs: [{ task: tasks()[0].id }] })
    // an event: a task merged adds one; a task an automation added sets off no 'added' automation
    await src.cli(['automation', 'add', 'Notes', '--task', 'Write notes', '--on', 'merged'], { chat: place })
    await src.cli(['automation', 'add', 'Echo', '--task', 'Echo', '--on', 'added'], { chat: place })
    await src.cli(['merge', t.id], {})
    await until(() => tasks().some((x) => x.title === 'Write notes'))
    expect(tasks().filter((x) => x.title === 'Echo')).toHaveLength(0)
    // from the screen: paused, run now, removed; changed only by the command
    expect(await src.act({ type: 'automation', place, op: 'pause', name: 'Nightly' })).toEqual({ ok: true })
    expect(src.automations.dueNow(src.settings.zone(), Date.now() + 3_600_000).map((a) => a.name)).not.toContain('Nightly')
    expect(await src.act({ type: 'automation', place, op: 'run', name: 'Nightly' })).toEqual({ ok: true })
    expect(tasks().filter((x) => x.title === 'Bump deps')).toHaveLength(2)
    await src.cli(['automation', 'edit', 'Nightly', '--when', 'FREQ=DAILY;BYHOUR=3;BYMINUTE=0', '--task', 'Bump all deps', '--brief', ''], { chat: place })
    expect(src.automations.find(place, 'Nightly')).toMatchObject({ trigger: { time: 'DTSTART:20260101T000000 RRULE:FREQ=DAILY;BYHOUR=3;BYMINUTE=0' }, task: { title: 'Bump all deps', agent: { kind: 'codex' } }, on: false })
    expect(src.automations.find(place, 'Nightly')!.task.desc).toBeUndefined()
    expect((await src.cli(['automation', 'add', 'Bad', '--task', 'x', '--when', 'sometimes'], { chat: place })).out).toContain("Can't read the time rule")
    // the old flags are gone
    expect((await src.cli(['automation', 'add', 'Old', '--task', 'x', '--schedule', 'daily 9:00'], { chat: place })).out).toContain('takes no --schedule')
    // the screen adds or changes none
    expect(await src.act({ type: 'automation', place, op: 'save', name: 'Nightly' } as never)).toMatchObject({ ok: false })
    expect(await src.act({ type: 'automation', place, op: 'remove', name: 'Echo' })).toEqual({ ok: true })
    expect((await src.cli(['automation', 'list', '--space', name], {})).out).toMatch(/Nightly · Every day at 3:00 \(.+\) \[--when "DTSTART:20260101T000000 RRULE:FREQ=DAILY;BYHOUR=3;BYMINUTE=0"\] · adds “Bump all deps” \(codex\) · autos · paused · last ran/)
    // the old kinds are gone
    expect((await src.cli(['automation', 'add', 'Ask', '--ask', 'What waits?', '--when', 'FREQ=DAILY'], { chat: place })).out).toContain('takes no --ask')
  })
})

describe('adding a space from the sidebar', () => {
  const home = mkdtempSync(join(tmpdir(), 'shep-home-'))
  const realHome = process.env.HOME
  beforeAll(() => {
    process.env.HOME = home
  })
  afterAll(() => {
    process.env.HOME = realHome
  })

  test('on this machine: a new folder becomes a repo and a space, like shepherdr space add', async () => {
    const r = await src.addSpace({ machine: HOST, path: '~/dev/fresh', name: 'fresh-app', create: true })
    expect(r.place).toBe(placeId.space('fresh-app'))
    expect(src.places.byName('fresh-app')?.path).toEndWith('/dev/fresh')
    expect(src.snapshot().places.some((p) => p.id === r.place)).toBe(true)
    const f = await src.folders(HOST, '~/dev')
    expect(f.entries).toEqual([{ name: 'fresh', path: '~/dev/fresh', repo: true, added: true }])
  })
  test('a folder that is not a repo is not added without create; nothing outside home either', async () => {
    mkdirSync(join(home, 'plain'))
    await expect(src.addSpace({ machine: HOST, path: '~/plain' })).rejects.toThrow('not a git repository')
    await expect(src.addSpace({ machine: HOST, path: '/etc', create: true })).rejects.toThrow('Only folders in your home')
    await expect(src.addSpace({ machine: HOST, path: '~/plain', name: 'a/b', create: true })).rejects.toThrow()
  })
  test('another machine: folders and adding pass through to its copy; one unknown or out of reach says so', async () => {
    const got: { path: string; body?: unknown }[] = []
    const far = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const u = new URL(req.url)
        got.push({ path: u.pathname + u.search, body: req.method === 'POST' ? await req.json() : undefined })
        if (u.pathname === '/api/snapshot') return Response.json({ name: 'S', host: 'far', places: [{ id: 'p:far:~', name: 'home', machine: 'far', home: true, level: 1, status: 'idle', mode: 'manual', chat: 'p:far:~' }], machines: [{ id: 'm:far', machine: 'far', name: 'far', status: 'idle' }], tasks: [], automations: {}, asks: {}, settings: [], overrides: {}, user: 'u' })
        if (u.pathname === '/api/folders') return Response.json({ path: u.searchParams.get('path'), exists: true, dir: true, repo: null, entries: [] })
        if (u.pathname === '/api/spaces') return Response.json({ error: 'Another space on far has that name.' }, { status: 500 })
        return new Response('no', { status: 404 })
      },
    })
    try {
      src.peers!.adopt('far', `http://127.0.0.1:${far.port}`)
      for (let i = 0; i < 50 && !src.peers!.list().find((l) => l.rec.machine === 'far')?.reachable; i++) await new Promise((r) => setTimeout(r, 20))
      // an older helper there still says Manual: read as regular
      expect(src.snapshot().places.find((p) => p.id === 'p:far:~')?.mode).toBe('regular')
      expect(src.snapshot().machines.find((m) => m.id === 'm:far')?.status).toBe('idle')
      expect((await src.folders('far', '~/dev')).path).toBe('~/dev')
      expect(got.some((g) => g.path === `/api/folders?machine=far&path=${encodeURIComponent('~/dev')}`)).toBe(true)
      await expect(src.addSpace({ machine: 'far', path: '~/x', name: 'x' })).rejects.toThrow('Another space on far has that name.')
      expect(got.find((g) => g.path === '/api/spaces')?.body).toEqual({ machine: 'far', path: '~/x', name: 'x' })
      await expect(src.folders('nowhere', '~')).rejects.toThrow('No machine called nowhere')
    } finally {
      far.stop(true)
    }
  })
})

describe("a space's browser, and the coordinator that drives it", () => {
  test('a regular space’s browser answers to its coordinator; Autopilot, and another machine’s space here, to nobody', async () => {
    const { place } = await workedTask('driven')
    const session = spaceSession(place)
    expect(session).toStartWith('space_')
    // a regular coordinator is the one that drives its space's browser: the notice goes to its own chat, never a task's
    expect(src.browserChat(session)).toBe(place)
    expect(src.browserChat('SHE-9')).toBe('SHE-9/Agent')
    try {
      // Autopilot keeps the access it had: no browser of its space's, and nobody to hand it back to
      src.places.setMode(place, 'autopilot')
      expect(src.browserChat(session)).toBeUndefined()
    } finally {
      src.places.setMode(place, 'regular')
    }
    // another machine's space is that machine's to answer for: no chat here is its owner
    expect(src.browserChat(spaceSession('p:studio:gallery'))).toBeUndefined()
    // and a session nobody knows (a made-up name) is no task's agent either
    expect(src.browserChat('space_nobody~nothing')).toBeUndefined()
  })

  test("another machine's space browser: asked of that machine, never opened here (a fixture, not a real peer run)", async () => {
    const asked: string[] = []
    const fromPanel: string[] = []
    const far = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, s) {
        const u = new URL(req.url)
        asked.push(u.pathname + u.search)
        if (u.pathname === '/api/snapshot')
          return Response.json({
            name: 'Far',
            host: 'peerdrv',
            places: [{ id: 'p:peerdrv:gallery', name: 'gallery', machine: 'peerdrv', level: 2, status: 'idle', mode: 'regular', chat: 'p:peerdrv:gallery' }],
            machines: [{ id: 'm:peerdrv', machine: 'peerdrv', name: 'peerdrv', status: 'idle' }],
            tasks: [],
            automations: {},
            asks: {},
            settings: [],
            overrides: {},
            user: 'u',
          })
        if (u.pathname === '/api/browser') return s.upgrade(req) ? undefined : new Response('no', { status: 400 })
        return new Response('no', { status: 404 })
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ type: 'state', who: 'coordinator', driver: 'agent', url: 'http://127.0.0.1:5173/', title: 'Gallery', connected: true, viewport: { w: 1280, h: 720 } }))
        },
        message(_, raw) {
          fromPanel.push(String(raw))
        },
      },
    })
    try {
      src.peers!.adopt('peerdrv', `http://127.0.0.1:${far.port}`)
      await until(() => !!src.peers!.list().find((l) => l.rec.machine === 'peerdrv')?.reachable)
      const sent: string[] = []
      const out = { sent, closed: false, send(d: string) { sent.push(d) }, close() { this.closed = true } }
      const bridge = src.browserSpace('p:peerdrv:gallery', out)
      await until(() => sent.length > 0)
      // that machine's own server answers, with its own browser for the space (and its own coordinator driving it)
      expect(asked).toContain(`/api/browser?space=${encodeURIComponent('p:peerdrv:gallery')}`)
      expect(JSON.parse(sent[0])).toMatchObject({ type: 'state', who: 'coordinator', driver: 'agent' })
      // your input and take-over go over the link to it
      bridge.message(JSON.stringify({ type: 'take' }))
      await until(() => fromPanel.includes(JSON.stringify({ type: 'take' })))
      bridge.end()
      await until(() => out.closed)
    } finally {
      far.stop(true)
    }
  })
})

describe('removing a space', () => {
  test('the command and the sidebar forget it, its folder stays; not while one of its tasks works; added again, its tasks come back', async () => {
    const { t, dir, place } = await workedTask('forgotten')
    const statusOf = src.engine.statusOf.bind(src.engine)
    src.engine.statusOf = (x) => (x.id === t.id ? 'work' : statusOf(x))
    try {
      const busy = await src.cli(['space', 'remove', 'forgotten'], {})
      expect(busy.code).toBe(1)
      expect(busy.out).toContain(`${t.id} is still working: pause or finish it first.`)
      expect(await src.act({ type: 'space-remove', place })).toEqual({ ok: false, error: `${t.id} is still working: pause or finish it first.` })
    } finally {
      src.engine.statusOf = statusOf
    }
    expect(src.places.byName('forgotten')).toBeDefined()
    expect(await src.act({ type: 'space-remove', place })).toEqual({ ok: true })
    expect(src.places.byName('forgotten')).toBeUndefined()
    expect(existsSync(join(dir, 'README.md'))).toBe(true)
    expect(src.snapshot().places.some((p) => p.id === place)).toBe(false)
    expect(src.snapshot().tasks.some((x) => x.id === t.id)).toBe(false)
    expect(await src.act({ type: 'space-remove', place })).toEqual({ ok: false, error: 'That space is gone already.' })
    expect((await src.cli(['space', 'remove', 'forgotten'], {})).out).toContain('No space called forgotten')
    expect((await src.cli(['space', 'remove'], {})).out).toContain('shepherdr space remove <name>')
    // added again (project, from before spaces, still works): its task is back
    await src.cli(['project', 'add', dir, '--name', 'forgotten'], {})
    expect(src.snapshot().tasks.some((x) => x.id === t.id)).toBe(true)
    const r = await src.cli(['space', 'remove', 'forgotten'], {})
    expect(r.code).toBe(0)
    expect(r.out.trim()).toBe(`Removed forgotten from Shepherdr; ${dir} and its code stay on disk. shepherdr space add ${dir} --name forgotten brings it back with its open tasks and chat.`)
  })
  test("the home space can be renamed, never removed: by the sidebar or the command", async () => {
    const home = placeId.home()
    const says = `home is ${NAME}'s home space: it can be renamed, not removed.`
    expect(await src.act({ type: 'space-remove', place: home })).toEqual({ ok: false, error: says })
    const r = await src.cli(['space', 'remove', 'home'], {})
    expect(r.code).toBe(1)
    expect(r.out).toContain(says)
    expect(src.snapshot().places.find((p) => p.id === home)).toMatchObject({ home: true, name: 'home' })
  })
  test('shepherdr space add refuses a name another space has, or one that breaks the rules', async () => {
    const repo = () => {
      const dir = mkdtempSync(join(tmpdir(), 'shep-src-taken-'))
      execSync('git init -q -b main', { cwd: dir })
      return dir
    }
    await src.places.add(repo(), 'taken')
    const before = src.places.spaces.length
    for (const name of ['taken', 'home']) {
      const r = await src.cli(['space', 'add', repo(), '--name', name], {})
      expect(r.code).toBe(1)
      expect(r.out).toContain('Another space on this machine has that name.')
    }
    const bad = await src.cli(['space', 'add', repo(), '--name', 'My App'], {})
    expect(bad.code).toBe(1)
    expect(bad.out).toContain('Lowercase only.')
    expect(src.places.spaces.length).toBe(before)
  })
})

describe('the order of places', () => {
  test('A to Z until dragged; the order is kept on disk, and a new space slots in A to Z', async () => {
    const add = async (name: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'shep-src-order-'))
      execSync('git init -q -b main', { cwd: dir })
      await src.places.add(dir, name)
    }
    await add('order-zed')
    await add('order-alpha')
    const mine = () => src.snapshot().places.filter((p) => p.name.startsWith('order-')).map((p) => p.name)
    expect(mine()).toEqual(['order-alpha', 'order-zed'])
    const machine = placeId.machine()
    const ids = src.snapshot().places.filter((p) => !p.home && p.machine === HOST).map((p) => p.id)
    const dragged = [placeId.space('order-zed'), ...ids.filter((id) => id !== placeId.space('order-zed'))]
    expect(await src.act({ type: 'order', under: machine, ids: dragged })).toEqual({ ok: true })
    expect(mine()).toEqual(['order-zed', 'order-alpha'])
    // the machine's home space is always first, then its spaces in their order
    const places = src.snapshot().places
    expect(places.find((p) => p.machine === HOST)?.id).toBe(placeId.home())
    expect(places.findIndex((p) => p.name === 'order-zed')).toBe(places.findIndex((p) => p.id === placeId.home()) + 1)
    expect(new Places().order[machine]).toEqual(dragged)
    await add('order-beta')
    expect(mine()).toEqual(['order-zed', 'order-alpha', 'order-beta'])
    expect(await src.act({ type: 'order', under: machine, ids: 'nope' } as never)).toEqual({ ok: false, error: 'No order to keep.' })
  })
})

describe('renaming places', () => {
  test("only the name that shows changes, kept on disk; its id, folder and task key stay; a space's name follows the rules", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shep-src-rename-'))
    execSync('git init -q -b main', { cwd: dir })
    const p = await src.places.add(dir, 'rename-me')
    const id = placeId.space('rename-me')
    const home = placeId.home()
    const machine = placeId.machine()
    const named = (x: string) => src.snapshot().places.find((y) => y.id === x)?.name
    // a space's name, as Slack's channels: lowercase, no spaces
    expect(await src.act({ type: 'rename', id, name: '  My   App ' })).toEqual({ ok: false, error: 'Lowercase only.' })
    expect(await src.act({ type: 'rename', id, name: 'my app' })).toEqual({ ok: false, error: 'No spaces: use - or _.' })
    expect(await src.act({ type: 'rename', id, name: 'my-app' })).toEqual({ ok: true })
    expect(named(id)).toBe('my-app')
    expect(src.chatName(id)).toBe('my-app')
    expect([p.name, p.path, src.places.space(id)?.key]).toEqual(['rename-me', dir, p.key])
    expect(new Places().names[id]).toBe('my-app')
    // the command too
    expect((await src.cli(['space', 'rename', 'my-app', 'Bad Name'], {})).code).toBe(1)
    expect((await src.cli(['space', 'rename', 'my-app', 'good_name'], {})).out).toContain('my-app is called good_name now.')
    expect(named(id)).toBe('good_name')
    // a machine's name is free text
    expect(await src.act({ type: 'rename', id: machine, name: 'Home box' })).toEqual({ ok: true })
    expect(src.snapshot().machines.find((m) => m.id === machine)).toMatchObject({ name: 'Home box', machine: HOST })
    // and its emoji, as a Slack section's: one emoji, kept on disk; '' takes it away, none leaves it; a space takes none
    expect(await src.act({ type: 'rename', id: machine, name: 'Home box', emoji: '🏠' })).toEqual({ ok: true })
    expect(src.snapshot().machines.find((m) => m.id === machine)?.emoji).toBe('🏠')
    expect(new Places().emojis[machine]).toBe('🏠')
    expect(await src.act({ type: 'rename', id: machine, name: 'Home box' })).toEqual({ ok: true })
    expect(src.snapshot().machines.find((m) => m.id === machine)?.emoji).toBe('🏠')
    for (const bad of ['hi', '🏠🚀', 'x🏠'])
      expect(await src.act({ type: 'rename', id: machine, name: 'Home box', emoji: bad })).toEqual({ ok: false, error: 'Only a machine takes an emoji, one at a time.' })
    expect(await src.act({ type: 'rename', id, name: 'my-app', emoji: '🚀' })).toEqual({ ok: false, error: 'Only a machine takes an emoji, one at a time.' })
    expect(await src.act({ type: 'rename', id: machine, name: 'Home box', emoji: '👍🏽' })).toEqual({ ok: true })
    expect(await src.act({ type: 'rename', id: machine, name: 'Home box', emoji: '' })).toEqual({ ok: true })
    expect(src.snapshot().machines.find((m) => m.id === machine)?.emoji).toBeUndefined()
    expect(new Places().emojis).toEqual({})
    // the home space can be renamed; another space on the machine can't take its name
    expect(await src.act({ type: 'rename', id, name: 'home' })).toEqual({ ok: false, error: 'Another space on this machine has that name.' })
    expect(await src.act({ type: 'rename', id: home, name: 'base' })).toEqual({ ok: true })
    expect(named(home)).toBe('base')
    expect(await src.act({ type: 'rename', id: 'all', name: 'Everything' })).toEqual({ ok: false, error: 'Nothing to rename.' })
    expect(await src.act({ type: 'rename', id, name: 'x'.repeat(81) })).toEqual({ ok: false, error: 'A name fits 80 characters.' })
    // empty: its own name again
    expect(await src.act({ type: 'rename', id, name: '' })).toEqual({ ok: true })
    expect(await src.act({ type: 'rename', id: home, name: '' })).toEqual({ ok: true })
    expect(await src.act({ type: 'rename', id: machine, name: '' })).toEqual({ ok: true })
    expect(named(id)).toBe('rename-me')
    expect(named(home)).toBe('home')
    expect(new Places().names).toEqual({})
  })
})

describe('artifacts from the command', () => {
  const files = mkdtempSync(join(tmpdir(), 'shep-src-art-'))
  writeFileSync(join(files, 'board.html'), '<h1>Board</h1>')
  writeFileSync(join(files, 'data.json'), '{"n":2}')
  const ok = async () => ({ errors: [], warnings: [], skipped: 'no browser in the test' })

  test('made in a task chat: a card there, kept in its project; an update is a new version, data alone keeps the page', async () => {
    src.checker = ok
    const { t, place } = await workedTask('arts')
    const chat = `${t.id}/Agent`
    const r = await src.cli(['artifact', 'new', 'board.html', '--title', 'Weekly board'], { chat, cwd: files })
    expect(r.code).toBe(0)
    expect(r.out).toContain('No pictures: no browser in the test')
    const id = r.out.match(/artifact (\w+) “Weekly board” v1/)![1]
    expect(src.snapshot().artifacts.find((a) => a.id === id)).toMatchObject({ title: 'Weekly board', place, v: 1, by: `${t.id} agent`, keeper: `${t.id} agent` })
    expect(src.chats.chat(chat).messages.find((m) => m.artifact?.id === id)?.artifact).toEqual({ id, v: 1 })
    // its coordinator brings new numbers: v2, the same page, a card in the coordinator's chat
    const u = await src.cli(['artifact', 'update', id, '--data', 'data.json', '--note', 'fresh'], { chat: place, cwd: files })
    expect(u.out).toContain(`${id} “Weekly board” is v2 (same page, new data)`)
    expect(await src.artifact(id)).toEqual({ html: '<h1>Board</h1>', data: { n: 2 }, sent: undefined })
    expect(src.chats.chat(place).messages.find((m) => m.artifact?.id === id)?.artifact).toEqual({ id, v: 2 })
    expect((await src.cli(['artifact', 'show', id], {})).out).toContain(`v2  now  arts  (data only)  fresh`)
    expect((await src.cli(['artifact', 'list'], {})).out).toContain(`${id}  v2  Weekly board  · arts`)
  })

  test('its card is a message of its own after the words it came with; a reaction or reply to it names it, and reads back on it', async () => {
    src.checker = ok
    const { t } = await workedTask('artre')
    const chat = `${t.id}/Agent`
    const id = (await src.cli(['artifact', 'new', 'board.html', '--title', 'Weekly board'], { chat, cwd: files })).out.match(/artifact (\w+)/)![1]
    const ev = (src.chats as unknown as { events: Map<string, unknown[]> }).events
    const log = (e: object) => ev.set(chat, [...(ev.get(chat) ?? []), { at: Date.now(), ...e }])
    // the agent's words of that turn come after it, and the card shows under them
    log({ kind: 'agent', id: 'w1', text: 'Here is the board.' })
    const msgs = () => src.chats.chat(chat).messages
    const at = msgs().findIndex((m) => m.id === 'w1')
    expect(msgs()[at]).not.toHaveProperty('artifact')
    const card = msgs()[at + 1]
    expect(card).toMatchObject({ who: 'agent', artifact: { id, v: 1 } })
    const sent: string[] = []
    const send = src.agents.send
    src.agents.send = (async (_k: string, text: string) => (sent.push(text), { waiting: false })) as typeof send
    try {
      expect(await src.act({ type: 'react', chat, message: card.id, emoji: '👍' })).toEqual({})
      await src.act({ type: 'send', chat, text: 'Bars in blue', reply: card.id })
    } finally {
      src.agents.send = send
    }
    expect(sent).toEqual([
      `<reaction from="${src.user}" emoji="👍" title="Weekly board" artifact="${id}" version="1"/>`,
      `<reply from="${src.user}" to="Weekly board · v1" artifact="${id}">Bars in blue</reply>`,
    ])
    log({ kind: 'user', id: 'u1', text: sent[0] })
    log({ kind: 'user', id: 'u2', text: sent[1] })
    expect(msgs().find((m) => m.id === card.id)?.reactions).toEqual([{ emoji: '👍', by: 'me' }])
    expect(msgs().find((m) => m.id === 'w1')?.reactions).toBeUndefined()
    expect(msgs().find((m) => m.id === 'u2')).toMatchObject({ text: 'Bars in blue', reply: { id: card.id, who: 'agent', text: 'Weekly board · v1', artifact: true } })
    // taken back
    log({ kind: 'user', id: 'u3', text: sent[0].replace('<reaction ', '<reaction-removed ') })
    expect(msgs().find((m) => m.id === card.id)?.reactions ?? []).toEqual([])
  })

  test('a page whose scripts break or that reaches for the network is refused, with what broke', async () => {
    src.checker = ok
    const id = (await src.cli(['artifact', 'new', 'board.html', '--title', 'Fine'], { cwd: files })).out.match(/artifact (\w+)/)![1]
    src.checker = async () => ({ errors: ['script error: x is not defined', 'blocked: https://cdn.example/x.js (artifacts load nothing: put it inline)'], warnings: [], shots: { light: '/p.png', dark: '/p-dark.png' } })
    const bad = await src.cli(['artifact', 'update', id, 'board.html'], { cwd: files })
    expect(bad.code).toBe(1)
    expect(bad.out).toContain('Not updated')
    expect(bad.out).toContain('- script error: x is not defined')
    expect(bad.out).toContain('/p.png')
    expect(src.artifacts.get(id)!.versions.length).toBe(1)
    src.checker = ok
  })

  test('its keeper: the agent that made it while its task is open, the coordinator once that task is merged', async () => {
    src.checker = ok
    const { t, place } = await workedTask('kept')
    const id = (await src.cli(['artifact', 'new', 'board.html', '--title', 'Kept'], { chat: `${t.id}/Agent`, cwd: files })).out.match(/artifact (\w+)/)![1]
    expect(src.snapshot().artifacts.find((a) => a.id === id)!.keeper).toBe(`${t.id} agent`)
    await src.cli(['merge', t.id], {})
    expect(src.snapshot().artifacts.find((a) => a.id === id)!.keeper).toBe('kept')
  })

  test('render and preview are gone and say what replaced them', async () => {
    for (const c of ['render', 'preview']) {
      const r = await src.cli([c, 'board.html'], { cwd: files })
      expect(r.code).toBe(1)
      expect(r.out).toContain('shepherdr artifact new')
    }
  })
})

describe("another machine's artifacts", () => {
  test('listed, shown, pictured and acted on through the main machine, by their place', async () => {
    const got: { path: string; body?: unknown }[] = []
    const art = { id: 'farx', title: 'Far board', place: 'p:far2:proj', at: 1, v: 2, when: '1m', by: 'proj', keeper: 'proj', versions: [] }
    const far = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const u = new URL(req.url)
        got.push({ path: u.pathname + u.search, body: req.method === 'POST' ? await req.json() : undefined })
        if (u.pathname === '/api/snapshot')
          return Response.json({ name: 'S', host: 'far2', places: [{ id: 'p:far2:~', name: 'home', machine: 'far2', home: true, level: 1, status: 'idle', mode: 'manual', chat: 'p:far2:~' }], machines: [{ id: 'm:far2', machine: 'far2', name: 'far2', status: 'idle' }], tasks: [], automations: {}, artifacts: [art], asks: {}, settings: [], user: 'u' })
        if (u.pathname === '/api/artifacts/farx/raw') return Response.json({ html: `<p>far v${u.searchParams.get('v')}</p>`, data: { n: 1 } })
        if (u.pathname === '/api/artifacts/farx/thumb') return new Response('png', { headers: { 'content-type': 'image/png' } })
        if (u.pathname === '/api/action') return Response.json({ to: 'proj' })
        return new Response('no', { status: 404 })
      },
    })
    try {
      src.peers!.adopt('far2', `http://127.0.0.1:${far.port}`)
      for (let i = 0; i < 50 && !src.peers!.list().find((l) => l.rec.machine === 'far2')?.snap; i++) await new Promise((r) => setTimeout(r, 20))
      expect(src.snapshot().artifacts.find((a) => a.id === 'farx')).toMatchObject({ title: 'Far board', place: 'p:far2:proj' })
      expect(await src.artifact('farx', 2)).toEqual({ html: '<p>far v2</p>', data: { n: 1 } })
      expect(await (await src.artifactThumb('farx', true))!.text()).toBe('png')
      expect(got.some((g) => g.path === '/api/artifacts/farx/thumb?dark=1')).toBe(true)
      const a = { type: 'artifact-send' as const, place: 'p:far2:proj', artifact: 'farx', v: 2, text: 'Colour: Grey' }
      expect(await src.act(a)).toEqual({ to: 'proj' })
      expect(got.find((g) => g.path === '/api/action')?.body).toEqual(a)
      // one this machine doesn't know at all is nowhere
      expect(await src.artifact('nope')).toBeUndefined()
    } finally {
      far.stop(true)
    }
  })
})

describe("a task row's menu, and pin from the command", () => {
  test('pin and unpin: coordinators only, said plainly, shown in task list', async () => {
    const { t } = await workedTask('pins')
    expect((await src.cli(['task', 'pin', t.id], { chat: `${t.id}/Agent` })).code).toBe(1)
    expect((await src.cli(['task', 'pin', t.id], {})).out).toContain(`Pinned ${t.id}`)
    expect((await src.cli(['task', 'list'], {})).out).toContain('(pinned)')
    expect(JSON.parse((await src.cli(['task', 'list', '--json'], {})).out).find((x: { id: string }) => x.id === t.id).pinned).toBeNumber()
    await src.cli(['task', 'unpin', t.id], {})
    expect((await src.cli(['task', 'unpin', t.id], {})).out).toContain(`${t.id} isn't pinned.`)
    expect(await src.act({ type: 'pin', chat: `${t.id}/Agent`, on: true })).toMatchObject({ ok: true })
    expect(t.pinned).toBeNumber()
  })

  test('Mark done and Delete say what work stays unmerged, in words without paths, until forced', async () => {
    const { t } = await workedTask('rowmenu')
    expect(await src.act({ type: 'close', chat: `${t.id}/Agent` })).toEqual({ ok: false, held: [`work on ${t.branch} that main lacks`] })
    expect(await src.act({ type: 'delete', chat: `${t.id}/Agent` })).toMatchObject({ ok: false, held: [`work on ${t.branch} that main lacks`] })
    expect(src.engine.task(t.id)).toBe(t)
    expect(await src.act({ type: 'close', chat: `${t.id}/Agent`, force: true })).toMatchObject({ ok: true })
    expect(t.closed).toBeTruthy()
    // closed already: said, not swallowed
    expect(await src.act({ type: 'close', chat: `${t.id}/Agent` })).toMatchObject({ ok: false, error: expect.stringContaining('Done already (nothing to merge)') })
    expect(await src.act({ type: 'delete', chat: `${t.id}/Agent`, force: true })).toMatchObject({ ok: true })
    expect(src.engine.task(t.id)).toBeUndefined()
  })
})

describe('Autopilot from the command', () => {
  test('one Heartbeat, schedule and events, an agent and a shared access/limit profile; old budgets stay absent', async () => {
    const { place } = await workedTask('piloting')
    src.places.setMode(place, 'autopilot')
    try {
      // the coordinator, on its own: Shepherdr adds what it asks; the machine's max tasks at once bounds the rest
      const added = (await src.cli(['task', 'add', 'Fix the typo', '--desc', 'Fix it.'], { chat: place })).out
      expect(added).toContain('Added')
      // and it can read what its task's agent said, as its Autopilot procedure tells it to
      const id = added.match(/Added (\S+):/)![1]
      expect((await src.cli(['task', 'chat', id], {})).code).toBe(0)
      expect((await src.cli(['task', 'add', 'Fix the link', '--desc', 'Fix it.'], { chat: place })).out).toContain('Added')
      // the Heartbeat is a space's own (the home space's too); the profile and its limits are rows above it
      for (const s of src.snapshot().settings.filter((x) => x.name === 'Autopilot')) {
        const keys = s.rows.map((r) => r.key)
        for (const key of ['heartbeat.when', 'heartbeat.on', 'autopilot.agent', 'autopilot.model', 'autopilot.effort', 'autopilot.access', 'autopilot.hosts', 'autopilot.secrets', 'autopilot.approvals', 'autopilot.traffic', 'autopilot.tokens', 'autopilot.runtime', 'autopilot.parallel']) expect(keys).toContain(key)
        expect(s.rows[0].label).toBe(s.level?.startsWith('p:') ? 'Heartbeat' : 'When')
        expect(s.rows.filter((r) => r.doc)).toHaveLength(s.level?.startsWith('p:') ? 1 : 0)
        expect(s.rows.some((r) => r.label === 'Checklist')).toBe(false)
      }
      const show = (await src.cli(['show'], {})).out
      expect(show).toContain('heartbeat.when')
      expect(show).toContain('heartbeat.on')
      expect(show).toContain('time.zone')
      expect(show).not.toMatch(/tasksPerDay|wake\.|used today|budget/)
    } finally {
      src.places.setMode(place, 'regular')
    }
  })
})

describe('a turn the provider cut off, end to end', () => {
  /** a Claude Code log whose last turn the API cut off: one more line for each try that is cut off too */
  const cutLog = (dir: string) => {
    const f = join(dir, 'log.jsonl')
    let n = 0
    const cut = () => {
      const at = new Date().toISOString()
      const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
      const line = (o: object) => `${JSON.stringify(o)}\n`
      appendFileSync(f, line({ type: 'user', isSidechain: false, uuid: `u-${id}`, timestamp: at, sessionId: 's', message: { role: 'user', content: 'go on' } }))
      appendFileSync(f, line({ type: 'assistant', isSidechain: false, uuid: id, timestamp: at, error: 'server_error', isApiErrorMessage: true, apiErrorStatus: 529, message: { id: `m-${id}`, role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'API Error: 529 Overloaded.' }] } }))
    }
    return { f, cut }
  }

  test("a coordinator's cut-off turn is tried again after each wait, then it says so in its chat, with an alert", async () => {
    const key = placeId.space('cutco')
    const dir = mkdtempSync(join(tmpdir(), 'shep-cut-'))
    const log = cutLog(dir)
    src.agents.records[key] = { key, name: 'shep-cutco-test', kind: 'claude', cwd: dir, workspace: 'cutco', logs: [log.f], started: 0 }
    Object.assign(src.retries, { waits: [30, 30, 30, 30] })
    const sent: string[] = []
    const send = src.agents.send
    src.agents.send = (async (k: string, text: string) => {
      // what other tests' news sends meanwhile aside
      if (k === key) sent.push(`${k} ${text}`)
      return { waiting: false, item: { id: 'x', key: k, text, at: Date.now() } }
    }) as never
    const alerts: { title: string; body: string }[] = []
    // other tests' tasks may still alert meanwhile: only this chat's are looked at
    const off = src.on('alert', (a) => void (a.tag === `cut:${key}` && alerts.push(a)))
    try {
      for (let i = 1; i <= 5; i++) {
        log.cut()
        src.agents.emit('status', key, 'idle')
        await until(() => src.retries.get(key)?.tries === i)
        if (i === 5) break
        // told to carry on once its wait is over; the line it is told is no message of yours: the count goes on
        await until(() => sent.length === i)
        src.agents.emit('sent', { id: `n${i}`, key, text: carryOn('Provider overloaded'), at: Date.now() })
      }
      expect(sent).toEqual(Array(4).fill(`${key} ${carryOn('Provider overloaded')}`))
      expect(src.retries.get(key)).toMatchObject({ over: true, reason: 'Provider overloaded, still after 5 tries' })
      expect(src.chats.log(key).posted.at(-1)?.card?.text).toBe('Cut off by its provider: provider overloaded, still after 5 tries. Write to carry on.')
      expect(alerts.at(-1)?.body).toStartWith('Provider overloaded, still after 5 tries.')
      // you write: it goes on, and the count starts again
      src.agents.emit('sent', { id: 'y', key, text: 'Go on please', at: Date.now() })
      expect(src.retries.get(key)).toBeUndefined()
    } finally {
      src.agents.send = send
      off()
      delete src.agents.records[key]
    }
  })

  test('a stopped task is never told to carry on, nor started again for it', async () => {
    const { t } = await workedTask('cutstop')
    const key = `${t.id}/Agent`
    const log = cutLog(mkdtempSync(join(tmpdir(), 'shep-cut-')))
    src.agents.records[key] = { key, name: 'shep-cutstop-test', kind: 'claude', cwd: t.worktree!, workspace: 'cutstop', logs: [log.f], started: 0 }
    Object.assign(src.retries, { waits: [30, 30, 30, 30] })
    const sent: string[] = []
    const send = src.agents.send
    src.agents.send = (async (k: string, text: string) => {
      if (k === key) sent.push(k)
      return { waiting: false, item: { id: 'x', key: k, text, at: Date.now() } }
    }) as never
    try {
      log.cut()
      src.agents.emit('status', key, 'idle')
      await until(() => (src.retries.get(key)?.due ?? 0) > 0)
      await src.engine.stopTask(t.id)
      // stopping it clears the wait; one seen again after that is let be when it is due
      expect(src.retries.get(key)).toBeUndefined()
      log.cut()
      src.agents.emit('status', key, 'idle')
      await Bun.sleep(80)
      expect(sent).toEqual([])
      expect(src.retries.get(key)).toBeUndefined()
    } finally {
      src.agents.send = send
    }
  })
})

describe("the home space's herdr space", () => {
  test('is home: the one the coordinators shared, still called Coordinators, is renamed in place, never a repo\'s, and no second one opens', async () => {
    const saved = { ...herdr }
    let spaces = [
      { workspace_id: 'w1', label: 'Coordinators', worktree: { checkout_path: '/r/Coordinators', is_linked_worktree: false, repo_key: '/r/Coordinators/.git', repo_name: 'Coordinators', repo_root: '/r/Coordinators' } },
      { workspace_id: 'w2', label: 'Coordinators' },
    ]
    const opened: string[] = []
    Object.assign(herdr, {
      workspaces: async () => spaces,
      renameWorkspace: async (id: string, label: string) => void (spaces = spaces.map((w) => (w.workspace_id === id ? { ...w, label } : w))),
      createWorkspace: async (label: string) => (opened.push(`new ${label}`), Promise.reject(new Error('herdr is not here'))),
      createTab: async (id: string) => (opened.push(id), Promise.reject(new Error('herdr is not here'))),
    })
    try {
      // its coordinator opens in the old space, renamed; next time it is found by its new name
      await (src as unknown as { coordinator(id: string): Promise<unknown> }).coordinator(placeId.home()).catch(() => undefined)
      expect(spaces.map((w) => w.label)).toEqual(['Coordinators', 'home'])
      expect((await src.agents.space('home', 'Coordinators'))?.workspace_id).toBe('w2')
      expect(opened).toEqual(['w2'])
      // with none left of either name, it is made under the new one
      spaces = []
      await (src as unknown as { coordinator(id: string): Promise<unknown> }).coordinator(placeId.home()).catch(() => undefined)
      expect(opened).toEqual(['w2', 'new home'])
    } finally {
      Object.assign(herdr, saved)
    }
  })
})

describe('machine health', () => {
  test("past a limit: a card in the home space's chat, news with the numbers for its coordinator, once; held tasks say why", async () => {
    const machine = placeId.home()
    const mon = src.health as unknown as { take: () => unknown; last?: unknown; watch: object }
    const take = mon.take
    const sent: { key: string; text: string }[] = []
    const send = src.agents.send
    src.agents.send = (async (key: string, text: string) => (sent.push({ key, text }), { waiting: false })) as typeof send
    src.places.setMode(machine, 'regular')
    const reach = src.agents.reachable
    mon.take = () => ({ at: 0, cores: 16, load: 2, memTotal: 100 * 2 ** 30, memUsed: 96 * 2 ** 30, disks: [{ path: '/tmp', pct: 40, freeGb: 60, dev: 1 }], gpus: [] })
    // browsers done tasks left open (never this machine's real ones): closed first, and counted in the news
    const browsers = src.browsers!
    const sweep = browsers.sweep
    let keep: ((t: string) => boolean) | undefined
    browsers.sweep = async (k) => ((keep = k), ['TG-4', 'TG-5'])
    try {
      src.agents.reachable = true
      src.healthTick()
      await until(() => sent.some((s) => s.key === machine && s.text.includes('<health ')))
      const card = src.chats.chat(machine).messages.find((m) => m.card?.health)
      expect(card?.card).toMatchObject({ text: 'memory is 96% used', health: { level: 'over', machine: HOST } })
      const news = sent.find((s) => s.key === machine && s.text.includes('<health '))!.text
      expect(news).toStartWith(`<shepherdr><health kind="memory" what="over">Machine ${HOST}: memory is over 90%: 96% in use.\nCPU 13% (load 2.0 on 16 cores) · Memory 96% (96 GB of 100 GB) · Disk /tmp 40% (60 GB free)\nTasks: `)
      expect(news).toContain('Using it most now:')
      expect(news).toContain('Shepherdr closed 2 shared browsers that finished tasks left open (TG-4, TG-5).')
      expect(keep!('TG-4')).toBe(false)
      expect(news).toContain('shepherdr task pause <id>')
      expect(news).toContain('Act on it if the human asked you to handle such things. If it can’t wait, alert the human with shepherdr alert and say why. A card in this chat already shows the human the news: reply after it in one or two short lines')
      // only the home space hears it: no coordinator of All machines any more
      expect(sent.filter((s) => s.text.includes('<health ')).map((s) => s.key)).toEqual([machine])
      expect(news).toContain('Never <no-reply> to it.')
      expect(news).not.toMatch(/recommend|do not act/i)
      // shown on the machine: red memory, amber is nothing else
      const h = src.snapshot().machines.find((m) => m.id === placeId.machine())!.health!
      expect(h.meters.find((m) => m.name === 'Memory')).toMatchObject({ pct: 96, level: 'over' })
      // told once
      const n = sent.length
      src.healthTick(Date.now() + 31_000)
      await Bun.sleep(1200)
      expect(sent.slice(n).filter((s) => s.text.includes('<health '))).toEqual([])
      // new tasks wait for the machine, and the command says so
      const dir = mkdtempSync(join(tmpdir(), 'shep-src-held-'))
      execSync('git init -q -b main && git -c user.email=t@t -c user.name=T commit -q --allow-empty -m init', { cwd: dir, shell: '/bin/sh' })
      await src.places.add(dir, 'held')
      const r = await src.cli(['task', 'add', 'Wait for room', '--desc', 'Add y.txt.', '--project', 'held'], { chat: placeId.space('held') })
      expect(r.out).toContain('held: the machine is busy')
      expect(r.out).toContain("starts by itself when there's room")
      expect((await src.cli(['show'], {})).out).toContain(`${HOST} now: CPU 13%`)
      // back under: told so
      mon.take = () => ({ at: 0, cores: 16, load: 2, memTotal: 100 * 2 ** 30, memUsed: 50 * 2 ** 30, disks: [{ path: '/tmp', pct: 40, freeGb: 60, dev: 1 }], gpus: [] })
      src.healthTick(Date.now() + 62_000)
      await until(() => sent.some((s) => s.key === machine && s.text.includes('memory is back under 90%')))
    } finally {
      browsers.sweep = sweep
      src.agents.send = send
      src.agents.reachable = reach
      src.places.setMode(machine, 'regular')
      mon.take = take
      mon.last = undefined
    }
  })

  test("herdr's socket refusing is said plainly", async () => {
    const e = await herdr.ping().catch((x: Error) => x)
    expect((e as Error).message).toBe("herdr isn't answering")
  })
})

describe('unread', () => {
  test("something new in a chat shows unread until read; a new message alerts as one (only Notify All lets it buzz), a task's card doesn't", async () => {
    const key = placeId.home()
    const alerts: import('../shared/types.ts').Alert[] = []
    const off = src.on('alert', (a) => void (a.message && alerts.push(a)))
    const read0 = src.snapshot().read!['*']
    expect(read0).toBeGreaterThan(0)
    src.chats.post(key, { id: 'unread-q', question: { id: 'ask:unread', title: 'Clean the disk now?', kind: 'Question', choices: [{ label: 'Yes' }, { label: 'Later' }], to: key } })
    const at = src.snapshot().last![key]
    expect(at).toBeGreaterThan(read0)
    expect(alerts.map((a) => [a.title, a.body, a.go.place])).toEqual([[src.chatName(key), 'Clean the disk now?', key]])
    // a card about a task: unread, but its task's own alert tells of it
    src.chats.post(key, { id: 'unread-card', card: { id: 'unread-card', task: 'X-1', status: 'done', text: 'X-1 is merged' } })
    expect(src.snapshot().last![key]).toBeGreaterThanOrEqual(at)
    expect(alerts).toHaveLength(1)
    // a task's chat: never unread, and no new-message alert (its own alerts say what it needs)
    src.chats.post('X-1/Agent', { id: 'unread-task', question: { id: 'ask:unread-task', title: 'Which port?', kind: 'Question', choices: [{ label: '80' }, { label: '443' }], to: 'X-1' } })
    expect(src.snapshot().last!['X-1/Agent']).toBeUndefined()
    expect(alerts).toHaveLength(1)
    off()
    // read on one device: every device's snapshot has it
    await src.act({ type: 'read', chats: { [key]: src.snapshot().last![key] } })
    expect(src.snapshot().read![key]).toBe(src.snapshot().last![key])
    // never back, and never the '*' mark
    await src.act({ type: 'read', chats: { [key]: 1, '*': 1 } })
    expect(src.snapshot().read![key]).toBe(src.snapshot().last![key])
    expect(src.snapshot().read!['*']).toBe(read0)
  })
})

describe('startup menus before the first message', () => {
  test('unparsed blockers preserve the screen and offer the terminal; changed cards cannot send keys', async () => {
    const key = 'startup-fixture'
    const originals = { info: src.agents.info, status: src.agents.status, visible: herdr.visible, refresh: src.agents.refresh, keys: src.agents.keys }
    let screen = 'A new CLI asks for a secret\nType your answer to continue'
    let sent = 0
    src.agents.info = (() => ({ pane_id: 'startup-pane', agent: 'claude', agent_status: 'blocked', cwd: '/tmp', tab_id: 'startup-tab', workspace_id: 'startup-space' })) as typeof src.agents.info
    src.agents.status = (() => 'blocked') as typeof src.agents.status
    herdr.visible = async () => screen
    src.agents.refresh = async () => {}
    src.agents.keys = async () => { sent++; screen = 'Ready for your message' }
    try {
      await src.chats.readMenu(key, true)
      const fallback = src.chats.chat(key).messages.find((m) => m.question)?.question
      expect(fallback?.screen).toBe(screen)
      expect(fallback?.terminal).toBe(true)
      expect(fallback?.noNote).toBe(true)
      expect(fallback?.choices).toEqual([])
      screen = 'Allow this tool? [y/n]'
      await src.chats.readMenu(key, true)
      expect(await src.act({ type: 'answer', chat: key, question: fallback!.id, choice: 0 })).toMatchObject({ ok: false })
      expect(sent).toBe(0)
      const q = src.chats.chat(key).messages.find((m) => m.question)?.question
      expect(await src.act({ type: 'answer', chat: key, question: q!.id, choice: -1 })).toMatchObject({ ok: false })
      expect(sent).toBe(0)
      // A checkbox redraw is still the same open prompt, not proof of a successful submission.
      screen = '2 new MCP servers found in this project\n❯ [✔] one\n  [✔] two\n     Enable selected\nSpace to select · Esc to reject all'
      await src.chats.readMenu(key, true)
      const checkboxes = src.chats.chat(key).messages.find((m) => m.question)?.question
      src.agents.status = (() => 'idle') as typeof src.agents.status
      expect(await src.agents.send(key, 'Wait until MCP consent closes')).toMatchObject({ waiting: true, waitsFor: 'menu' })
      src.agents.outbox = src.agents.outbox.filter((o) => o.key !== key)
      src.agents.keys = async () => { screen = screen.replace('[✔] one', '[ ] one') }
      expect(await src.act({ type: 'answer', chat: key, question: checkboxes!.id, choice: 1, choices: [1] })).toMatchObject({ ok: false, error: expect.stringContaining('still shows this prompt') })
      expect(src.chats.log(key).posted.some((m) => m.answered)).toBe(false)
    } finally {
      Object.assign(src.agents, { info: originals.info, status: originals.status, refresh: originals.refresh, keys: originals.keys })
      herdr.visible = originals.visible
      src.agents.outbox = src.agents.outbox.filter((o) => o.key !== key)
      src.chats.forget(key)
    }
  })
})

describe('the launch a chat shows', () => {
  test('is its own record, never Settings: no model or effort is claimed that was not passed, and the old actions cannot fake a change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shep-launch-'))
    execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
    const p = await src.places.add(dir, 'launch-controls')
    const place = placeId.space(p.name)
    const t = src.engine.add({ project: p.name, title: 'Launch controls', by: 'test', later: true })
    const keys = [place, `${t.id}/Agent`]
    const records = src.agents.records
    try {
      src.settings.set('coordinator.agent', 'Claude Code', { space: p.name })
      src.settings.set('task.agent', 'Claude Code', { space: p.name })
      for (const key of keys) {
        records[key] = { key, name: `launch-${key}`, kind: 'codex', model: 'gpt-6-sol', effort: 'high', cwd: dir, workspace: 'launch', logs: [], started: 0 }
        expect(src.chat(key)?.agent).toEqual({ kind: 'codex', model: 'gpt-6-sol', modelLabel: 'GPT-6-Sol', effort: 'high' })
        // model and effort are the launch's: the old actions refuse instead of pretending
        const before = { ...records[key] }
        expect(await src.act({ type: 'model', chat: key, model: 'gpt-6-luna' })).toMatchObject({ ok: false, error: expect.stringContaining('Restart') })
        expect(await src.act({ type: 'effort', chat: key, effort: 'low' })).toMatchObject({ ok: false })
        expect(records[key]).toEqual(before)
        // nothing was passed at launch: nothing is claimed, even where Settings name a model
        delete records[key].model
        delete records[key].effort
        expect(src.chat(key)?.agent).toEqual({ kind: 'codex' })
        const info = (await src.act({ type: 'restart-info', chat: key })) as { info: { on: unknown; want: unknown } }
        expect(info.info.on).toEqual({ kind: 'codex' })
        expect(info.info.want).toMatchObject({ kind: 'claude' })
        // a model codex no longer has is refused before anything is saved or started
        expect(await src.act({ type: 'restart', chat: key, kind: 'codex', model: 'no-longer-available', save: true })).toMatchObject({ ok: false, error: expect.stringContaining('no available model') })
        expect(src.chat(key)?.agent).toEqual({ kind: 'codex' })
      }
    } finally {
      for (const key of keys) delete records[key]
      src.settings.set('coordinator.agent', null, { space: p.name })
      src.settings.set('task.agent', null, { space: p.name })
    }
  })

  test('a launch is kept as it was passed: a catalog that moved on neither rewrites it nor rounds it in the sheet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shep-launch-kept-'))
    execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
    const p = await src.places.add(dir, 'launch-kept')
    const place = placeId.space(p.name)
    const records = src.agents.records
    // the model no longer takes max, though the launch was given it and really started with it
    setModels('codex', { ...TABLE.codex!, models: TABLE.codex!.models.map((m) => (m.id === 'gpt-6-luna' ? { ...m, efforts: ['low', 'medium', 'high'] } : m)) })
    try {
      records[place] = { key: place, name: 'kept', kind: 'codex', model: 'gpt-6-luna', effort: 'high', cwd: dir, workspace: 'kept', logs: [], started: 0, launch: { kind: 'codex', model: 'gpt-6-luna', effort: 'max' } }
      expect(src.chat(place)?.agent).toEqual({ kind: 'codex', model: 'gpt-6-luna', modelLabel: 'GPT-6-Luna', effort: 'max' })
      const info = (await src.act({ type: 'restart-info', chat: place })) as { info: { on: unknown; onWords: string } }
      expect(info.info.on).toEqual({ kind: 'codex', model: 'gpt-6-luna', effort: 'max' })
      expect(info.info.onWords).toBe('Codex (GPT-6-Luna, max)')
    } finally {
      setModels('codex', undefined)
      delete records[place]
    }
  })
})

describe('agent process identity', () => {
  test('a native CLI and npm\'s node/bun entry points are found, but another script argument is not', () => {
    expect(isAgentProcess('codex', ['/opt/bin/codex', '--resume'])).toBe(true)
    expect(isAgentProcess('pi', ['/usr/bin/node', '/opt/node_modules/@mariozechner/pi-coding-agent/dist/cli.js'])).toBe(true)
    expect(isAgentProcess('claude', ['/usr/bin/bun', '/opt/node_modules/@anthropic-ai/claude-code/cli.js'])).toBe(true)
    expect(isAgentProcess('pi', ['/usr/bin/node', '/some/app.js', 'pi'])).toBe(false)
    expect(isAgentProcess('codex', ['/usr/bin/python', '/opt/@openai/codex/bin.js'])).toBe(false)
  })

  test('Codex starts and resumes with the owning chat and command in its tool environment', () => {
    const rec = (key: string) => ({ key, name: 'n', kind: 'codex', cwd: '/', workspace: 'w', logs: [], started: 0, env: { SHEPHERDR_CHAT: 'ST-1/Reviewer', SHEPHERDR_URL: 'http://127.0.0.1:7787' }, access: 'full' as const })
    for (const key of ['space-key', 'SHE-9/Agent', 'SHE-9/Reviewer']) {
      for (const resume of [false, true]) {
        const policy = src.agents.args(rec(key), resume).find((a) => a.startsWith('shell_environment_policy.set='))!
        expect(policy).toContain(`"SHEPHERDR_CHAT"="${key}"`)
        expect(policy).toContain('"SHEPHERDR_COMMAND"=')
        expect(policy).toContain('"PATH"=')
      }
    }
  })
})

describe('task IDs set in a space’s Settings', () => {
  const repo = (name: string) => {
    const dir = mkdtempSync(join(tmpdir(), `shep-src-ids-${name}-`))
    execSync('git init -q -b main', { cwd: dir, shell: '/bin/sh' })
    return dir
  }
  test('the prefix and next number decide new tasks only; a rename keeps them, and other levels refuse', async () => {
    const p = await src.places.add(repo('game'), 'id-game')
    const place = placeId.space(p.name)
    const set = (key: string, value: string | null, level = place) => src.act({ type: 'setting', place: level, key, value })
    expect(await set('taskIds.prefix', 'GAME')).toEqual({ ok: true })
    expect(await set('taskIds.next', '100')).toEqual({ ok: true })
    const first = src.engine.add({ project: p.name, title: 'Numbered', by: 'test', later: true })
    expect(first.id).toBe('GAME-100')
    expect(src.places.space(place)?.key).toBe('GAME')
    // the name that shows changes; the ID and its prefix stay
    expect(await src.act({ type: 'rename', id: place, name: 'pretty-game' })).toEqual({ ok: true })
    expect(src.places.space(place)?.key).toBe('GAME')
    expect(first.id).toBe('GAME-100')
    // earlier numbers, a malformed prefix, and a level that is not a space: each refused in plain words
    expect(await set('taskIds.next', '100')).toMatchObject({ ok: false, error: expect.stringContaining('reserved') })
    expect(await set('taskIds.prefix', 'game')).toMatchObject({ ok: false, error: expect.stringContaining('capital letters') })
    for (const level of ['all', placeId.machine(), placeId.home(), 'p:vm-str:nowhere']) expect(await set('taskIds.next', '999', level)).toMatchObject({ ok: false, error: 'Select a repository space in Settings.' })
    // a new prefix carries on counting where the space was
    expect(await set('taskIds.prefix', 'PLAY')).toEqual({ ok: true })
    expect(src.engine.add({ project: 'pretty-game', title: 'Next', by: 'test', later: true }).id).toBe('PLAY-101')
    // one page per repository space, and it says where the space is now
    const pages = src.snapshot().settings.filter((s) => s.name === 'Task IDs')
    expect(pages.find((s) => s.level === place)?.rows.map((r) => r.value)).toEqual(['PLAY', '102'])
    expect(pages.every((s) => s.level?.startsWith('p:') && !s.level.endsWith(':~'))).toBe(true)
  })
  test('a prefix another space uses, or once used, is refused', async () => {
    const one = await src.places.add(repo('one'), 'id-one')
    const two = await src.places.add(repo('two'), 'id-two')
    const set = (place: string, prefix: string) => src.act({ type: 'setting', place, key: 'taskIds.prefix', value: prefix })
    expect(await set(placeId.space(one.name), 'SHARED')).toEqual({ ok: true })
    expect(await set(placeId.space(two.name), 'SHARED')).toMatchObject({ ok: false, error: 'That prefix is already used or reserved on this machine.' })
    // the one it was added under stays its own: a key a space has used cannot be handed to the next one
    const was = one.key
    expect(await set(placeId.space(one.name), 'ONCE')).toEqual({ ok: true })
    expect(await set(placeId.space(two.name), was)).toMatchObject({ ok: false, error: 'That prefix is already used or reserved on this machine.' })
    expect(await set(placeId.space(two.name), 'ONCE')).toMatchObject({ ok: false })
  })
})

describe('private instructions from the command', () => {
  test('an explicitly empty value is a choice of none, and unsetting the machine’s own inherits Everywhere’s again', async () => {
    try {
      expect((await src.cli(['set', 'task.instructions', 'Everywhere rule.'], {})).code).toBe(0)
      const blank = await src.cli(['set', 'task.instructions', '', '--machine'], {})
      expect(blank.code).toBe(0)
      expect(blank.out).toContain('running agents are unchanged')
      expect(src.settings.get('task.instructions')).toBe('')
      expect(src.settings.pick('task.instructions').from).toBe('machine')
      expect((await src.cli(['unset', 'task.instructions', '--machine'], {})).code).toBe(0)
      expect(src.settings.get('task.instructions')).toBe('Everywhere rule.')
    } finally {
      src.settings.set('task.instructions', null, 'machine')
      src.settings.set('task.instructions', null)
    }
  })
})

describe('choosing the branch tasks start from and merge into', () => {
  test('the space’s base, from the command or its Settings, reaches new tasks only, and a task may pick its own', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shep-src-base-'))
    execSync('git init -q -b main && git config user.email t@t && git config user.name T && touch README.md && git add . && git commit -qm init && git branch develop && git branch feature/topic', { cwd: dir, shell: '/bin/sh' })
    const p = await src.places.add(dir, 'base-cli')
    const place = placeId.space(p.name)
    expect((await src.cli(['set', 'space.base', 'develop', '--space', p.name], {})).code).toBe(0)
    expect((await src.cli(['show', '--space', p.name], {})).out).toContain('Base branch: develop')
    const add = await src.cli(['task', 'add', 'Its own target', '--base', 'feature/topic', '--space', p.name], {})
    expect(add.code).toBe(0)
    const t = src.engine.tasks.at(-1)!
    expect(t.base).toBe('feature/topic')
    expect((await src.cli(['task', 'show', t.id], {})).out).toContain('Merges into: feature/topic')
    // a branch that isn't there starts nothing
    const before = src.engine.tasks.length
    expect((await src.cli(['task', 'add', 'Nowhere', '--base', 'missing', '--space', p.name], {})).code).toBe(1)
    expect(src.engine.tasks.length).toBe(before)
    // the earlier task keeps its own target when the space moves again
    expect((await src.cli(['space', 'set', 'base', 'main', '--space', p.name], {})).code).toBe(0)
    expect(t.base).toBe('feature/topic')
    // the same choice in Settings, its page, and what it refuses
    expect(await src.act({ type: 'setting', place, key: 'space.base', value: 'develop' })).toMatchObject({ ok: true })
    expect(await src.act({ type: 'setting', place, key: 'space.base', value: 'missing' })).toMatchObject({ ok: false })
    expect(p.base).toBe('develop')
    expect(src.snapshot().settings.find((s) => s.level === place && s.name === 'Repository')?.rows[0]).toMatchObject({ key: 'space.base', value: 'develop' })
    // a base is a repository's own: no Everywhere or machine level, and a home space has none
    expect((await src.cli(['set', 'space.base', 'main'], {})).code).toBe(1)
    expect((await src.cli(['set', 'space.base', 'main', '--space', 'home'], {})).code).toBe(1)
    await until(() => !!t.trouble)
  })
})

describe("shepherdr doctor's web line", () => {
  test('says the proxy, the host it was asked for, and whether the live link upgrades', async () => {
    const { startApp } = await import('../server/app.ts')
    const { web } = await import('../server/web.ts')
    expect(src.settings.set('web.proxy', '127.0.0.1').ok).toBe(true)
    src.settings.set('web.publicUrl', null)
    // the last request, not what this file's other tests left
    web.reset()
    const app = startApp({ source: src, dist: '/nonexistent', port: 0 })
    try {
      await fetch(`http://127.0.0.1:${app.port}/api/snapshot`, { headers: { 'x-forwarded-host': 'shep.example.com', 'x-forwarded-proto': 'https', 'x-forwarded-for': '10.8.0.2', 'sec-fetch-mode': 'cors' } })
      const line = (await src.cli(['doctor'], {})).out.split('\n').find((l) => l.startsWith('Web: '))
      expect(line).toBe('Web: through the proxy 127.0.0.1, asked for shep.example.com from 10.8.0.2, and links use https://shep.example.com; the live link has not been tried yet.')
    } finally {
      app.stop(true)
      src.settings.set('web.proxy', null)
      web.reset()
    }
  })
})

describe('a sleeping coordinator', () => {
  /** a repository space of this test's own: no herdr is here, so nothing of it can run */
  async function sleepingSpace(name: string) {
    const dir = mkdtempSync(join(tmpdir(), `shep-sleep-${name}-`))
    execSync('git init -q -b main && git config user.email t@t && git config user.name T && echo hi > README.md && git add -A && git commit -qm init', { cwd: dir, shell: '/bin/sh' })
    const p = await src.places.add(dir, name)
    return { p, id: placeId.space(p.name), dir }
  }

  test("task news still shows as its card, and starts nothing nor queues a word for it", async () => {
    const { id, p } = await sleepingSpace('sleep-news')
    src.places.setAsleep(id, true)
    const news = (src as unknown as { news(project: string, text: string, kind: string, about: unknown, card?: unknown): void }).news.bind(src)
    news(id, 'SHEP-9 is ready to merge', 'ready', { task: 'SHEP-9', event: 'ready' }, { task: 'SHEP-9', status: 'ready', text: 'is ready to merge' })
    // the human sees the card in the space's chat
    expect(src.chats.chat(id).messages.some((m) => m.card?.task === 'SHEP-9')).toBe(true)
    // and its coordinator heard nothing: nothing typed, nothing waiting to be replayed on wake
    expect(src.agents.waiting(id)).toEqual([])
    // the same for a space opted into sleeping whose coordinator is not running, before the look marks it asleep: never a
    // cold start from news
    src.places.setAsleep(id, false)
    expect(src.settings.set('coordinator.sleepAfter', '30 min', { space: p.name })).toEqual({ ok: true })
    src.places.setAsleep(id, false)
    news(id, 'SHEP-10 is ready to merge', 'ready', { task: 'SHEP-10', event: 'ready' }, { task: 'SHEP-10', status: 'ready', text: 'is ready to merge' })
    expect(src.chats.chat(id).messages.some((m) => m.card?.task === 'SHEP-10')).toBe(true)
    expect(src.agents.waiting(id)).toEqual([])
    expect(src.settings.set('coordinator.sleepAfter', null, { space: p.name })).toEqual({ ok: true })
  })

  test('Shepherdr never starts it by itself: not while asleep, and not once its space opted into sleeping', async () => {
    const { id, p } = await sleepingSpace('sleep-keeps')
    const record = { key: id, name: `shep-${p.name}`, kind: 'pi', cwd: p.path, workspace: p.name, logs: [], started: 1 }
    src.agents.records[id] = record
    try {
      const keeps = () => (src as unknown as { keepsRunning(key: string): boolean }).keepsRunning(id)
      src.places.setAsleep(id, true)
      expect(keeps()).toBe(false)
      src.places.setAsleep(id, false)
      // awake and off: as before, a stopped coordinator is started again
      expect(keeps()).toBe(true)
      // opted in: only you start it (its row says asleep when it isn't running)
      expect(src.settings.set('coordinator.sleepAfter', '30 min', { space: p.name })).toEqual({ ok: true })
      expect(keeps()).toBe(false)
      expect(src.settings.set('coordinator.sleepAfter', null, { space: p.name })).toEqual({ ok: true })
    } finally {
      delete src.agents.records[id]
    }
  })

  test('with herdr out of reach Sleep refuses with why, and a kept sleeping state shows in its row and its chat', async () => {
    const { id } = await sleepingSpace('sleep-manual')
    // herdr isn't here: whether it runs or is idle can't be seen, so nothing is called asleep
    await src.agents.refresh()
    expect(src.agents.reachable).toBe(false)
    const refused = (await src.act({ type: 'sleep', place: id })) as { ok?: boolean; error?: string }
    expect(refused.ok).toBe(false)
    expect(refused.error).toContain("herdr isn’t answering")
    expect(src.places.asleep(id)).toBe(false)
    // a state kept from before (a reboot) shows in its row, and is read back by a new Places over the same home
    src.places.setAsleep(id, true)
    expect(new Places().asleep(id)).toBe(true)
    expect(src.snapshot().places.find((x) => x.id === id)?.asleep).toBe(true)
    // a home space and an Autopilot space explain why they never sleep, before herdr is even looked at
    const home = (await src.act({ type: 'sleep', place: placeId.home() })) as { ok?: boolean; error?: string }
    expect(home.ok).toBe(false)
    expect(home.error).toContain('home space')
    src.places.setMode(id, 'autopilot')
    try {
      src.places.setAsleep(id, false)
      expect(((await src.act({ type: 'sleep', place: id })) as { error?: string }).error).toContain('Autopilot')
      expect(src.places.asleep(id)).toBe(false)
    } finally {
      src.places.setMode(id, 'regular')
      src.places.setAsleep(id, false)
    }
  })

  test('its space’s timeout never touches Autopilot: an Autopilot coordinator is started and revived as it always was', async () => {
    const { id, p } = await sleepingSpace('sleep-autopilot-timeout')
    expect(src.settings.set('coordinator.sleepAfter', '30 min', { space: p.name })).toEqual({ ok: true })
    // opted in, awake and not running: not its to start now
    expect(src.sleep.mayStartOnItsOwn(id)).toBe(false)
    expect(src.sleep.mayTake(id)).toBe(false)
    src.places.setMode(id, 'autopilot')
    try {
      // Autopilot keeps its own heartbeat and revival, whatever the timeout says
      expect(src.sleep.mayStartOnItsOwn(id)).toBe(true)
      expect(src.sleep.mayTake(id)).toBe(true)
    } finally {
      src.places.setMode(id, 'regular')
    }
  })

  test('Autopilot is never turned on a sleeping space: Wake first, and the mode stays as it was', async () => {
    const { id } = await sleepingSpace('sleep-autopilot')
    src.places.setAsleep(id, true)
    try {
      const switched = (await src.act({ type: 'mode', place: id, mode: 'autopilot' })) as { ok?: boolean; error?: string }
      expect(switched.ok).toBe(false)
      expect(switched.error).toContain('asleep: choose Wake first')
      expect(src.places.mode(id)).toBe('regular')
    } finally {
      src.places.setAsleep(id, false)
    }
  })

  test("writing to a sleeping coordinator wakes it once, exactly once before its words go in, and says why when that failed", async () => {
    const { id } = await sleepingSpace('sleep-send')
    src.places.setAsleep(id, true)
    // herdr isn't here: the wake cannot start it, so nothing is typed and nothing is queued to be said twice later
    const failed = (await src.act({ type: 'send', chat: id, text: 'Are you there?', cid: 'sleep-send-1' }).catch((e: Error) => ({ ok: false, error: e.message }))) as { ok?: boolean; error?: string }
    expect(failed.ok).toBe(false)
    expect(failed.error).toContain('still asleep')
    expect(src.agents.waiting(id)).toEqual([])
    expect(src.places.asleep(id)).toBe(true)
    expect(src.chats.chat(id).messages.some((m) => m.card?.text?.includes("Couldn't start its coordinator"))).toBe(true)
  })
})
