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
