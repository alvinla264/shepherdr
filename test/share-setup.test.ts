// Setting guest links up from a task's Share sheet, once for the machine: the suggested port and /chat base, what an
// invalid value refuses before anything is kept, a taken port's recovery, and the same base reused by every task.
// Synthetic data, a real loopback listener on a free port.
import { describe, expect, test } from 'bun:test'
import { DemoWorld } from '../server/demo/world.ts'
import { SHARE_DAYS, Shares, shareUrl, setupProblem, suggestGuestBase, type ShareIO, type ShareInfo } from '../server/shares.ts'

describe('a setup the sheet can keep', () => {
  test('a dedicated port and an HTTPS address ending in /chat', () => {
    expect(setupProblem({ port: '7788', publicUrl: 'https://relay.example/chat' })).toBeUndefined()
    // an existing path kept as it is: no forced migration to /chat
    expect(setupProblem({ port: '7788', publicUrl: 'https://relay.example/shepherdr-guests' })).toBeUndefined()
    expect(setupProblem({ port: '7788', publicUrl: 'https://relay.example' })).toBeUndefined()
  })

  test('a missing port, the app’s own port, a missing address, plain http and loopback are refused', () => {
    expect(setupProblem({ port: '', publicUrl: 'https://relay.example/chat' })).toContain('guest port')
    expect(setupProblem({ port: 'off', publicUrl: 'https://relay.example/chat' })).toContain('guest port')
    expect(setupProblem({ port: '80', publicUrl: 'https://relay.example/chat' })).toContain('1024 to 65535')
    expect(setupProblem({ port: '7788', publicUrl: '' })).toContain('HTTPS address')
    expect(setupProblem({ port: '7788', publicUrl: 'http://relay.example/chat' })).toContain('https')
    expect(setupProblem({ port: '7788', publicUrl: 'https://localhost/chat' })).toContain('loopback')
    expect(setupProblem({ port: '7788', publicUrl: 'https://127.0.0.1/chat' })).toContain('loopback')
    expect(setupProblem({ port: '7788', publicUrl: 'https://relay.example/chat?x=1' })).toContain('without a name')
  })
})

describe('the address the sheet suggests', () => {
  test('an explicitly set web address gets the one /chat route, under its own path', () => {
    expect(suggestGuestBase('https://relay.example')).toBe('https://relay.example/chat')
    expect(suggestGuestBase('https://relay.example/')).toBe('https://relay.example/chat')
    expect(suggestGuestBase('https://relay.example/shepherdr')).toBe('https://relay.example/shepherdr/chat')
    expect(suggestGuestBase('https://relay.example/chat')).toBe('https://relay.example/chat')
  })

  test('nothing from plain http, a loopback name, or no address at all', () => {
    expect(suggestGuestBase('http://relay.example')).toBe('')
    expect(suggestGuestBase('https://localhost:9000')).toBe('')
    expect(suggestGuestBase('https://127.0.0.1')).toBe('')
    expect(suggestGuestBase('')).toBe('')
  })
})

describe('what the owner’s sheet starts from', () => {
  const io = (web: string): ShareIO => ({
    page: async () => ({ messages: [] }),
    task: () => ({ title: 'T-1 · First task', place: 'p:one', finished: false }),
    deliver: async () => {},
    cancel: () => {},
    webBase: () => web,
  })

  test('an unconfigured machine proposes 7788 and the web address’s /chat route, marked as a suggestion', () => {
    const shares = new Shares(io('https://relay.example'), () => ({ port: null, publicUrl: '' }), () => {}, false)
    const info = shares.info('T-1', { available: false, problem: 'Guest links are off.' })
    expect(info.setup).toMatchObject({
      port: '',
      base: '',
      suggestPort: 7788,
      suggestBase: 'https://relay.example/chat',
      fromWeb: true,
    })
    expect(info.port).toBeUndefined()
  })

  test('an existing guest base is kept as it is, never migrated to /chat', () => {
    const shares = new Shares(io('https://private.example'), () => ({ port: 7788, publicUrl: 'https://guests.example' }), () => {}, false)
    const info = shares.info('T-1', { available: true, port: 7788 })
    expect(info.setup).toMatchObject({ port: '7788', base: 'https://guests.example', suggestBase: 'https://guests.example', fromWeb: false })
    expect(info.port).toBe(7788)
  })

  test('a loopback web address is no suggestion', () => {
    const shares = new Shares(io('https://127.0.0.1:9000'), () => ({ port: null, publicUrl: '' }), () => {}, false)
    expect(shares.info('T-1').setup).toMatchObject({ suggestBase: '', fromWeb: false })
  })
})

describe('setting it up from the sheet, machine-wide', () => {
  /** a loopback port nothing holds now */
  const freePort = () => {
    const held = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
    const port = held.port!
    held.stop(true)
    return port
  }

  test('a taken port says so and keeps the private app up; changing it starts the listener, and every task uses one base', async () => {
    const world = new DemoWorld()
    world.guest = { port: null, publicUrl: '' }
    const taken = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
    const busy = taken.port!
    try {
      const first = (await world.act({ type: 'share-setup', task: 'HP-201', port: String(busy), publicUrl: 'https://relay.example/chat' })) as ShareInfo
      expect(first.ok).not.toBe(false)
      expect(first.available).toBe(false)
      expect(first.problem).toContain(String(busy))
      // the value is kept as chosen; only the listener failed, and the app is untouched
      expect(world.stores['vm-str'].get('guest.port')).toBe(String(busy))
      taken.stop(true)
      // the owner fixes it in the sheet: another port, and the listener comes up
      const port = freePort()
      const second = (await world.act({ type: 'share-setup', task: 'HP-201', port: String(port), publicUrl: 'https://relay.example/chat' })) as ShareInfo
      expect(second).toMatchObject({ available: true, port })
      expect(world.stores['vm-str'].get('guest.publicUrl')).toBe('https://relay.example/chat')
      // another task's link is built from the same machine-wide base at once
      const made = (await world.act({ type: 'share-create', task: 'GTM-15', mode: 'read', days: SHARE_DAYS })) as ShareInfo
      expect(made.share?.url).toStartWith('https://relay.example/chat/#')
      expect(made.share?.url).toContain('/#')
    } finally {
      taken.stop(true)
      world.stop()
    }
  })

  test('an invalid setup is refused whole: neither value changes', async () => {
    const world = new DemoWorld()
    world.guest = { port: 7788, publicUrl: 'https://guests.example' }
    const before = { ...world.guest }
    try {
      const bad = await world.act({ type: 'share-setup', task: 'HP-201', port: '7789', publicUrl: 'http://relay.example/chat' })
      expect(bad).toMatchObject({ ok: false })
      expect(world.stores['vm-str'].get('guest.port')).not.toBe('7789')
      expect(world.stores['vm-str'].get('guest.publicUrl')).toBe('')
      expect(world.guest).toEqual(before)
      // a link is still built from the base that was already there, unchanged
      expect(shareUrl(before.publicUrl, 'token')).toBe('https://guests.example/#token')
    } finally {
      world.stop()
    }
  })
})
