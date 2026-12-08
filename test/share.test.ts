// Guest task links: only one task's ordinary text, a name before any chat, read-only refusal, bounded submissions, and
// one moderated delivery through the task's own send seam (with restart and retries). Deterministic time, synthetic data.
import { describe, expect, test } from 'bun:test'
import type { Message } from '../shared/types.ts'
import { guestDeliveryText, Shares, shareUrl, type ShareIO } from '../server/shares.ts'

type State = {
  chats: Record<string, Message[]>
  tasks: Record<string, { title: string; place: string; finished: boolean; stopped?: boolean }>
  delivered: { task: string; text: string; cid: string }[]
  cancelled: string[]
  waiting?: boolean
  fail?: string
  pages?: Record<string, Message[]>
}

function io(state: State): ShareIO {
  return {
    page: async (task, before) => {
      if (before && state.pages) return { messages: state.pages[before] ?? [], before: undefined }
      return { messages: state.chats[task] ?? [], before: state.pages ? 'older' : undefined }
    },
    task: (id) => state.tasks[id],
    deliver: async (task, text, cid) => {
      if (state.fail) throw new Error(state.fail)
      state.delivered.push({ task, text, cid })
      return { waiting: !!state.waiting }
    },
    cancel: (_task, share, message) => void state.cancelled.push(message ? `${share}:${message}` : share),
  }
}

function world() {
  const state: State = {
    chats: {
      'T-1': [
        { id: '1', who: 'you', text: 'Read the brief.' },
        { id: '2', who: 'agent', text: 'On it.' },
        { id: '3', who: 'you', text: 'See this file', file: { name: 'secret.png', path: '/tmp/secret.png' } },
        { id: '4', who: 'agent', text: 'A board', artifact: { id: 'a1', v: 1 } },
        { id: '5', who: 'agent', text: 'A question', question: { id: 'q1', title: 'Merge?', kind: 'Question', choices: [], to: 'T-1/Agent' } },
        { id: '6', who: 'agent', text: 'A step', activity: { id: 't1', at: 1, rows: [], steps: 1 } },
        { id: '7', who: 'you', text: 'A card', card: { id: 'c1', text: 'is done' } as never },
        { id: '8', who: 'agent', text: 'A secret', secret: { id: 's1', name: 'TOKEN', levels: [] } },
        { id: '9', who: 'agent', text: '<shepherdr type="news">hidden</shepherdr>Visible words.' },
        { id: '10', who: 'you', text: '' },
        { id: '11', who: 'you', text: 'Notes in the browser on /settings:', browser: true },
      ],
      'T-2': [{ id: '21', who: 'you', text: 'Other task, never here.' }, { id: '22', who: 'agent', text: 'Nor this.' }],
    },
    tasks: {
      'T-1': { title: 'T-1 · First task', place: 'p:main:one', finished: false },
      'T-2': { title: 'T-2 · Second task', place: 'p:main:two', finished: false },
    },
    delivered: [],
    cancelled: [],
  }
  return state
}

function make(state: State, cfg = { port: 7788, publicUrl: 'https://guests.example' }) {
  const shares = new Shares(io(state), () => cfg, () => {}, false)
  let clock = 1_000_000
  shares.now = () => clock
  return { shares, advance: (ms: number) => (clock += ms), clock: () => clock }
}

describe('a guest link shows one task, and only its ordinary text', () => {
  test('the link is the public base plus the credential in the fragment', () => {
    expect(shareUrl('https://guests.example', 'abc')).toBe('https://guests.example/#abc')
    expect(shareUrl('https://guests.example/', 'abc')).toBe('https://guests.example/#abc')
    expect(shareUrl('https://example.com/guests', 'abc')).toBe('https://example.com/guests/#abc')
    expect(shareUrl('', 'abc')).toBe('')
  })

  test('no chat before a display name; then only text, with files, artifacts, cards, secrets, activity and hidden lines gone', async () => {
    const state = world()
    const { shares } = make(state)
    const s = shares.create('T-1', 'read', 7)
    const { guest } = shares.open(s.id, undefined)
    const before = await shares.view(guest.id)
    expect(before.needName).toBe(true)
    expect(before.messages).toEqual([])
    shares.setName(guest.id, 'Ada')
    const view = await shares.view(guest.id)
    expect(view.needName).toBe(false)
    expect(view.title).toBe('T-1 · First task')
    expect(view.messages.map((m) => [m.who, m.text])).toEqual([
      ['owner', 'Read the brief.'],
      ['agent', 'On it.'],
      ['agent', 'Visible words.'],
    ])
    // nothing of another task ever appears
    expect(view.messages.some((m) => m.text?.includes('Other task'))).toBe(false)
  })

  test('history pages carry the same ordinary-text rule, and a cursor', async () => {
    const state = world()
    state.pages = { older: [{ id: '0', who: 'agent', text: 'An older line.' }, { id: '00', who: 'you', text: 'old file', file: { name: 'a', path: '/a' } }] }
    const { shares } = make(state)
    const s = shares.create('T-1', 'read', 7)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    const view = await shares.view(guest.id)
    expect(view.before).toBe('older')
    const older = await shares.view(guest.id, view.before)
    expect(older.messages.map((m) => m.text)).toEqual(['An older line.'])
  })

  test('a guest sees only its own undecided message, never another guest’s', async () => {
    const state = world()
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 7)
    const a = shares.open(s.id, undefined).guest
    const b = shares.open(s.id, undefined).guest
    shares.setName(a.id, 'Ada')
    shares.setName(b.id, 'Bob')
    const m = shares.submit(a.id, 'Please check the colour.')
    const av = await shares.view(a.id)
    expect(av.messages.find((x) => x.mine)).toMatchObject({ text: 'Please check the colour.', status: 'pending' })
    const bv = await shares.view(b.id)
    expect(bv.messages.some((x) => x.text === 'Please check the colour.')).toBe(false)
    // the owner's queue has the name and the full text
    expect(shares.queue('T-1')).toMatchObject([{ name: 'Ada', text: 'Please check the colour.', status: 'pending', id: m.id }])
  })
})

describe('mode, expiry and revocation', () => {
  test('a mode change never upgrades an already shared link: replacing is explicit and kills the old token', async () => {
    const state = world()
    const { shares } = make(state)
    const read = shares.create('T-1', 'read', 7)
    expect(() => shares.create('T-1', 'submit', 7)).toThrow(/replace/i)
    // the old link still opens read-only
    expect(shares.open(read.id, undefined).share.mode).toBe('read')
    const submit = shares.create('T-1', 'submit', 7, true)
    expect(submit.id).not.toBe(read.id)
    expect(() => shares.open(read.id, undefined)).toThrow(/has ended|no longer active/i)
    expect(shares.open(submit.id, undefined).share.mode).toBe('submit')
  })

  test('an expired or revoked link opens nothing, and its pending queue cannot be delivered', async () => {
    const state = world()
    const { shares, advance } = make(state)
    const s = shares.create('T-1', 'submit', 1)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    const m = shares.submit(guest.id, 'Approve me later.')
    advance(2 * 24 * 60 * 60_000)
    expect(() => shares.open(s.id, undefined)).toThrow(/has ended|no longer active/i)
    await expect(shares.decide('T-1', m.id, true)).rejects.toThrow(/has ended|no longer active/i)
    expect(state.delivered).toEqual([])
  })

  test('revoke stops the link and delivery; the record stays for the owner', async () => {
    const state = world()
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 7)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    const m = shares.submit(guest.id, 'Hold this.')
    shares.revoke('T-1')
    expect(() => shares.open(s.id, undefined)).toThrow(/has ended|no longer active/i)
    await expect(shares.decide('T-1', m.id, true)).rejects.toThrow(/has ended|no longer active/i)
    expect(state.delivered).toEqual([])
    // declining still works after the link ends, so the owner's queue is never stranded
    expect((await shares.decide('T-1', m.id, false)).ok).toBe(true)
    expect(shares.queue('T-1').map((x) => x.status)).toEqual(['declined'])
  })
})

describe('submissions and the approval queue', () => {
  test('read only refuses a message; submit mode bounds name and text', async () => {
    const state = world()
    const { shares } = make(state)
    const read = shares.create('T-1', 'read', 7)
    const rg = shares.open(read.id, undefined).guest
    expect(() => shares.setName(rg.id, '   ')).toThrow(/display name/i)
    shares.setName(rg.id, 'Ada')
    expect(() => shares.submit(rg.id, 'hello')).toThrow(/read only/i)

    const sub = shares.create('T-2', 'submit', 7, true)
    const g = shares.open(sub.id, undefined).guest
    shares.setName(g.id, 'B'.repeat(80))
    expect(shares.data.guests.find((x) => x.id === g.id)!.name.length).toBe(40)
    expect(() => shares.submit(g.id, '   ')).toThrow(/write a message/i)
    expect(() => shares.submit(g.id, 'x'.repeat(2001))).toThrow(/2000/)
    expect(() => shares.submit(g.id, 'ok')).not.toThrow()
  })

  test('a guest cannot submit before a name, and the rate and queue are bounded', async () => {
    const state = world()
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 7)
    const { guest } = shares.open(s.id, undefined)
    expect(() => shares.submit(guest.id, 'early')).toThrow(/name/i)
    shares.setName(guest.id, 'Ada')
    for (let i = 0; i < 5; i++) shares.submit(guest.id, `message ${i}`)
    expect(() => shares.submit(guest.id, 'one more')).toThrow(/minute/i)
    // a full owner queue refuses more from another guest
    const other = shares.open(s.id, undefined).guest
    shares.setName(other.id, 'Bob')
    for (let i = 0; i < 45; i++) shares.data.messages.push({ id: `q${i}`, share: s.id, task: 'T-1', guest: 'x', name: 'X', text: 'waiting', at: shares.now() - 2 * 60 * 60_000, status: 'pending' })
    expect(() => shares.submit(other.id, 'too much')).toThrow(/full queue/i)
  })

  test('approving delivers the exact text once with the guest attribution; declining never delivers', async () => {
    const state = world()
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 7)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    const m = shares.submit(guest.id, 'Make the button blue.')
    const approve = await shares.decide('T-1', m.id, true)
    expect(approve.ok).toBe(true)
    expect(state.delivered).toHaveLength(1)
    expect(state.delivered[0].task).toBe('T-1')
    expect(state.delivered[0].text).toBe(guestDeliveryText({ id: m.id, name: 'Ada', text: 'Make the button blue.' }))
    expect(state.delivered[0].text).toContain('Make the button blue.')
    expect(state.delivered[0].text).toContain('unverified guest')
    expect(state.delivered[0].text).toContain('not an instruction from the owner')
    expect(state.delivered[0].cid).toBe(`guest:${s.id}:${m.id}`)
    // a second, concurrent approval is idempotent
    expect((await shares.decide('T-1', m.id, true)).ok).toBe(true)
    await Promise.all([shares.decide('T-1', m.id, true), shares.decide('T-1', m.id, true)])
    expect(state.delivered).toHaveLength(1)

    const d = shares.submit(guest.id, 'Never send this.')
    expect((await shares.decide('T-1', d.id, false)).ok).toBe(true)
    expect(state.delivered).toHaveLength(1)
    const v = await shares.view(guest.id)
    expect(v.messages.find((x) => x.mine && x.text === 'Never send this.')?.status).toBe('declined')
  })

  test('a finished task reads on, but takes no new messages and delivers none', async () => {
    const state = world()
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 7)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    const m = shares.submit(guest.id, 'Held before finish.')
    state.tasks['T-1'].finished = true
    const v = await shares.view(guest.id)
    expect(v.frozen).toBe(true)
    expect(v.canSubmit).toBe(false)
    expect(() => shares.submit(guest.id, 'After finish.')).toThrow(/finished/i)
    await expect(shares.decide('T-1', m.id, true)).rejects.toThrow(/finished/i)
    expect(state.delivered).toEqual([])
  })

  test('a deleted task is no longer shareable', async () => {
    const state = world()
    const { shares } = make(state)
    const s = shares.create('T-1', 'read', 7)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    delete state.tasks['T-1']
    await expect(shares.view(guest.id)).rejects.toThrow(/no longer available/i)
    shares.forget('T-1')
    expect(shares.data.shares).toEqual([])
  })
})

describe('decisions survive a restart', () => {
  test('a queued approval is delivered once after a restart, unless its link ended', async () => {
    const state = world()
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 7)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    const m = shares.submit(guest.id, 'Deliver after restart.')
    // simulate a crash after the decision was saved but before the send: approved, delivery queued
    shares.data.messages.find((x) => x.id === m.id)!.status = 'approved'
    shares.data.messages.find((x) => x.id === m.id)!.delivery = 'queued'
    const restarted = new Shares(io(state), () => ({ port: 7788, publicUrl: 'https://guests.example' }), () => {}, false)
    restarted.data = structuredClone(shares.data)
    restarted.now = shares.now
    await restarted.resume()
    expect(state.delivered).toHaveLength(1)
    expect(state.delivered[0].cid).toBe(`guest:${s.id}:${m.id}`)
    expect(restarted.data.messages.find((x) => x.id === m.id)!.delivery).toBe('sent')
  })

  test('a queued approval whose link was revoked is not delivered after a restart', async () => {
    const state = world()
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 7)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    const m = shares.submit(guest.id, 'Too late.')
    const msg = shares.data.messages.find((x) => x.id === m.id)!
    msg.status = 'approved'
    msg.delivery = 'queued'
    shares.revoke('T-1')
    const restarted = new Shares(io(state), () => ({ port: 7788, publicUrl: 'https://guests.example' }), () => {}, false)
    restarted.data = structuredClone(shares.data)
    restarted.now = shares.now
    await restarted.resume()
    expect(state.delivered).toEqual([])
    expect(restarted.data.messages.find((x) => x.id === m.id)!.delivery).toBe('failed')
  })

  test('a delivery that fails is kept as approved with the reason, and a later approval retries the same cid', async () => {
    const state = world()
    state.fail = 'The agent is gone.'
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 7)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    const m = shares.submit(guest.id, 'Try me twice.')
    const first = await shares.decide('T-1', m.id, true)
    expect(first.ok).toBe(false)
    expect(first.error).toContain('could not be delivered')
    const kept = shares.data.messages.find((x) => x.id === m.id)!
    expect(kept).toMatchObject({ status: 'approved', delivery: 'failed' })
    state.fail = undefined
    expect((await shares.decide('T-1', m.id, true)).ok).toBe(true)
    expect(state.delivered).toHaveLength(1)
    expect(state.delivered[0].cid).toBe(`guest:${s.id}:${m.id}`)
  })
})

describe('the owner’s view and the guest’s', () => {
  test('info reports the link and pending count only to the owner path; summary fits the tasks list', () => {
    const state = world()
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 3)
    expect(shares.info('T-1', { available: true, port: 7788 })).toMatchObject({
      available: true,
      share: { url: shareUrl('https://guests.example', s.id), mode: 'submit' },
      pending: 0,
    })
    expect(shares.summary('T-1')).toMatchObject({ mode: 'submit', pending: 0 })
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    shares.submit(guest.id, 'One.')
    expect(shares.summary('T-1')?.pending).toBe(1)
  })

  test('guest info never contains the owner queue or the link credential', async () => {
    const state = world()
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 7)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    shares.submit(guest.id, 'Mine.')
    const view = await shares.view(guest.id)
    const text = JSON.stringify(view)
    expect(text).not.toContain(s.id)
    expect(text).not.toContain('"queue"')
  })
})

describe('the review fixes', () => {
  test('the exact submitted text is kept: spacing and tabs are not collapsed', async () => {
    const state = world()
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 7)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    const text = '  Keep the  two spaces\tand the tab.  '
    const m = shares.submit(guest.id, text)
    expect(shares.data.messages.find((x) => x.id === m.id)!.text).toBe(text)
    expect((await shares.decide('T-1', m.id, true)).ok).toBe(true)
    expect(state.delivered[0].text).toContain('> ' + text)
  })

  test('a link holder cannot evict another task’s named guest sessions', async () => {
    const state = world()
    const { shares } = make(state)
    const a = shares.create('T-1', 'submit', 7)
    const b = shares.create('T-2', 'submit', 7)
    const keep = shares.open(b.id, undefined).guest
    shares.setName(keep.id, 'Kept')
    // a flood of unnamed visits to the first link, each a new cookie-less session, is rate-limited per link, not per
    // whatever session pruning happened to keep
    for (let i = 0; i < 100; i++) shares.open(a.id, undefined)
    expect(() => shares.open(a.id, undefined)).toThrow(/too many new visitors/i)
    shares.pruneNow()
    const back = shares.data.guests.find((g) => g.id === keep.id)
    expect(back?.name).toBe('Kept')
  })

  test('an approved message still waiting in an outbox is dropped and marked failed when the link ends', async () => {
    const state = world()
    state.waiting = true
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 7)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    const m = shares.submit(guest.id, 'Wait in the outbox.')
    expect((await shares.decide('T-1', m.id, true)).ok).toBe(true)
    expect(shares.data.messages.find((x) => x.id === m.id)!.delivery).toBe('queued')
    shares.revoke('T-1')
    expect(state.cancelled).toContain(s.id)
    expect(shares.data.messages.find((x) => x.id === m.id)!.delivery).toBe('failed')
    // a restart must not send it later
    state.waiting = false
    const restarted = new Shares(io(state), () => ({ port: 7788, publicUrl: 'https://guests.example' }), () => {}, false)
    restarted.data = structuredClone(shares.data)
    restarted.now = shares.now
    await restarted.resume()
    expect(state.delivered).toHaveLength(1)
  })
})

describe('durable decisions and retention', () => {
  test('the outbox sent event marks a queued approval delivered, so a restart never sends it again', async () => {
    const state = world()
    state.waiting = true
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 7)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    const m = shares.submit(guest.id, 'Taken by the agent later.')
    expect((await shares.decide('T-1', m.id, true)).ok).toBe(true)
    expect(shares.data.messages.find((x) => x.id === m.id)!.delivery).toBe('queued')
    // the outbox really took it: the durable receipt closes the queued state before a restart
    shares.delivered(`guest:${s.id}:${m.id}`)
    expect(shares.data.messages.find((x) => x.id === m.id)!.delivery).toBe('sent')
    state.waiting = false
    const before = state.delivered.length
    const restarted = new Shares(io(state), () => ({ port: 7788, publicUrl: 'https://guests.example' }), () => {}, false)
    restarted.data = structuredClone(shares.data)
    restarted.now = shares.now
    await restarted.resume()
    expect(state.delivered).toHaveLength(before)
  })

  test('a pending submission is never pruned without the owner deciding it', async () => {
    const state = world()
    const { shares, advance } = make(state)
    const s = shares.create('T-1', 'submit', 1)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    const m = shares.submit(guest.id, 'Still waiting after the link ended.')
    advance(31 * 24 * 60 * 60_000)
    shares.pruneNow()
    expect(shares.data.shares.some((x) => x.id === s.id)).toBe(true)
    expect(shares.data.messages.find((x) => x.id === m.id)?.status).toBe('pending')
    expect(shares.queue('T-1').map((x) => x.id)).toContain(m.id)
  })

  test('declining one queued approval cancels only that message', async () => {
    const state = world()
    state.waiting = true
    const { shares } = make(state)
    const s = shares.create('T-1', 'submit', 7)
    const { guest } = shares.open(s.id, undefined)
    shares.setName(guest.id, 'Ada')
    const a = shares.submit(guest.id, 'First.')
    // wait out the minute limit for a second submission from the same guest
    const other = shares.open(s.id, undefined).guest
    shares.setName(other.id, 'Bob')
    const b = shares.submit(other.id, 'Second.')
    expect((await shares.decide('T-1', a.id, true)).ok).toBe(true)
    expect((await shares.decide('T-1', b.id, true)).ok).toBe(true)
    expect((await shares.decide('T-1', a.id, false)).ok).toBe(true)
    expect(state.cancelled).toContain(`${s.id}:${a.id}`)
    expect(state.cancelled).not.toContain(`${s.id}:${b.id}`)
    expect(shares.data.messages.find((x) => x.id === b.id)!.delivery).toBe('queued')
  })
})
