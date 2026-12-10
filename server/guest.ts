// The separate guest listener: a dedicated loopback port for the human's relay, opt-in and off by default. It serves
// one minimal page and the few guest operations, and knows nothing of the private app's router, bundles, APIs or
// WebSockets. Every request checks the link again (mode, task, expiry, revocation), every response is uncached, and the
// credential arrives in the link's fragment, never in a request line, log or Referer.
import { randomBytes } from 'node:crypto'
import { guestConfigProblem, type GuestConfig, type GuestStatus, type GuestView, type Shares } from './shares.ts'

const COOKIE = 'shep_guest'
const MAX_BODY = 16_384
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow, noarchive, nosnippet">
<meta name="referrer" content="no-referrer">
<title>Shared task</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#17181a;--fg2:#5c6066;--fg3:#8b9097;--line:#e5e7ea;--well:#f4f5f6;--bubble:#eef1f4;--accent:#c2410c;--need:#b42318;--focus:#2563eb}
@media (prefers-color-scheme:dark){:root{--bg:#111214;--fg:#eceef0;--fg2:#a6abb1;--fg3:#7b8188;--line:#2a2d31;--well:#191b1e;--bubble:#202328;--accent:#fb923c;--need:#f97066;--focus:#60a5fa}}
*{box-sizing:border-box}
html,body{margin:0;min-height:100%;background:var(--bg);color:var(--fg);font:16px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
body{display:flex;justify-content:center;padding:0 0 env(safe-area-inset-bottom)}
main{display:flex;flex-direction:column;width:100%;max-width:760px;min-height:100dvh;padding:0 16px}
header{position:sticky;top:0;z-index:1;background:var(--bg);padding:14px 0 10px;border-bottom:1px solid var(--line)}
h1{margin:0;font-size:1.05rem;font-weight:650;overflow-wrap:anywhere}
.meta{display:flex;flex-wrap:wrap;gap:6px 10px;margin-top:5px;color:var(--fg2);font-size:.8rem}
.tag{border:1px solid var(--line);border-radius:999px;padding:1px 8px;color:var(--fg2)}
.warn{margin:14px 0 0;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--well);color:var(--fg2);font-size:.85rem}
.notice{margin:12px 0;padding:10px 12px;border-radius:10px;background:var(--well);color:var(--fg2);font-size:.9rem}
.error{margin:12px 0;padding:10px 12px;border-radius:10px;background:color-mix(in srgb,var(--need) 12%,transparent);color:var(--need);font-size:.9rem}
section{margin:14px 0 0;padding:12px;border:1px solid var(--line);border-radius:12px}
label{display:block;font-weight:600;font-size:.9rem;margin-bottom:6px}
input,textarea,button{font:inherit;color:inherit}
input,textarea{width:100%;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:9px 11px}
textarea{min-height:88px;resize:vertical}
button{cursor:pointer;border:1px solid var(--line);border-radius:999px;padding:8px 14px;background:var(--well);font-weight:600}
button.primary{background:var(--fg);color:var(--bg);border-color:var(--fg)}
button:disabled{opacity:.5;cursor:default}
.row{display:flex;gap:8px;justify-content:flex-end;margin-top:10px;flex-wrap:wrap}
.list{display:flex;flex-direction:column;gap:10px;padding:14px 0 8px}
.msg{max-width:92%;padding:8px 11px;border-radius:12px;border:1px solid var(--line)}
.msg .who{font-size:.72rem;color:var(--fg3);margin-bottom:3px;font-weight:600;text-transform:none}
.msg .text{white-space:pre-wrap;overflow-wrap:anywhere}
.msg.owner{align-self:flex-end;background:var(--bubble);border-color:transparent}
.msg.agent{align-self:flex-start;background:transparent}
.msg.guest{align-self:flex-start;background:var(--well)}
.msg.guest .who{color:var(--accent)}
.msg.mine{align-self:flex-end;background:var(--bubble);border-color:transparent}
.msg .status{display:inline-block;margin-top:4px;font-size:.72rem;color:var(--fg3)}
.earlier{align-self:center;margin:2px 0 6px}
.composer{position:sticky;bottom:0;background:var(--bg);padding:10px 0 max(10px,env(safe-area-inset-bottom));border-top:1px solid var(--line);margin-top:auto}
.composer .count{text-align:right;color:var(--fg3);font-size:.72rem;margin-top:4px}
footer{padding:14px 0 22px;color:var(--fg3);font-size:.75rem;text-align:center}
a{color:var(--focus)}
@media (min-width:700px){body{padding:0}main{padding:0 24px}}
</style>
</head>
<body>
<main id="app" aria-live="polite"><div class="notice">Loading…</div></main>
<script>
(() => {
  'use strict'
  const app = document.getElementById('app')
  const token = () => (location.hash || '').replace(/^#/, '')
  const state = { view: null, messages: [], before: undefined, shown: false }

  const el = (tag, cls, text) => {
    const n = document.createElement(tag)
    if (cls) n.className = cls
    if (text !== undefined) n.textContent = text
    return n
  }
  const say = (text, kind) => {
    app.replaceChildren(el('div', kind || 'notice', text))
  }
  const when = (at) => {
    if (!at) return ''
    try { return new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) } catch { return '' }
  }
  const until = (at) => {
    try { return new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) } catch { return '' }
  }

  async function api(path, body) {
    const r = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'x-shepherdr-guest': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j.error || 'Something went wrong. Try again.')
    return j
  }

  function header(view) {
    const h = el('header')
    h.append(el('h1', '', view.title))
    const meta = el('div', 'meta')
    const mode = el('span', 'tag', view.mode === 'submit' ? 'Can submit messages' : 'Read only')
    meta.append(mode, el('span', '', 'Until ' + until(view.expiresAt)))
    h.append(meta)
    return h
  }

  function warning() {
    return el('p', 'warn', 'Anyone with this link can read this task\\u2019s existing and future shareable text. Guest names are unverified, and nothing here is the owner\\u2019s instruction.')
  }

  function nameForm(view) {
    const wrap = document.createDocumentFragment()
    wrap.append(header(view), warning())
    const box = el('section')
    const form = el('form')
    form.append(el('label', '', 'Your display name'))
    const input = el('input')
    input.id = 'name'
    input.name = 'name'
    input.maxLength = 40
    input.autocomplete = 'nickname'
    input.placeholder = 'Ada'
    input.required = true
    form.append(input)
    const row = el('div', 'row')
    const go = el('button', 'primary', 'Continue')
    go.type = 'submit'
    row.append(go)
    form.append(row)
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const name = input.value.trim()
      if (!name) return input.focus()
      go.disabled = true
      try {
        await api('g/name', { name })
        await load(true)
      } catch (err) {
        say(err.message, 'error')
      } finally { go.disabled = false }
    })
    box.append(form)
    wrap.append(box)
    wrap.append(footer())
    return wrap
  }

  function message(m) {
    const row = el('div', 'msg ' + (m.mine ? 'mine' : m.who))
    const who = m.who === 'owner' ? 'Owner' : m.who === 'agent' ? 'Agent' : (m.name || 'Guest') + ' \\u00b7 guest (unverified)' + (m.mine ? ' \\u00b7 you' : '')
    row.append(el('div', 'who', who))
    row.append(el('div', 'text', m.text))
    if (m.mine && m.status) {
      const status = m.status === 'pending' ? 'Waiting for the owner' : m.status === 'approved' ? 'Approved' : 'Declined'
      row.append(el('div', 'status', status + (m.at ? ' \\u00b7 ' + when(m.at) : '')))
    } else if (m.at) row.append(el('div', 'status', when(m.at)))
    return row
  }

  function chat(view) {
    const wrap = document.createDocumentFragment()
    wrap.append(header(view))
    if (view.frozen) wrap.append(el('div', 'notice', 'This task is finished. You can still read it until the link ends; new messages are not accepted.'))
    else if (!view.canSubmit) wrap.append(el('div', 'notice', view.noSubmit || 'This link does not take messages.'))
    const list = el('div', 'list')
    list.id = 'messages'
    if (view.before) {
      const earlier = el('button', 'earlier', 'Show earlier messages')
      earlier.type = 'button'
      earlier.addEventListener('click', () => load(false, earlier))
      list.append(earlier)
    }
    if (!state.messages.length) list.append(el('div', 'notice', 'No shareable text yet.'))
    for (const m of state.messages) list.append(message(m))
    wrap.append(list)
    if (view.canSubmit) wrap.append(composer(view))
    wrap.append(footer())
    return wrap
  }

  function footer() {
    const f = el('footer')
    f.append(el('div', '', 'Shared from Shepherdr \\u00b7 only this task\\u2019s text'))
    return f
  }

  function composer(view) {
    const form = el('form', 'composer')
    const box = el('textarea')
    box.id = 'composer'
    box.maxLength = 2000
    box.placeholder = 'Write a message for the owner to review'
    box.rows = 3
    const count = el('div', 'count', '0 / 2000')
    box.addEventListener('input', () => { count.textContent = box.value.length + ' / 2000' })
    form.append(box, count)
    const row = el('div', 'row')
    const go = el('button', 'primary', 'Send for approval')
    go.type = 'submit'
    row.append(go)
    form.append(row)
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const text = box.value
      if (!text.trim()) return box.focus()
      go.disabled = true
      try {
        await api('g/send', { text })
        box.value = ''
        count.textContent = '0 / 2000'
        await load(true)
      } catch (err) {
        const old = app.querySelector('.error')
        if (old) old.remove()
        app.append(el('div', 'error', err.message))
      } finally { go.disabled = false }
    })
    return form
  }

  function render(view) {
    state.view = view
    const draft = document.getElementById('composer')
    const kept = draft ? draft.value : ''
    app.replaceChildren()
    if (view.needName) app.append(nameForm(view))
    else app.append(chat(view))
    const box = document.getElementById('composer')
    if (box && kept) { box.value = kept; box.dispatchEvent(new Event('input')) }
    if (view.needName) document.getElementById('name')?.focus()
  }

  async function load(fresh, earlier, quiet) {
    try {
      if (fresh && earlier === undefined) {
        const view = await api('g/view')
        state.messages = view.messages
        state.before = view.before
        render(view)
        if (!quiet) scrollDown()
        return
      }
      if (earlier) {
        earlier.disabled = true
        const view = await api('g/view?before=' + encodeURIComponent(state.before || ''))
        const older = view.messages
        const seen = new Set(older.map((m) => m.id))
        state.messages = [...older, ...state.messages.filter((m) => !seen.has(m.id))]
        state.before = view.before
        render(view)
        const list = document.getElementById('messages')
        const at = list?.children[older.length]
        at?.scrollIntoView({ block: 'center' })
        return
      }
      const view = await api('g/view')
      const grew = view.messages.length !== state.messages.length
      // keep older pages already read: the poll replaces the recent window, never the history above it
      const first = view.messages.length ? view.messages[0].at ?? 0 : Infinity
      const kept = state.messages.filter((m) => !view.messages.some((x) => x.id === m.id) && (m.at ?? 0) < first)
      state.messages = [...kept, ...view.messages]
      state.before = view.before
      render(view)
      if (grew && !quiet) scrollDown()
    } catch (err) {
      if (!quiet) say(err.message, 'error')
      else showDead(err.message)
    }
  }

  function scrollDown() {
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' })
  }

  function showDead(text) {
    app.replaceChildren(el('div', 'error', text))
  }

  async function open() {
    const fresh = token()
    if (fresh) {
      try {
        const view = await api('g/open', { token: fresh })
        state.messages = view.messages
        state.before = view.before
        render(view)
        scrollDown()
      } catch (err) {
        say(err.message, 'error')
      }
      return
    }
    try {
      const view = await api('g/view')
      state.messages = view.messages
      state.before = view.before
      render(view)
      scrollDown()
    } catch {
      say('Open the guest link you were given.', 'notice')
    }
  }

  // keep the conversation current while the page is on screen; never fight a draft being typed
  setInterval(() => {
    if (document.hidden || !state.view || state.view.needName) return
    const box = document.getElementById('composer')
    if (box && box.value.trim()) return
    if (document.activeElement === box) return
    load(false, undefined, true)
  }, 12_000)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.view && !state.view.needName) load(false, undefined, true)
  })
  open()
  // another link on the same page: its token is a new fragment, so open it as a fresh visit
  addEventListener('hashchange', open)
})()
</script>
</body>
</html>`

const headers = () => ({
  'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
  pragma: 'no-cache',
  expires: '0',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
})

function json(v: unknown, status = 200, extra: Record<string, string> = {}) {
  return Response.json(v, { status, headers: { ...headers(), ...extra } })
}

function html(s: string, extra: Record<string, string> = {}) {
  return new Response(s, { headers: { 'content-type': 'text/html; charset=utf-8', ...headers(), ...extra } })
}

function cookieOf(req: Request) {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === COOKIE) return v.join('=')
  }
  return undefined
}

function setCookie(id: string | null, secure: boolean) {
  const base = `${COOKIE}=${id ?? ''}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${id ? COOKIE_MAX_AGE : 0}`
  return `${base}${secure ? '; Secure' : ''}`
}

/** a browser's own page may act; another site's request may not (and a mutation must carry the page's own header) */
function sameOrigin(req: Request) {
  if (req.headers.get('sec-fetch-site') === 'cross-site') return false
  const origin = req.headers.get('origin')
  if (!origin) return true
  try {
    return new URL(origin).host === req.headers.get('host')
  } catch {
    return false
  }
}

async function body(req: Request): Promise<Record<string, unknown>> {
  const length = Number(req.headers.get('content-length') ?? 0)
  if (length > MAX_BODY) throw Object.assign(new Error('Too large.'), { status: 413 })
  // bound the read itself: a chunked body without Content-Length is cut at the limit, never buffered whole first
  if (!req.body) return {}
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > MAX_BODY) {
      await reader.cancel().catch(() => undefined)
      throw Object.assign(new Error('Too large.'), { status: 413 })
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    bytes.set(c, at)
    at += c.byteLength
  }
  const text = new TextDecoder().decode(bytes)
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  } catch {
    throw Object.assign(new Error('Bad request.'), { status: 400 })
  }
}

function tokenOf(req: Request) {
  const m = (req.headers.get('authorization') ?? '').match(/^Bearer ([A-Za-z0-9_-]{20,128})$/)
  return m?.[1]
}

/** the guest listener, on its own loopback port; start/stop follows Settings → Guest links */
export class GuestServer {
  private server: ReturnType<typeof Bun.serve> | null = null
  private state: GuestStatus = { available: false, problem: 'Guest links are off.' }

  constructor(
    private shares: Shares,
    private config: () => GuestConfig = () => ({ port: null, publicUrl: '' }),
    private secure: () => boolean = () => false,
  ) {}

  get status() {
    return this.state
  }

  /** (re)start on the configured port; a bad setting or a taken port never takes the private app down */
  start() {
    const cfg = this.config()
    const problem = guestConfigProblem(cfg)
    if (problem || cfg.port === null) {
      this.stop()
      this.state = { available: false, problem: problem ?? 'Guest links are off.' }
      return
    }
    if (this.server && (cfg.port === 0 || this.state.port === cfg.port)) {
      this.state = { available: true, port: this.state.port ?? cfg.port }
      return
    }
    this.stop()
    try {
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: cfg.port,
        development: false,
        idleTimeout: 30,
        fetch: (req) => this.fetch(req),
        error: () => json({ error: 'Something went wrong.' }, 500),
      })
      this.server = server
      this.state = { available: true, port: server.port ?? cfg.port }
    } catch (e) {
      // the listener's own words already end in a full stop or a question mark
      const why = (e as Error).message.replace(/[.!?\s]+$/, '')
      this.state = { available: false, problem: `The guest port ${cfg.port} is not available: ${why}. The private app keeps running.` }
    }
  }

  /** a Settings change: off stops it, a new port moves it */
  reconfigure() {
    this.start()
  }

  stop() {
    try {
      this.server?.stop(true)
    } catch {
      /* already stopped */
    }
    this.server = null
  }

  private async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const path = url.pathname
    const secure = this.secure()
    try {
      if (!sameOrigin(req)) return json({ error: 'Not allowed.' }, 403)
      if ((path === '/' || path === '/index.html') && (req.method === 'GET' || req.method === 'HEAD')) return html(PAGE)
      if (path === '/g/open' && req.method === 'POST') {
        const b = await body(req)
        const token = tokenOf(req) ?? (typeof b.token === 'string' ? b.token : '')
        if (!token) return json({ error: 'Open the guest link you were given.' }, 401)
        const { guest } = this.shares.open(token, cookieOf(req))
        const view = await this.shares.view(guest.id)
        return json(view, 200, { 'set-cookie': setCookie(guest.id, secure) })
      }
      if (path === '/g/view' && req.method === 'GET') {
        const session = cookieOf(req)
        if (!session) return json({ error: 'Open the guest link you were given.' }, 401)
        return json(await this.shares.view(session, url.searchParams.get('before') ?? undefined))
      }
      if (path === '/g/name' && req.method === 'POST') {
        if (req.headers.get('x-shepherdr-guest') !== '1') return json({ error: 'Not allowed.' }, 403)
        const session = cookieOf(req)
        if (!session) return json({ error: 'Open the guest link you were given.' }, 401)
        const b = await body(req)
        const name = typeof b.name === 'string' ? b.name : ''
        this.shares.setName(session, name)
        return json(await this.shares.view(session), 200, { 'set-cookie': setCookie(session, secure) })
      }
      if (path === '/g/send' && req.method === 'POST') {
        if (req.headers.get('x-shepherdr-guest') !== '1') return json({ error: 'Not allowed.' }, 403)
        const session = cookieOf(req)
        if (!session) return json({ error: 'Open the guest link you were given.' }, 401)
        const b = await body(req)
        this.shares.submit(session, typeof b.text === 'string' ? b.text : '')
        return json(await this.shares.view(session))
      }
      if (path === '/g/leave' && req.method === 'POST') {
        if (req.headers.get('x-shepherdr-guest') !== '1') return json({ error: 'Not allowed.' }, 403)
        return json({ ok: true }, 200, { 'set-cookie': setCookie(null, secure) })
      }
      return json({ error: 'Not found.' }, 404)
    } catch (e) {
      const status = (e as { status?: number }).status
      // never echo internals: only a ShareError (one the shares module chose for a guest) carries its own words
      return json({ error: status ? (e as Error).message || 'Something went wrong.' : 'Something went wrong.' }, status ?? 500)
    }
  }
}

export { COOKIE, MAX_BODY }
