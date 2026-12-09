// A coordinator exchange in a real chat (the demo world, a real browser): the thread in both coordinators' chats labelled
// with the sending space and machine, each message's delivery state, and the human's Stop from either chat.
import { afterAll, describe, expect, test } from 'bun:test'
import { layout, until } from './layout.ts'

const { browser, world, url } = await layout()
afterAll(() => world?.stop())

describe.skipIf(!browser)('an exchange between two coordinators', () => {
  test('shows in both chats with its labels and delivery state, and Stop from one ends it in both', async () => {
    const widths = [
      { width: 390, height: 844 },
      { width: 1440, height: 900 },
    ]
    // one demo world serves both widths, so the Stop is pressed once, at the last one: both then still show the thread
    for (const [i, viewport] of widths.entries()) {
      const page = await browser!.newPage({ viewport })
      try {
        await page.goto(url().replace('place=vm-str/home', 'place=vm-str/gtm'))
        // the initiator's chat (gtm on this machine): its first message, to lilla-varlden on mac
        const first = page.locator('[data-msg="x:xdemo1:1"]')
        await first.waitFor()
        expect(await first.getAttribute('data-exchange')).toBe('xdemo1')
        expect(await first.textContent()).toContain('gtm · vm-str')
        expect(await first.textContent()).toContain('lilla-varlden · mac')
        expect(await first.locator('[data-exchange-status]').getAttribute('data-exchange-status')).toBe('delivered')
        // what waits says so, and why
        const waiting = page.locator('[data-msg="x:xdemo1:3"]')
        await waiting.waitFor()
        expect(await waiting.locator('[data-exchange-status]').textContent()).toContain('Waiting')
        expect(await waiting.textContent()).toContain('asleep')
        // one card for the thread: whom it is with, how far it got, and its Stop
        const card = page.locator('[data-exchange-card="xdemo1"]')
        await card.waitFor()
        expect(await card.textContent()).toContain('Exchange with lilla-varlden · mac')
        expect(await card.textContent()).toContain('3 of 6')
        expect(await card.getAttribute('data-exchange-state')).toBe('active')
        expect(await card.locator('[data-exchange-stop]').count()).toBe(1)
        if (i < widths.length - 1) continue
        await card.scrollIntoViewIfNeeded()
        await card.locator('[data-exchange-stop]').click()
        // stopped: the card says so, offers no Stop, and the message that waited never goes in
        await until(() => card.getAttribute('data-exchange-state'), (v) => v === 'stopped')
        expect(await card.textContent()).toContain('Stopped')
        expect(await card.locator('[data-exchange-stop]').count()).toBe(0)
        expect(await waiting.locator('[data-exchange-status]').getAttribute('data-exchange-status')).toBe('stopped')
        // the same thread in the other coordinator's chat: one thread, stopped there too, from the Stop in this one
        await page.goto(url().replace('place=vm-str/home', 'place=mac/lilla-varlden'))
        const there = page.locator('[data-msg="x:xdemo1:2"]')
        await there.waitFor()
        expect(await there.textContent()).toContain('gtm · vm-str')
        const other = page.locator('[data-exchange-card="xdemo1"]')
        expect(await other.count()).toBe(1)
        expect(await other.getAttribute('data-exchange-state')).toBe('stopped')
      } finally {
        await page.close()
      }
    }
  })
})
