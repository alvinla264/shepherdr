// Question card lifecycle at the screen seam: unrelated messages, reload, explicit dismissal and concurrent cards.
import { describe, expect, test } from 'bun:test'
import { layout } from './layout.ts'
import type { Action, Message } from '../shared/types.ts'

const { browser, world, url } = await layout()

describe.skipIf(!browser)('persistent Shepherdr question cards', () => {
  test('unrelated chat and reload leave single and multi cards open; Dismiss closes only its card without answering', async () => {
    const chat = world.chats['p:vm-str:~']
    const before = chat.messages
    const now = Date.now()
    chat.messages = [
      { id: 'single', who: 'agent', at: now, question: { id: 'ask:single', title: 'Which colour?', kind: 'Form', choices: [{ label: 'Blue' }, { label: 'Green' }], to: 'home' } },
      { id: 'parts', who: 'agent', at: now + 1, question: { id: 'ask:parts', title: 'Release prep', kind: 'Form', choices: [], to: 'home', parts: [
        { title: 'Which branch?', choices: [{ label: 'main' }, { label: 'next' }] },
        { title: 'Where to?', choices: [{ label: 'Staging' }, { label: 'Production' }], other: true },
      ] } },
    ] satisfies Message[]
    const actions: Action[] = []
    const act = world.act
    world.act = async (a: Action) => {
      if (a.type === 'answer' || a.type === 'dismiss' || a.type === 'send') actions.push(a)
      return act(a)
    }
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
    const single = page.locator('[data-whole="single"] [data-card]')
    const parts = page.locator('[data-whole="parts"] [data-card]')
    try {
      await page.goto(url())
      await parts.getByRole('textbox', { name: 'Other answer to “Where to?”' }).fill('A canary box')
      const composer = page.getByRole('textbox', { name: /Message/ })
      await composer.fill('Also check the toolbar')
      // Scope to the composer rather than either question card's Send.
      await page.locator('[data-composer]').getByRole('button', { name: 'Send', exact: true }).click()
      await page.getByText('Also check the toolbar', { exact: true }).waitFor()
      expect(actions.map((a) => a.type)).toEqual(['send'])
      expect(await single.getByRole('button', { name: 'Blue', exact: true }).isEnabled()).toBe(true)
      expect(await parts.getByRole('button', { name: 'main', exact: true }).isEnabled()).toBe(true)
      await page.reload()
      await parts.waitFor()
      expect(await parts.getByRole('button', { name: 'main', exact: true }).isEnabled()).toBe(true)
      expect(await parts.getByRole('button', { name: 'Dismiss', exact: true }).count()).toBe(1)
      expect(await single.getByRole('button', { name: 'Blue', exact: true }).isEnabled()).toBe(true)
      // A blank single question can be dismissed: no choices or note need be supplied.
      await single.getByRole('button', { name: 'Dismiss', exact: true }).click()
      await single.getByText('Dismissed', { exact: true }).waitFor()
      expect(actions.filter((a) => a.type === 'dismiss')).toEqual([{ type: 'dismiss', chat: chat.key, question: 'ask:single' }])
      expect(await parts.getByRole('button', { name: 'main', exact: true }).isEnabled()).toBe(true)
      // A partially completed multi-card can be dismissed without fabricating answers for its parts.
      expect(await parts.getByRole('button', { name: 'Send', exact: true }).isDisabled()).toBe(true)
      await parts.getByRole('button', { name: 'Dismiss', exact: true }).click()
      await parts.getByText('Dismissed', { exact: true }).waitFor()
      expect(await parts.getByText('Not answered', { exact: true }).count()).toBe(0)
      await page.reload()
      await single.getByText('Dismissed', { exact: true }).waitFor()
      await parts.getByText('Dismissed', { exact: true }).waitFor()
      expect(await single.getByRole('button', { name: 'Dismiss', exact: true }).count()).toBe(0)
      expect(await parts.getByRole('button', { name: 'Send', exact: true }).count()).toBe(0)
      expect(actions.filter((a) => a.type === 'answer')).toEqual([])
      expect(actions.filter((a) => a.type === 'dismiss')).toHaveLength(2)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    } finally {
      world.act = act
      chat.messages = before
      await page.close()
    }
  }, 30_000)
})
