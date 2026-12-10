// The separate guest listener: one minimal page and guest operations only, no private routes, no cache, and a name
// before any chat. Isolated synthetic data and a real loopback port.
import { afterAll, describe, expect, test } from 'bun:test'
import type { Message } from '../shared/types.ts'
import { GuestServer } from '../server/guest.ts'
import { GuestConfig, Shares, shareUrl, type ShareIO } from '../server/shares.ts'

type State = {
  chats: Record<string, Message[]>
  tasks: Record<string, { title: string; place: string; finished: boolean }>
  delivered: { task: string; text: string; cid: string }[]
}

function io(state: State): ShareIO {
  return {
    page: async (task) => ({ messages: state.chats[task] ?? [] }),
    task: (id) => state.tasks[id],
    deliver: async (task, text, cid) => {
      state.delivered.push({ task, text, cid })
      // what the task log then holds, as live reads it back
      ;(state.chats[task] ??= []).push({ id: `d${state.delivered.length}`, who: 'you', text })
    },
    cancel: () => {},
  }
}

const cfg: GuestConfig = { port: 0, publicUrl: 'https://guests.example' }
const state: State = {
  chats: {
    'T-1': [
      { id: '1', who: 'you', text: 'The ordinary text.' },
      { id: '2', who: 'you', text: 'A picture', file: { name: 'private.png', path: '/tmp/private.png' } },
      { id: '3', who: 'agent', text: 'A board', artifact: { id: 'a1', v: 1 } },
    ],
    'T-2': [{ id: '4', who: 'you', text: 'Another task.' }],
  },
  tasks: {
    'T-1': { title: 'T-1 · First task', place: 'p:main:one', finished: false },
    'T-2': { title: 'T-2 · Second task', place: 'p:main:two', finished: false },
  },
  delivered: [],
}
const shares = new Shares(io(state), () => cfg, () => {}, false)
const guest = new GuestServer(shares, () => cfg)
guest.start()
const port = guest.status.port ?? 0
const base = `http://127.0.0.1:${port}`

afterAll(() => guest.stop())

const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0]

async function open(token: string) {
  const r = await fetch(`${base}/g/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-shepherdr-guest': '1' },
    body: JSON.stringify({ token }),
  })
  return { r, cookie: cookieOf(r), body: (await r.json()) as Record<string, unknown> }
}

async function view(cookie: string, before?: string) {
  const r = await fetch(`${base}/g/view${before ? `?before=${encodeURIComponent(before)}` : ''}`, { headers: { cookie } })
  return { r, body: (await r.json()) as Record<string, unknown> }
}

describe('the guest listener stands apart from the private app', () => {
  test('it serves only the guest page and guest calls, uncached', async () => {
    const page = await fetch(`${base}/`)
    expect(page.status).toBe(200)
    expect(page.headers.get('cache-control')).toContain('no-store')
    expect(page.headers.get('referrer-policy')).toBe('no-referrer')
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")
    const html = await page.text()
    expect(html).toContain('Shared task')
    expect(html).not.toContain('api/snapshot')
    for (const path of ['/api/snapshot', '/api/action', '/assets/app.js', '/api/ws']) {
      const r = await fetch(`${base}${path}`, { method: path === '/api/action' ? 'POST' : 'GET' })
      expect(r.status).toBe(404)
      expect(JSON.stringify(await r.json())).not.toContain('T-1')
    }
  })

  test('an oversized body is refused at the listener, before it is buffered whole', async () => {
    const big = await fetch(`${base}/g/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'x'.repeat(20_000) }),
    })
    expect(big.status).toBe(413)
  })

  test('a guest needs the link, and then a display name before any chat', async () => {
    expect((await fetch(`${base}/g/open`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401)
    const s = shares.create('T-1', 'read', 7)
    const { r, cookie, body } = await open(s.id)
    expect(r.status).toBe(200)
    expect(cookie).toStartWith('shep_guest=')
    expect(r.headers.get('cache-control')).toContain('no-store')
    expect(body).toMatchObject({ needName: true, messages: [] })
    const before = await view(cookie)
    expect(before.body).toMatchObject({ needName: true, messages: [], title: 'T-1 · First task' })
    expect(JSON.stringify(before.body)).not.toContain('ordinary text')

    const named = await fetch(`${base}/g/name`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-shepherdr-guest': '1' }, body: JSON.stringify({ name: 'Ada' }) })
    expect(named.status).toBe(200)
    expect((await named.json()) as Record<string, unknown>).toMatchObject({ needName: false })
    const after = await view(cookie)
    const messages = after.body.messages as { who: string; text: string }[]
    expect(messages.map((m) => m.text)).toEqual(['The ordinary text.'])
    expect(JSON.stringify(after.body)).not.toContain('private.png')
    expect(JSON.stringify(after.body)).not.toContain('A board')
    expect(JSON.stringify(after.body)).not.toContain('Another task')
  })

  test('read only refuses a message, and a mutation from another site is refused', async () => {
    const s = shares.create('T-1', 'read', 7, true)
    const { cookie } = await open(s.id)
    await fetch(`${base}/g/name`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-shepherdr-guest': '1' }, body: JSON.stringify({ name: 'Ada' }) })
    const send = await fetch(`${base}/g/send`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-shepherdr-guest': '1' }, body: JSON.stringify({ text: 'Hello' }) })
    expect(send.status).toBe(403)
    expect((await send.json()) as Record<string, unknown>).toMatchObject({ error: 'This link is read only.' })
    const cross = await fetch(`${base}/g/send`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-shepherdr-guest': '1', origin: 'https://evil.example' }, body: JSON.stringify({ text: 'Hello' }) })
    expect(cross.status).toBe(403)
  })
})

describe('a submitted message is moderated, then delivered once', () => {
  test('submitting only queues it; approving delivers it and the guest sees its state', async () => {
    const s = shares.create('T-2', 'submit', 7)
    const a = await open(s.id)
    await fetch(`${base}/g/name`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: a.cookie, 'x-shepherdr-guest': '1' }, body: JSON.stringify({ name: 'Ada' }) })
    const send = await fetch(`${base}/g/send`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: a.cookie, 'x-shepherdr-guest': '1' }, body: JSON.stringify({ text: 'Make it blue.' }) })
    expect(send.status).toBe(200)
    expect(state.delivered).toHaveLength(0)
    const pending = shares.queue('T-2')
    expect(pending).toMatchObject([{ name: 'Ada', text: 'Make it blue.', status: 'pending' }])

    // another guest never sees it
    const b = await open(s.id)
    await fetch(`${base}/g/name`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: b.cookie, 'x-shepherdr-guest': '1' }, body: JSON.stringify({ name: 'Bob' }) })
    expect(JSON.stringify((await view(b.cookie)).body)).not.toContain('Make it blue.')

    const m = pending[0]
    expect((await shares.decide('T-2', m.id, true)).ok).toBe(true)
    expect(state.delivered).toHaveLength(1)
    expect(state.delivered[0].text).toContain('Make it blue.')
    const av = await view(a.cookie)
    const list = av.body.messages as { mine?: boolean; who?: string; text: string; status?: string; name?: string }[]
    const mine = list.filter((x) => x.text === 'Make it blue.')
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ who: 'guest', name: 'Ada', text: 'Make it blue.', mine: true })
    expect(mine[0].status).toBe('approved')
  })

  test('revoking the link closes it at once, for reads and mutations', async () => {
    const s = shares.create('T-2', 'submit', 7, true)
    const { cookie } = await open(s.id)
    await fetch(`${base}/g/name`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-shepherdr-guest': '1' }, body: JSON.stringify({ name: 'Cy' }) })
    expect((await view(cookie)).r.status).toBe(200)
    shares.revoke('T-2')
    const gone = await view(cookie)
    expect(gone.r.status).toBe(410)
    expect(gone.body.error).toMatch(/no longer active/i)
    const send = await fetch(`${base}/g/send`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-shepherdr-guest': '1' }, body: JSON.stringify({ text: 'late' }) })
    expect(send.status).toBe(410)
  })

  test('a finished task is readable but takes nothing', async () => {
    const s = shares.create('T-1', 'submit', 7, true)
    const { cookie } = await open(s.id)
    await fetch(`${base}/g/name`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-shepherdr-guest': '1' }, body: JSON.stringify({ name: 'Di' }) })
    state.tasks['T-1'].finished = true
    const v = await view(cookie)
    expect(v.body).toMatchObject({ frozen: true, canSubmit: false })
    const send = await fetch(`${base}/g/send`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-shepherdr-guest': '1' }, body: JSON.stringify({ text: 'no' }) })
    expect(send.status).toBe(409)
  })
})

describe('links use the configured base, never a request header', () => {
  test('the URL is the explicit HTTPS base and the credential is in the fragment', () => {
    const s = shares.create('T-2', 'read', 7, true)
    const url = shareUrl(cfg.publicUrl, s.id)
    expect(url).toBe(`https://guests.example/#${s.id}`)
    expect(url.split('#')[1]).toBe(s.id)
    expect(url.includes('?')).toBe(false)
  })
})

describe('one /chat route through a prefix-stripping relay', () => {
  // a relay as the human's does it once: /chat/… goes to the listener with /chat stripped, and nothing else does
  const relay = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const u = new URL(req.url)
      if (u.pathname !== '/chat' && !u.pathname.startsWith('/chat/')) return new Response('not found', { status: 404 })
      const rest = u.pathname.slice('/chat'.length) || '/'
      const headers = new Headers()
      for (const h of ['cookie', 'content-type', 'x-shepherdr-guest']) {
        const v = req.headers.get(h)
        if (v) headers.set(h, v)
      }
      return fetch(`${base}${rest}${u.search}`, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text(),
      })
    },
  })
  afterAll(() => relay.stop(true))
  const at = (path: string) => `http://127.0.0.1:${relay.port}${path}`
  const chatBase = () => `http://127.0.0.1:${relay.port}/chat`

  test('a task link is one base under /chat, and the relay strips it to the listener’s own / and /g/ routes', async () => {
    const s = shares.create('T-1', 'read', 7, true)
    const link = shareUrl(chatBase(), s.id)
    expect(link).toBe(`${chatBase()}/#${s.id}`)
    expect(link.split('#')[0]).toBe(`${chatBase()}/`)

    const page = await fetch(at('/chat/'))
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('Shared task')

    const opened = await fetch(at('/chat/g/open'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: s.id }) })
    expect(opened.status).toBe(200)
    const cookie = cookieOf(opened)
    expect(cookie).toStartWith('shep_guest=')
    const v = await fetch(at('/chat/g/view'), { headers: { cookie } })
    expect(v.status).toBe(200)
    expect((await v.json()) as Record<string, unknown>).toMatchObject({ needName: true, title: 'T-1 · First task' })
  })

  test('the guest route still never reaches the private app', async () => {
    for (const path of ['/chat/api/snapshot', '/chat/api/action', '/chat/assets/app.js']) {
      const r = await fetch(at(path), { method: path.endsWith('action') ? 'POST' : 'GET' })
      expect(r.status).toBe(404)
      expect(JSON.stringify(await r.json())).not.toContain('T-1')
    }
    // and a path outside /chat is not the relay's to serve at all
    expect((await fetch(at('/api/snapshot'))).status).toBe(404)
  })
})
