// A space's own side panel: a Browser and a read-only Files, beside its coordinator chat and reached from it, not tied
// to any task (layout.ts). The Browser is the space's own session, and its regular coordinator drives it.
import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Browsers, browserEnv, handbackMark, holdMark, isSpaceSession, profileOf, spaceSession } from '../server/live/browser.ts'
import { fakeAgentBrowser } from './fake-agent-browser.ts'
import { layout, until } from './layout.ts'

const { browser, world, server } = await layout()

/** the shipped check both agent-browser wrappers run, as the space's coordinator's own terminal would run it */
const runHeld = (session: string, args: string[]) =>
  Bun.spawnSync(['sh', join(import.meta.dir, '..', 'bin', 'browser-hold'), ...args], { env: { ...process.env, AGENT_BROWSER_PROFILE: profileOf(session) }, stdout: 'pipe', stderr: 'pipe' })

describe.skipIf(!browser)("a space's own side panel", () => {
  const space = () => `http://127.0.0.1:${server!.port}/?place=p:vm-str:gtm`

  /** a stand-in agent-browser on the space's machine, as a task's panel tests use one; a space's browser belongs to its
   *  regular coordinator, a task's to its agent, and a space on Autopilot to nobody (as live) */
  function fakeBrowser(o: { tell?: (session: string, text: string) => void } = {}) {
    const fake = fakeAgentBrowser()
    const was = world.browsers
    const b = new Browsers({
      bin: fake.bin,
      env: (session) => ({ ...browserEnv(session), AGENT_BROWSER_NAMESPACE: 'layout-test', ...fake.env }),
      host: 'vm-str',
      user: () => 'Elias',
      owner: (session) => {
        if (!isSpaceSession(session)) return 'agent'
        const p = world.places.find((x) => spaceSession(x.id) === session)
        return p && p.mode !== 'autopilot' ? 'coordinator' : 'none'
      },
      working: () => false,
      tell: (session, text) => o.tell?.(session, text),
    })
    world.browsers = b
    return { fake, b, done: () => ((world.browsers = was), fake.stop()) }
  }

  test('at phone width its chat has Browser and Files, and a page opens in the space’s own browser', async () => {
    const { fake, b, done } = fakeBrowser()
    try {
      await until(async () => b.status().ready, (ok) => ok)
      const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
      await page.goto(space())
      await page.getByRole('button', { name: 'Menu', exact: true }).click()
      const menu = page.getByRole('menu', { name: 'Menu' })
      await menu.waitFor()
      const rows = await menu.getByRole('menuitem').allTextContents()
      // the space's own two, beside the chat's other rows
      expect(rows).toContain('Browser')
      expect(rows).toContain('Files')
      await menu.getByRole('menuitem', { name: 'Browser', exact: true }).click()
      await page.getByRole('dialog', { name: /^Browser · / }).waitFor()
      // the Servers list is the machine that runs the space, and the space's own folder is marked
      await page.getByRole('button', { name: 'Servers on this space’s machine' }).click()
      const list = page.locator('section[aria-label="Local servers"]')
      const port = list.getByRole('button', { name: 'Open http://127.0.0.1:5173 (vite)' })
      await port.waitFor()
      expect(await list.getByRole('button', { name: /3000/ }).textContent()).toContain('This space')
      await port.click()
      const opened = await until(async () => fake.cdpCalls.some((c) => c.method === 'Page.navigate' && c.params.url === 'http://127.0.0.1:5173'), (ok) => ok)
      expect(opened).toBe(true)
      // every command went to the space's session, never a task's
      const session = spaceSession('p:vm-str:gtm')
      expect(session).not.toMatch(/^[A-Za-z0-9]+-\d+$/)
      expect(fake.calls().length).toBeGreaterThan(0)
      expect(fake.calls().every((c) => c.session === session)).toBe(true)
      await page.close()
    } finally {
      done()
    }
  }, 30_000)

  test('on a desktop its chat shows the panel with its two tabs, and Files reads the space’s folder', async () => {
    const page = await browser!.newPage({ viewport: { width: 1600, height: 900 } })
    await page.goto(space())
    await page.getByRole('button', { name: 'Menu', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Browser', exact: true }).click()
    const tabs = page.getByRole('tablist', { name: 'Space panel' }).getByRole('tab')
    await tabs.first().waitFor()
    expect(await tabs.allTextContents()).toEqual(['Browser', 'Files'])
    expect(await page.getByRole('tab', { name: 'Browser' }).getAttribute('aria-selected')).toBe('true')
    // the space's panel is its own column, named for what it is
    expect(await page.locator('#space-panel').count()).toBe(1)
    expect(await page.locator('#task-panel').count()).toBe(0)
    await page.getByRole('tab', { name: 'Files' }).click()
    const tree = page.locator('#space-panel').getByRole('tree', { name: 'Files' })
    await tree.getByRole('treeitem', { name: 'README.md' }).click()
    await page.locator('#space-panel').locator('.prose-doc').getByRole('heading', { name: 'gtm' }).waitFor()
    await page.getByRole('button', { name: 'Hide space panel', exact: true }).click()
    await page.getByRole('button', { name: 'Menu', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Files', exact: true }).click()
    await page.getByRole('tab', { name: 'Files', selected: true }).waitFor()
    await page.close()
  }, 30_000)

  test('on a desktop the bar says its coordinator drives it; take over, and its commands may read but not move the page', async () => {
    const { fake, b, done } = fakeBrowser()
    try {
      await until(async () => b.status().ready, (ok) => ok)
      const session = spaceSession('p:vm-str:gtm')
      const hold = holdMark(profileOf(session))
      const page = await browser!.newPage({ viewport: { width: 1600, height: 900 } })
      await page.goto(space())
      await page.getByRole('button', { name: 'Menu', exact: true }).click()
      await page.getByRole('menuitem', { name: 'Browser', exact: true }).click()
      await page.getByText('Coordinator is driving').waitFor()
      // its own command path: reading is fine while you drive and before, moving the page is not
      expect(existsSync(hold)).toBe(false)
      expect(runHeld(session, ['snapshot']).exitCode).toBe(0)
      await page.getByRole('button', { name: 'Take over' }).click()
      await page.getByText('You’re driving').waitFor()
      await page.getByText('· the coordinator waits').waitFor()
      // the marker its terminal's agent-browser commands read is there for this space's own profile
      const written = await until(async () => existsSync(hold), (on) => on, 5000)
      expect(written).toBe(true)
      expect(runHeld(session, ['snapshot']).exitCode).toBe(0)
      const click = runHeld(session, ['click', '#save'])
      expect(click.exitCode).toBe(9)
      expect(click.stderr.toString()).toContain('The human is driving this browser')
      // Hand back: the coordinator drives it again, and its next action waits for a fresh snapshot
      await page.getByRole('button', { name: 'Hand back' }).click()
      await page.getByText('Coordinator is driving').waitFor()
      expect(await until(async () => !existsSync(hold), (gone) => gone, 5000)).toBe(true)
      expect(existsSync(handbackMark(profileOf(session)))).toBe(true)
      expect(runHeld(session, ['click', '#save']).exitCode).toBe(10)
      expect(runHeld(session, ['snapshot']).exitCode).toBe(0)
      // every command went to the space's own session, never a task's
      expect(fake.calls().length).toBeGreaterThan(0)
      expect(fake.calls().every((c) => c.session === session)).toBe(true)
      await page.close()
    } finally {
      done()
    }
  }, 30_000)

  test('at phone width the Browser sheet says who drives it, and hands it back the same way', async () => {
    const { b, done } = fakeBrowser()
    try {
      await until(async () => b.status().ready, (ok) => ok)
      const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
      await page.goto(space())
      await page.getByRole('button', { name: 'Menu', exact: true }).click()
      await page.getByRole('menu', { name: 'Menu' }).getByRole('menuitem', { name: 'Browser', exact: true }).click()
      const sheet = page.getByRole('dialog', { name: /^Browser · / })
      await sheet.waitFor()
      await sheet.getByText('Coordinator is driving').waitFor()
      await sheet.getByRole('button', { name: 'Take over' }).click()
      await sheet.getByText('You’re driving').waitFor()
      await sheet.getByText('· the coordinator waits').waitFor()
      await sheet.getByRole('button', { name: 'Hand back' }).click()
      await sheet.getByText('Coordinator is driving').waitFor()
      await page.close()
    } finally {
      done()
    }
  }, 30_000)

  test('the coordinator started it with the panel closed: opening the panel joins that same page, not a blank one', async () => {
    const { fake, b, done } = fakeBrowser()
    try {
      await until(async () => b.status().ready, (ok) => ok)
      const session = spaceSession('p:vm-str:gtm')
      // the stand-in for the coordinator's own command, with the session its terminal has, and no panel open
      const ran = Bun.spawnSync([fake.bin, 'open', 'http://127.0.0.1:5173/gallery'], { env: { ...process.env, ...fake.env, ...browserEnv(session) }, stdout: 'pipe' })
      expect(ran.exitCode).toBe(0)
      const page = await browser!.newPage({ viewport: { width: 1600, height: 900 } })
      await page.goto(space())
      await page.getByRole('button', { name: 'Menu', exact: true }).click()
      await page.getByRole('menuitem', { name: 'Browser', exact: true }).click()
      await page.getByRole('application').waitFor()
      await page.getByText('Coordinator is driving').waitFor()
      // it joined the session that was already running: no second session, and no blank page opened over it
      expect(fake.calls().filter((c) => c.args[0] === 'open').map((c) => c.args[1])).toEqual(['http://127.0.0.1:5173/gallery'])
      expect(fake.calls().every((c) => c.session === session)).toBe(true)
      // the address bar is the page that session has (the one the coordinator opened), not about:blank or a new page
      const address = await until(async () => page.getByLabel('Address').inputValue(), (v) => v !== '', 5000)
      expect(address).toBe('127.0.0.1:5173/gallery')
      await page.close()
    } finally {
      done()
    }
  }, 30_000)

  test('a space on Autopilot, or one with nobody to drive it, says Nobody is driving and stays manual; another space is its own session', async () => {
    const { fake, b, done } = fakeBrowser()
    const gtm = world.places.find((p) => p.id === 'p:vm-str:gtm')!
    try {
      await until(async () => b.status().ready, (ok) => ok)
      gtm.mode = 'autopilot'
      const page = await browser!.newPage({ viewport: { width: 1600, height: 900 } })
      await page.goto(space())
      await page.getByRole('button', { name: 'Menu', exact: true }).click()
      await page.getByRole('menuitem', { name: 'Browser', exact: true }).click()
      await page.getByText('Nobody is driving').waitFor()
      await page.getByRole('button', { name: 'Take over' }).click()
      await page.getByText('You’re driving').waitFor()
      // nobody is waiting on it: Done, and nothing held over its commands
      await page.locator('#space-panel').getByRole('button', { name: 'Done', exact: true }).waitFor()
      expect(existsSync(holdMark(profileOf(spaceSession('p:vm-str:gtm'))))).toBe(false)
      await page.close()
      // a space on a regular one is its own session, never the other space's
      const other = spaceSession('p:vm-str:herdr-projects')
      const before = fake.calls().length
      const second = await browser!.newPage({ viewport: { width: 1600, height: 900 } })
      await second.goto(`http://127.0.0.1:${server!.port}/?place=p:vm-str:herdr-projects`)
      await second.getByRole('button', { name: 'Menu', exact: true }).click()
      await second.getByRole('menuitem', { name: 'Browser', exact: true }).click()
      await second.getByText('Coordinator is driving').waitFor()
      const mine = fake.calls().slice(before)
      expect(mine.length).toBeGreaterThan(0)
      expect(mine.every((c) => c.session === other)).toBe(true)
      await second.close()
    } finally {
      gtm.mode = 'regular'
      done()
    }
  }, 30_000)

  test('a space whose machine has no browser says why, with nothing started for it', async () => {
    const was = world.browsers
    world.browsers = null
    const page = await browser!.newPage({ viewport: { width: 1600, height: 900 } })
    try {
      await page.goto(space())
      await page.getByRole('button', { name: 'Menu', exact: true }).click()
      await page.getByRole('menuitem', { name: 'Browser', exact: true }).click()
      await page.getByText('The demo has no browser.').waitFor()
    } finally {
      world.browsers = was
      await page.close()
    }
  }, 30_000)
})
