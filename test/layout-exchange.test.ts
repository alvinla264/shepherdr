// A coordinator exchange in a real chat (the demo world, a real browser): the thread in both coordinators' chats labelled
// with the sending space and machine, each message's delivery state, and the human's Stop from either chat.
import { afterAll, describe, expect, test } from 'bun:test'
import { layout, until } from './layout.ts'

const { browser, world, url } = await layout()
afterAll(() => world?.stop())

describe.skipIf(!browser)('an exchange between two coordinators', () => {
  test('shows in both chats with its labels and delivery state, and Stop from one ends it in both', async () => {
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 1440, height: 900 },
    ]) {
      const page = await browser!.newPage({ viewport })
      try {
        await page.goto(url())
        // the initiator's chat: its first message, from the main machine's home space to the mac space
        const first = page.locator('[data-msg="x:xdemo1:1"]')
        await first.waitFor()
        expect(await first.getAttribute('data-exchange')).toBe('xdemo1')
        expect(await first.textContent()).toContain('home · vm-str')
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
        await card.scrollIntoViewIfNeeded()
        await card.locator('[data-exchange-stop]').click()
        // stopped: the card says so, offers no Stop, and the message that waited never goes in
        await until(() => card.getAttribute('data-exchange-state'), (v) => v === 'stopped')
        expect(await card.textContent()).toContain('Stopped')
        expect(await card.locator('[data-exchange-stop]').count()).toBe(0)
        expect(await waiting.locator('[data-exchange-status]').getAttribute('data-exchange-status')).toBe('stopped')
        // the same thread in the other coordinator's chat, from the same one thread
        await page.goto(url().replace('place=vm-str/home', 'place=mac/lilla-varlden'))
        const there = page.locator('[data-msg="x:xdemo1:2"]')
        await there.waitFor()
        expect(await there.textContent()).toContain('home · vm-str')
        expect(await page.locator('[data-exchange-card="xdemo1"]').count()).toBe(1)
      } finally {
        await page.close()
      }
    }
  })
})
