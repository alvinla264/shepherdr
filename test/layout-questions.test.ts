// Question card lifecycle at the screen seam: unrelated messages, reload, explicit dismissal and concurrent cards.
import { describe, expect, test } from 'bun:test'
import { layout, settled } from './layout.ts'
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

  test('an answer settling above the phone viewport keeps the message you scrolled to still', async () => {
    const key = 'p:vm-str:~'
    const chat = world.chats[key]
    const before = chat.messages
    const now = Date.now()
    const title = 'Synthetic two-question card'
    const question: NonNullable<Message['question']> = { id: 'ask:anchor', title, kind: 'Form', choices: [], to: 'home', parts: [
      { title: 'Which sample should we use?', choices: [{ label: 'First sample' }, { label: 'Second sample' }] },
      { title: 'What should happen next?', choices: [{ label: 'Keep the result' }, { label: 'Retry the sample' }] },
    ] }
    chat.messages = [
      ...Array.from({ length: 300 }, (_, i): Message => ({ id: `row-${i}`, who: i % 5 ? 'agent' : 'you', at: now - 600_000 + i, text: `Sample message ${i}. ` + (i % 3 ? 'Fictional chat for scroll measurements.' : 'A longer paragraph in this sample. '.repeat(1 + i % 5)) })),
      { id: 'anchor-card', who: 'agent', at: now, question },
      ...Array.from({ length: 17 }, (_, i): Message => ({ id: `later-${i}`, who: 'agent', at: now + i + 1, text: 'A short synthetic reply.' })),
    ]
    const act = world.act
    const release = Promise.withResolvers<void>()
    const received = Promise.withResolvers<Extract<Action, { type: 'answer' }>>()
    world.act = async (a) => {
      if (a.type !== 'answer' || a.question !== question.id) return act.call(world, a)
      received.resolve(a)
      await release.promise
      chat.messages = [...chat.messages.map((m) => m.question === question ? {
        ...m, question: { ...question, sent: -1, parts: question.parts!.map((p) => ({ ...p, sent: 0 })) },
      } : m), { id: 'anchor-answer', who: 'you', at: now + 100, answered: `Answered “${title}”`, text: 'Which sample should we use? → First sample\nWhat should happen next? → Keep the result' }]
      world.emit('chat', key)
      return { ok: true }
    }
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const card = page.locator('[data-whole="anchor-card"] [data-card]')
    const arrow = page.getByRole('button', { name: 'Jump to the latest', exact: true })
    try {
      await page.goto(url())
      await card.waitFor({ state: 'attached' })
      await settled(page)
      await card.evaluate((el) => {
        const box = el.closest('.overflow-y-auto')!
        box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - 30
      })
      await arrow.waitFor()
      await card.getByRole('button', { name: 'First sample' }).tap()
      await card.getByRole('button', { name: 'Keep the result' }).tap()
      await card.getByRole('button', { name: 'Send', exact: true }).tap()
      expect((await received.promise).parts).toEqual([{ choice: 0 }, { choice: 0 }])

      // Move past the pending card before the two answers settle; keep the same fully visible row for comparison.
      await card.evaluate((el) => {
        const box = el.closest('.overflow-y-auto')!
        box.scrollTop += el.getBoundingClientRect().bottom - box.getBoundingClientRect().top + 130
      })
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
      const seen = () => card.evaluate((el, marker) => {
        const box = el.closest('.overflow-y-auto')!
        const clip = box.getBoundingClientRect()
        const view = visualViewport!
        const rows = [...box.querySelectorAll<HTMLElement>('[data-arrive^="later-"]')]
        const row = marker ? rows.find((r) => r.dataset.arrive === marker) : rows.find((r) => r.getBoundingClientRect().top > clip.top + 16 && r.getBoundingClientRect().bottom < clip.bottom)
        const r = row?.getBoundingClientRect()
        const c = el.getBoundingClientRect()
        return { id: row?.dataset.arrive, y: r ? r.top - view.offsetTop : null, top: box.scrollTop, gap: box.scrollHeight - box.clientHeight - box.scrollTop,
          above: c.bottom < clip.top, cardHeight: c.height, viewport: [view.width, view.height, view.offsetTop], container: [clip.top, clip.height] }
      }, anchor)
      let anchor: string | undefined
      const waiting = await seen()
      expect(waiting.id).toBeTruthy()
      expect(waiting.above).toBe(true)
      expect(waiting.gap).toBeGreaterThan(80)
      anchor = waiting.id
      release.resolve()
      await page.locator('[data-whole="anchor-answer"]').waitFor({ state: 'attached' })
      const answered = await seen()
      expect(answered.cardHeight).toBeLessThan(waiting.cardHeight)
      expect(answered.viewport).toEqual(waiting.viewport)
      expect(answered.container).toEqual(waiting.container)
      expect(answered.y).not.toBeNull()
      expect(Math.abs(answered.y! - waiting.y!)).toBeLessThan(1)
      expect(Math.abs(answered.top - waiting.top - (answered.cardHeight - waiting.cardHeight))).toBeLessThan(1)
      await arrow.waitFor()
    } finally {
      release.resolve()
      world.act = act
      chat.messages = before
      await page.close()
    }
  }, 30_000)
})
