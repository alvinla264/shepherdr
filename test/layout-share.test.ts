// A task's guest link, from its row's menu, at phone and desktop widths: the warning, the two modes, the expiry, and the
// link built from the configured public base (layout.ts; a real browser, the demo world).
import { afterAll, describe, expect, test } from 'bun:test'
import { layout } from './layout.ts'

const { browser, world, url } = await layout()
afterAll(() => world?.stop())

describe.skipIf(!browser)('sharing one task with guests', () => {
  test('the sheet warns before sharing and makes a link from the configured base (phone and desktop)', async () => {
    world.guest = { port: 0, publicUrl: 'https://guests.example' }
    world.startGuest()
    for (const [task, viewport] of [
      ['HP-201', { width: 390, height: 844 }],
      ['GTM-15', { width: 1440, height: 900 }],
    ] as const) {
      const page = await browser!.newPage({ viewport })
      try {
        await page.goto(url())
        // a phone opens the chat; its Tasks tab holds the rows
        if (viewport.width < 700) await page.getByRole('button', { name: /^Tasks/ }).click()
        const row = page.locator(`li[data-flip="${task}"]`)
        await row.waitFor()
        // the row's ⋯ is tucked away until the pointer is over the row
        await row.hover()
        await row.getByRole('button', { name: 'More for this task' }).click()
        await page.getByRole('menuitem', { name: 'Share with guests…' }).click()
        const sheet = page.getByRole('alertdialog')
        await sheet.waitFor()
        // the sheet opens at once; its link state arrives a moment later
        await sheet.getByText(/Anyone with the link can read this task/).waitFor()
        expect(await sheet.getByText(/Anyone with the link can read this task/).count()).toBe(1)
        // both modes, with read only the safe default
        expect(await sheet.getByRole('button', { name: 'Read only' }).getAttribute('aria-pressed')).toBe('true')
        expect(await sheet.getByRole('button', { name: 'Can submit messages' }).count()).toBe(1)
        expect(await sheet.locator('select').first().inputValue()).toBe('7')
        await sheet.getByRole('button', { name: 'Create link' }).click()
        const link = sheet.getByLabel('Guest link')
        await link.waitFor()
        const value = await link.inputValue()
        expect(value).toStartWith('https://guests.example/#')
        expect(value).not.toContain('?')
        expect(await sheet.getByRole('button', { name: 'Copy' }).count()).toBe(1)
        expect(await sheet.getByText(/Waiting for you/).count()).toBe(1)
        // revoking is explicit, not a silent mode change
        await sheet.getByRole('button', { name: 'Replace link…' }).click()
        expect(await sheet.getByText(/revokes the current one at once/).count()).toBe(1)
      } finally {
        await page.close()
      }
    }
  })
})

/** a loopback port nothing holds now, for the listener the setup form starts */
function freePort() {
  const held = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = held.port!
  held.stop(true)
  return port
}

/** guest links off, as a machine that never set them up, with an explicitly set web address the form may suggest */
function unconfigured() {
  world.guests.stop()
  world.guest = { port: null, publicUrl: '' }
  world.stores['vm-str'].set('guest.port', null, 'machine')
  world.stores['vm-str'].set('guest.publicUrl', null, 'machine')
  world.stores['vm-str'].set('web.publicUrl', 'https://demo.example', 'machine')
}

/** the row's ⋯ → Share with guests…, and the sheet it opens */
async function openSheet(page: import('playwright-core').Page, task: string) {
  const row = page.locator(`li[data-flip="${task}"]`)
  await row.waitFor()
  await row.hover()
  await row.getByRole('button', { name: 'More for this task' }).click()
  await page.getByRole('menuitem', { name: 'Share with guests…' }).click()
  const sheet = page.getByRole('alertdialog')
  await sheet.waitFor()
  return sheet
}

/** what an unconfigured machine's sheet says, before anything is saved */
async function expectSetupForm(sheet: import('playwright-core').Locator) {
  // what is missing, with the form there rather than a trip to Settings
  await sheet.getByText(/Guest links are off/).waitFor()
  expect(await sheet.getByLabel('Guest port').inputValue()).toBe('7788')
  expect(await sheet.getByLabel('Guest address').inputValue()).toBe('https://demo.example/chat')
  // prefilled from Settings → Web is only a suggestion the owner checks
  expect(await sheet.getByText(/Check it: your guest host may differ/).count()).toBe(1)
  // the exact once-only forwarding target and prefix, before saving
  const rule = sheet.getByText(/Forward .* with \/chat stripped/)
  await rule.waitFor()
  expect(await rule.textContent()).toContain('http://127.0.0.1:7788/')
  // opening the sheet shares nothing
  expect(await sheet.getByRole('button', { name: 'Create link' }).count()).toBe(0)
}

describe.skipIf(!browser)('setting guest links up from the sheet', () => {
  test('an unconfigured phone sheet says what is missing, there (phone)', async () => {
    unconfigured()
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 } })
    try {
      await page.goto(url())
      await page.getByRole('button', { name: /^Tasks/ }).click()
      const sheet = await openSheet(page, 'GTM-14')
      await expectSetupForm(sheet)
    } finally {
      await page.close()
    }
  })

  test('the setup is kept once for the machine, and every task then makes its link (desktop)', async () => {
    unconfigured()
    const port = freePort()
    const page = await browser!.newPage({ viewport: { width: 1440, height: 900 } })
    try {
      await page.goto(url())
      const sheet = await openSheet(page, 'GTM-16')
      await expectSetupForm(sheet)
      await sheet.getByLabel('Guest port').fill(String(port))
      await sheet.getByRole('button', { name: 'Save guest links' }).click()
      // the listener is up, and this task's link is made at once under the one public base
      await sheet.getByText(new RegExp(`Guest listener on 127\\.0\\.0\\.1:${port}`)).waitFor()
      await sheet.getByRole('button', { name: 'Create link' }).click()
      const link = sheet.getByLabel('Guest link')
      await link.waitFor()
      const value = await link.inputValue()
      expect(value).toStartWith('https://demo.example/chat/#')
      expect(value).not.toContain(String(port))
      // the settings were kept for the machine: another task's sheet asks for nothing and makes its own link
      await sheet.getByRole('button', { name: 'Close' }).click()
      const other = await openSheet(page, 'GTM-14')
      expect(await other.getByText(/Guest links are off/).count()).toBe(0)
      expect(await other.getByLabel('Guest address').count()).toBe(0)
      expect(await other.getByRole('button', { name: 'Create link' }).count()).toBe(1)
      expect(await other.getByText(/Guest listener on 127\.0\.0\.1:/).count()).toBe(1)
    } finally {
      await page.close()
    }
  }, 45_000)
})
