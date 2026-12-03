// Picking a task agent in a repository space's message box: @ offers the agent/model pairs its machine runs, a tap or
// Enter picks one and shows it above the words, x takes it away, and Send hands the pair to the coordinator with the
// human's words once. Home, task chats and Autopilot keep the box they had. In a real browser (layout.ts).
import { describe, expect, test } from 'bun:test'
import type { Page } from 'playwright-core'
import { setModels } from '../server/live/models.ts'
import type { Action } from '../shared/types.ts'
import { layout, until } from './layout.ts'

// pi's own models as it listed them here, in two providers: the same pair of names tells the providers apart
const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
setModels('pi', {
  models: [
    { id: 'cliproxy-group/gpt-6.1-luna', label: 'gpt-6.1-luna', efforts: EFFORTS },
    { id: 'openai/gpt-6.1-terra', label: 'gpt-6.1-terra', efforts: EFFORTS },
    { id: 'azure/gpt-6.1-terra', label: 'gpt-6.1-terra', efforts: EFFORTS },
  ],
  efforts: EFFORTS,
})

const { browser, world, server, url, sending } = await layout()

const GTM = 'p:vm-str:gtm'
const origin = () => new URL(url()).origin
const chatUrl = (query: string) => `${origin()}/${query}`

/** what the screen sent, as the demo's coordinator would get it */
const sent: Extract<Action, { type: 'send' }>[] = []
if (browser) {
  const act = world.act.bind(world)
  world.act = async (a: Action) => {
    if (a.type === 'send') sent.push(a)
    return act(a)
  }
}

const list = (page: Page) => page.getByRole('listbox', { name: 'Task agent' })
const strip = (page: Page) => page.locator('[data-mention-strip]')
const box = (page: Page) => page.locator('textarea[name=message]')

async function open(query = `?place=${encodeURIComponent(GTM)}`, viewport = { width: 1280, height: 900 }) {
  const page = await browser!.newPage({ viewport })
  await page.goto(chatUrl(query))
  // a space with a task open shows both chats: the first box on screen is the coordinator's
  await box(page).first().waitFor()
  sent.length = 0
  return page
}

/** the task agents its machine runs, typed at: the picker opens on @, its words filter it, and a pick shows above */
async function pick(page: Page, name: RegExp) {
  const row = list(page).getByRole('option', { name })
  await row.waitFor()
  await row.click()
  await list(page).waitFor({ state: 'detached' })
}

describe.skipIf(!browser)('picking a task agent with @', () => {
  for (const [what, viewport, touch] of [
    ['a phone', { width: 390, height: 844 }, true],
    ['a desktop', { width: 1280, height: 900 }, false],
  ] as const)
    test(`@ offers this space's agents and models, and a pick shows, is replaced and is removed (${what})`, async () => {
      const page = await browser!.newPage({ viewport, hasTouch: touch })
      await page.goto(chatUrl(`?place=${encodeURIComponent(GTM)}`))
      const el = box(page)
      await el.waitFor()
      sent.length = 0
      // @ at the caret opens it: the pairs of the space's own machine, each its CLI and its model's name
      await el.fill('Add a task @')
      await list(page).getByRole('option').first().waitFor()
      expect(await list(page).getByRole('option').count()).toBeGreaterThan(4)
      expect(await list(page).getByRole('option', { name: /^Claude Code / }).count()).toBeGreaterThan(0)
      expect(await list(page).getByRole('option', { name: /^Codex / }).count()).toBeGreaterThan(0)
      // the box is an editable combo while it offers, with the highlighted row told for a screen reader
      expect(await el.getAttribute('role')).toBe('combobox')
      expect(await el.getAttribute('aria-expanded')).toBe('true')
      expect(await el.getAttribute('aria-activedescendant')).toMatch(/^mention-/)
      expect(await list(page).locator('[role=option][aria-selected=true]').count()).toBe(1)
      // what is typed after the @ narrows it, by CLI or model name, and tells providers apart when a name repeats
      await el.fill('Add a task @6.1-luna')
      await until(() => list(page).getByRole('option').count(), (n) => n === 1)
      expect(await list(page).getByRole('option').first().textContent()).toContain('gpt-6.1-luna')
      await el.fill('Add a task @gpt-6.1-terra')
      await until(() => list(page).getByRole('option').count(), (n) => n === 2)
      const names = await list(page).getByRole('option').allTextContents()
      expect(names.some((n) => n.includes('gpt-6.1-terra') && n.includes('openai'))).toBe(true)
      expect(names.some((n) => n.includes('gpt-6.1-terra') && n.includes('azure'))).toBe(true)
      // a tap picks one: it shows above the words, and the @ and its query are not part of them; nothing started
      const tasks = world.tasks.length
      await el.fill('Add a task @6.1-luna')
      await pick(page, /^pi .*gpt-6\.1-luna/)
      await strip(page).waitFor()
      expect(await strip(page).textContent()).toContain('gpt-6.1-luna')
      expect(await strip(page).textContent()).toContain('cliproxy-group')
      expect(await el.inputValue()).toBe('Add a task ')
      // picking one starts nothing and adds no task: only Send asks its coordinator for one
      expect(sent).toHaveLength(0)
      expect(world.tasks.length).toBe(tasks)
      // a second pick replaces the first: one pair, never two
      await el.fill('Add a task @opus')
      await pick(page, /^Claude Code Opus 5\.5/)
      expect(await strip(page).count()).toBe(1)
      expect(await strip(page).textContent()).toContain('Opus 5.5')
      // its x takes it away, and the keyboard stays up
      await el.focus()
      await page.getByRole('button', { name: 'Remove task agent' }).click()
      await strip(page).waitFor({ state: 'detached' })
      expect(await el.evaluate((x) => x === document.activeElement)).toBe(true)
      expect(sent).toHaveLength(0)
      await page.close()
    }, 30_000)

  test('a phone can tap a row that is easy to hit, and the list fits the screen', async () => {
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    await page.goto(chatUrl(`?place=${encodeURIComponent(GTM)}`))
    const el = box(page)
    await el.waitFor()
    await el.fill('Add a task @luna')
    const row = list(page).getByRole('option').first()
    await row.waitFor()
    const hit = await row.boundingBox()
    expect(hit!.height).toBeGreaterThanOrEqual(44)
    const seen = await list(page).boundingBox()
    expect(seen!.width).toBeLessThanOrEqual(390)
    expect(seen!.x).toBeGreaterThanOrEqual(0)
    await row.tap()
    await strip(page).waitFor()
    const chip = await strip(page).boundingBox()
    expect(chip!.width).toBeLessThanOrEqual(390)
    await page.close()
  }, 30_000)

  test('keyboard: the arrow keys move the highlight, Enter picks (and never sends), Escape closes it', async () => {
    const page = await open()
    const el = box(page)
    await el.fill('Fix the flaky test @cod')
    await list(page).getByRole('option').first().waitFor()
    // one pair is highlighted, and only it: the picked one says so with its check
    expect(await list(page).locator('[role=option][aria-selected=true]').count()).toBe(1)
    await el.press('ArrowDown')
    const second = await list(page).locator('[role=option]').nth(1).getAttribute('id')
    expect(await el.getAttribute('aria-activedescendant')).toBe(second)
    await el.press('Enter')
    await strip(page).waitFor()
    // it picked the pair, it did not send the message
    expect(sent).toHaveLength(0)
    expect(await el.inputValue()).toBe('Fix the flaky test ')
    await page.getByRole('button', { name: 'Remove task agent' }).click()
    await strip(page).waitFor({ state: 'detached' })
    // Escape still closes the list and picks nothing, even after the arrows moved the highlight
    await el.fill('Fix the flaky test @cod')
    await list(page).getByRole('option').first().waitFor()
    await el.press('ArrowDown')
    await el.press('Escape')
    await list(page).waitFor({ state: 'detached' })
    expect(await strip(page).count()).toBe(0)
    expect(await el.inputValue()).toBe('Fix the flaky test @cod')
    // and a letter after moving the highlight narrows the list instead of picking a pair
    await el.fill('Fix the flaky test @co')
    await list(page).getByRole('option').first().waitFor()
    await el.press('ArrowDown')
    await el.press('d')
    await until(() => list(page).getByRole('option').count(), (n) => n > 0)
    expect(await el.inputValue()).toBe('Fix the flaky test @cod')
    expect(await strip(page).count()).toBe(0)
    // Shift+Tab leaves the box backwards, as it always did, and picks nothing
    await el.fill('Fix the flaky test @cod')
    await list(page).getByRole('option').first().waitFor()
    await el.press('Shift+Tab')
    await list(page).waitFor({ state: 'detached' })
    expect(await strip(page).count()).toBe(0)
    expect(await el.inputValue()).toBe('Fix the flaky test @cod')
    await page.close()
  }, 30_000)

  test("Send hands the human's words and the exact pair over once; an @ that was not picked stays ordinary chat", async () => {
    const page = await open()
    const el = box(page)
    // typed, then picked: the words go to the coordinator with the pair, once
    await el.fill('Add a dark mode toggle @luna')
    await pick(page, /^pi .*gpt-6\.1-luna/)
    await el.press('Enter')
    await until(async () => sent.length, (n) => n === 1)
    expect(sent[0].text).toBe('Add a dark mode toggle')
    expect(sent[0].target).toEqual({ agent: 'pi', model: 'cliproxy-group/gpt-6.1-luna' })
    expect(await strip(page).count()).toBe(0)
    // a typed @ mention that was never picked is just words, and no pair rides along
    await el.fill('Ping @elias about the release')
    await el.press('Enter')
    await until(async () => sent.length, (n) => n === 2)
    expect(sent[1].text).toBe('Ping @elias about the release')
    expect(sent[1].target).toBeUndefined()
    // the same with the picker open on a token: Enter alone sends the words as typed, it does not pick a pair
    await el.fill('Ping @cod')
    await list(page).getByRole('option').first().waitFor()
    await el.press('Enter')
    await until(async () => sent.length, (n) => n === 3)
    expect(sent[2].text).toBe('Ping @cod')
    expect(sent[2].target).toBeUndefined()
    // the same words again are a new message, not the first one twice
    await el.fill('Ping @elias about the release')
    await el.press('Enter')
    await until(async () => sent.length, (n) => n === 4)
    expect(sent.map((a) => a.cid)).toHaveLength(4)
    expect(new Set(sent.map((a) => a.cid)).size).toBe(4)
    await page.close()
  }, 30_000)

  test('a send that fails keeps the pick for Retry, and Retry sends the same pair again', async () => {
    const page = await open()
    const el = box(page)
    await el.fill('Add a small task @luna')
    await pick(page, /^pi .*gpt-6\.1-luna/)
    sending.fail = true
    try {
      await el.press('Enter')
      const notSent = page.getByRole('alert').filter({ hasText: 'Not sent' })
      await notSent.waitFor()
      expect(sent[0].target).toEqual({ agent: 'pi', model: 'cliproxy-group/gpt-6.1-luna' })
    } finally {
      sending.fail = false
    }
    const before = sent.length
    await page.getByRole('alert').filter({ hasText: 'Not sent' }).getByRole('button', { name: 'Retry' }).click()
    await until(async () => sent.length, (n) => n === before + 1)
    expect(sent.at(-1)!.target).toEqual({ agent: 'pi', model: 'cliproxy-group/gpt-6.1-luna' })
    expect(sent.at(-1)!.text).toBe('Add a small task')
    await page.close()
  }, 30_000)

  test('Home, a task chat and Autopilot keep the box they had: no picker, no pair', async () => {
    // a home space: it asks for tasks of its own, not for a task agent
    for (const [query, which] of [
      ['?place=vm-str/home', 'textarea[name=message]'],
      [`?place=${encodeURIComponent(GTM)}&task=GTM-17`, 'textarea[data-chat="GTM-17/Agent"]'],
    ] as const) {
      const page = await open(query)
      const el = page.locator(which)
      await el.fill('Add a task @luna')
      await page.waitForTimeout(500)
      expect(await list(page).count()).toBe(0)
      expect(await el.getAttribute('role')).not.toBe('combobox')
      expect(await el.inputValue()).toBe('Add a task @luna')
      await page.close()
    }
    // Autopilot: its coordinator works on its own, and the chat offers no task agent
    const place = world.places.find((p) => p.chat === GTM)!
    place.mode = 'autopilot'
    world.emit('snapshot')
    try {
      const page = await open()
      const el = box(page)
      await el.fill('Add a task @luna')
      await page.waitForTimeout(500)
      expect(await list(page).count()).toBe(0)
      await page.close()
    } finally {
      place.mode = 'regular'
      world.emit('snapshot')
    }
  }, 30_000)
})
