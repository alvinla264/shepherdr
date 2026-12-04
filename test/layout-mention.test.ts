// Picking a task agent in a repository space's message box: @ offers the agent/model pairs its machine runs, and a pick
// shows inline in the words where the @ was typed — one '@label' that is their own text, so a caret, a phone's
// Backspace and a selection move it as they do any word. One pick at a time, Send hands the human's words and the exact
// pair to the coordinator once, and the bubble shows the same label in the same place (pending, after the log has it,
// after a reload, and after Retry). Home, task chats and Autopilot keep the box they had. In a real browser (layout.ts).
import { describe, expect, test } from 'bun:test'
import type { Page } from 'playwright-core'
import { setModels } from '../server/live/models.ts'
import type { Action } from '../shared/types.ts'
import { layout, until } from './layout.ts'

// pi's own models as it listed them here, in two providers: the same pair of names tells the providers apart
const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
setModels('pi', {
  models: [
    { id: 'cliproxy-group/gpt-6.1-luna', label: 'GPT-6.1-Luna', efforts: EFFORTS },
    { id: 'openai/gpt-6.1-terra', label: 'GPT-6.1-Terra', efforts: EFFORTS },
    { id: 'azure/gpt-6.1-terra', label: 'GPT-6.1-Terra', efforts: EFFORTS },
  ],
  efforts: EFFORTS,
})

const { browser, world, url, sending } = await layout()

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
const box = (page: Page) => page.locator('textarea[name=message]')
/** the words as the box draws them while a pick sits in them: the box's own text, with the label in the accent */
const mirror = (page: Page) => page.locator('[data-mention-mirror]')
const inline = (page: Page) => page.locator('[data-mention-mirror] [data-mention-inline]')
/** the label drawn in a message of yours (the newest one with these words) */
const shown = (page: Page, words: string) => page.locator('[data-you]', { hasText: words }).last().locator('[data-mention-inline]')

async function open(query = `?place=${encodeURIComponent(GTM)}`, viewport = { width: 1280, height: 900 }) {
  const page = await browser!.newPage({ viewport })
  await page.goto(chatUrl(query))
  // a space with a task open shows both chats: the first box on screen is the coordinator's
  await box(page).first().waitFor()
  sent.length = 0
  return page
}

/** the task agents its machine runs, typed at: the picker opens on @, its words filter it, and a pick goes into them */
async function pick(page: Page, name: RegExp) {
  const row = list(page).getByRole('option', { name })
  await row.waitFor()
  await row.click()
  await list(page).waitFor({ state: 'detached' })
}

/** a phone's Backspace, as its keyboard lands it: the letter before the caret taken out of the box and the input event
 *  it announces (its keydown is often unnamed, so nothing else arrives). The box is left to read what changed */
const phoneBackspace = (page: Page) =>
  box(page).evaluate((el) => {
    const x = el as HTMLTextAreaElement
    const at = x.selectionEnd
    x.setRangeText('', at - 1, at, 'end')
    x.dispatchEvent(new InputEvent('input', { bubbles: true }))
  })

describe.skipIf(!browser)('picking a task agent with @, inline in the words', () => {
  for (const [what, viewport, touch] of [
    ['a phone', { width: 390, height: 844 }, true],
    ['a desktop', { width: 1280, height: 900 }, false],
  ] as const)
    test(`@ offers this space's agents and models, and the pick shows inline where it was typed (${what})`, async () => {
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
      expect(await list(page).getByRole('option').first().textContent()).toContain('GPT-6.1-Luna')
      await el.fill('Add a task @gpt-6.1-terra')
      await until(() => list(page).getByRole('option').count(), (n) => n === 2)
      const names = await list(page).getByRole('option').allTextContents()
      expect(names.some((n) => n.includes('GPT-6.1-Terra') && n.includes('openai'))).toBe(true)
      expect(names.some((n) => n.includes('GPT-6.1-Terra') && n.includes('azure'))).toBe(true)
      // a tap puts the pair's label where the @ was typed, inline, with the caret just after it; nothing started
      const tasks = world.tasks.length
      await el.fill('Add a task @6.1-luna')
      await pick(page, /^pi .*GPT-6\.1-Luna/)
      await inline(page).waitFor()
      expect(await el.inputValue()).toBe('Add a task @GPT-6.1-Luna')
      // it is inside the words, at the place the @ held: the same characters drawn with the label marked, not a chip apart
      expect(await inline(page).textContent()).toBe('@GPT-6.1-Luna')
      // the same characters, drawn whole: what comes before the label and what follows it are the box's own words
      expect(await mirror(page).evaluate((x) => x.textContent)).toBe(await el.inputValue())
      expect(await mirror(page).evaluate((x) => x.firstChild?.textContent)).toBe('Add a task ')
      expect((await mirror(page).evaluate((x) => x.textContent))!.endsWith('@GPT-6.1-Luna')).toBe(true)
      expect(await el.evaluate((x) => (x as HTMLTextAreaElement).selectionStart)).toBe('Add a task '.length + '@GPT-6.1-Luna'.length)
      const marked = (await inline(page).boundingBox())!
      const words = (await el.boundingBox())!
      expect(marked.x).toBeGreaterThan(words.x)
      expect(marked.x + marked.width).toBeLessThanOrEqual(words.x + words.width)
      // picking one starts nothing and adds no task: only Send asks its coordinator for one
      expect(sent).toHaveLength(0)
      expect(world.tasks.length).toBe(tasks)
      // one at a time: a second pick replaces the first, and its label comes out of the words
      await el.press('End')
      await el.pressSequentially(' and @opus')
      await pick(page, /^Claude Code Opus 5\.5/)
      expect(await el.inputValue()).toBe('Add a task and @Opus 5.5')
      expect(await inline(page).count()).toBe(1)
      expect(await inline(page).textContent()).toBe('@Opus 5.5')
      // Backspace just after it takes the whole label, leaves its @ in the words, drops the pair and offers them again
      await el.press('Backspace')
      expect(await el.inputValue()).toBe('Add a task and @')
      expect(await inline(page).count()).toBe(0)
      expect(await el.evaluate((x) => (x as HTMLTextAreaElement).selectionStart)).toBe('Add a task and @'.length)
      await list(page).getByRole('option').first().waitFor()
      expect(sent).toHaveLength(0)
      await page.close()
    }, 40_000)

  test('a phone Backspace straight after the label takes it whole, and its @ and the pairs stay', async () => {
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    await page.goto(chatUrl(`?place=${encodeURIComponent(GTM)}`))
    const el = box(page)
    await el.waitFor()
    await el.fill('Fix the flaky test @luna')
    await pick(page, /^pi .*GPT-6\.1-Luna/)
    expect(await inline(page).textContent()).toBe('@GPT-6.1-Luna')
    // a phone's keyboard only takes a letter and says input changed: one letter of the label is never left behind
    await phoneBackspace(page)
    expect(await until(async () => el.inputValue(), (v) => v === 'Fix the flaky test @')).toBe('Fix the flaky test @')
    expect(await el.evaluate((x) => (x as HTMLTextAreaElement).selectionStart)).toBe('Fix the flaky test @'.length)
    await list(page).getByRole('option').first().waitFor()
    // words either side of it keep their own spacing when a selection takes a whole label away: the box offers only at a
    // caret that ends the @token, so the words after the label are typed once it is in
    await el.fill('Fix @luna')
    await pick(page, /^pi .*GPT-6\.1-Luna/)
    await el.press('End')
    await el.pressSequentially(' the bug')
    expect(await el.inputValue()).toBe('Fix @GPT-6.1-Luna the bug')
    await el.evaluate((x) => (x as HTMLTextAreaElement).setSelectionRange(4, 4 + '@GPT-6.1-Luna'.length))
    await page.keyboard.press('Backspace')
    // the label is gone with its pair, and the words either side are the human's own (no stale pick, nothing mangled)
    expect(await el.inputValue()).toMatch(/^Fix\s+the bug$/)
    expect(await inline(page).count()).toBe(0)
    await page.close()
  }, 40_000)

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
    await inline(page).waitFor()
    const where = (await inline(page).boundingBox())!
    expect(where.width).toBeLessThanOrEqual(390)
    expect(where.x).toBeGreaterThanOrEqual(0)
    await page.close()
  }, 40_000)

  test('keyboard: the arrow keys move the highlight, Enter on it picks (and never sends), Escape closes it', async () => {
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
    await inline(page).waitFor()
    // it picked the pair, inline, and did not send the message
    expect(sent).toHaveLength(0)
    const wrote = await el.inputValue()
    expect(wrote.startsWith('Fix the flaky test @')).toBe(true)
    expect(await inline(page).textContent()).toBe(wrote.slice('Fix the flaky test '.length))
    await el.press('Backspace')
    // Escape still closes the list and picks nothing, even after the arrows moved the highlight
    await el.fill('Fix the flaky test @cod')
    await list(page).getByRole('option').first().waitFor()
    await el.press('ArrowDown')
    await el.press('Escape')
    await list(page).waitFor({ state: 'detached' })
    expect(await inline(page).count()).toBe(0)
    expect(await el.inputValue()).toBe('Fix the flaky test @cod')
    // and a letter after moving the highlight narrows the list instead of picking a pair
    await el.fill('Fix the flaky test @co')
    await list(page).getByRole('option').first().waitFor()
    await el.press('ArrowDown')
    await el.press('d')
    await until(() => list(page).getByRole('option').count(), (n) => n > 0)
    expect(await el.inputValue()).toBe('Fix the flaky test @cod')
    expect(await inline(page).count()).toBe(0)
    // Shift+Tab leaves the box backwards, as it always did, and picks nothing
    await el.fill('Fix the flaky test @cod')
    await list(page).getByRole('option').first().waitFor()
    await el.press('Shift+Tab')
    await list(page).waitFor({ state: 'detached' })
    expect(await inline(page).count()).toBe(0)
    expect(await el.inputValue()).toBe('Fix the flaky test @cod')
    await page.close()
  }, 40_000)

  test("Send hands the words and the exact pair over once, and the bubble draws the label where it sat: pending, from the log, after a reload and after Retry", async () => {
    const page = await open()
    const el = box(page)
    // typed, then picked: the words go to the coordinator with the pair, once, and its label's place with them
    await el.fill('Add a dark mode toggle @luna')
    await pick(page, /^pi .*GPT-6\.1-Luna/)
    // what shows at once is the label inline in the words, exactly as the box has them
    expect(await el.inputValue()).toBe('Add a dark mode toggle @GPT-6.1-Luna')
    await el.press('Enter')
    await until(async () => sent.length, (n) => n === 1)
    expect(sent[0].text).toBe('Add a dark mode toggle')
    expect(sent[0].target).toEqual({ agent: 'pi', model: 'cliproxy-group/gpt-6.1-luna' })
    expect(sent[0].mentionAt).toBe(22)
    await shown(page, 'Add a dark mode toggle').waitFor()
    expect(await shown(page, 'Add a dark mode toggle').textContent()).toBe('@GPT-6.1-Luna')
    expect((await page.locator('[data-you]', { hasText: 'Add a dark mode toggle' }).last().textContent())?.trim()).toBe('Add a dark mode toggle @GPT-6.1-Luna')
    // the box is empty again, with nothing of the pick in it
    expect(await el.inputValue()).toBe('')
    expect(await mirror(page).count()).toBe(0)
    // a reload reads the same message from the chat's own log, and draws the label in the same place
    await page.reload()
    await box(page).first().waitFor()
    await shown(page, 'Add a dark mode toggle').waitFor()
    expect((await page.locator('[data-you]', { hasText: 'Add a dark mode toggle' }).last().textContent())?.trim()).toBe('Add a dark mode toggle @GPT-6.1-Luna')
    // a typed @ that was never picked is just words, and no pair or place rides along
    await el.fill('Ping @elias about the release')
    await el.press('Enter')
    await until(async () => sent.length, (n) => n === 2)
    expect(sent[1].text).toBe('Ping @elias about the release')
    expect(sent[1].target).toBeUndefined()
    expect(sent[1].mentionAt).toBeUndefined()
    expect(await shown(page, 'Ping @elias').count()).toBe(0)
    // the same with the picker open on a token: Enter alone sends the words as typed, it does not pick a pair
    await el.fill('Ping @cod')
    await list(page).getByRole('option').first().waitFor()
    await el.press('Enter')
    await until(async () => sent.length, (n) => n === 3)
    expect(sent[2].text).toBe('Ping @cod')
    expect(sent[2].target).toBeUndefined()
    // a picked label on its own is not a request: Send leaves it in the box, and asks for nothing
    const tasks = world.tasks.length
    await el.fill('@luna')
    await pick(page, /^pi .*GPT-6\.1-Luna/)
    await el.press('Enter')
    await page.waitForTimeout(300)
    expect(sent).toHaveLength(3)
    expect(world.tasks.length).toBe(tasks)
    expect(await el.inputValue()).toBe('@GPT-6.1-Luna')
    // a slash command goes into the CLI as it is: no pair beside it, and no model's label inside it
    await el.fill('/model @luna')
    await pick(page, /^pi .*GPT-6\.1-Luna/)
    expect(await el.inputValue()).toBe('/model @GPT-6.1-Luna')
    await el.press('Enter')
    await until(async () => sent.length, (n) => n === 4)
    expect(sent[3].text).toBe('/model')
    expect(sent[3].target).toBeUndefined()
    expect(sent[3].mentionAt).toBeUndefined()
    await page.close()
  }, 40_000)

  test('a send that fails keeps the pick and its label for Retry, and Retry sends the same pair again', async () => {
    const page = await open()
    const el = box(page)
    await el.fill('Add a small task @luna')
    await pick(page, /^pi .*GPT-6\.1-Luna/)
    sending.fail = true
    try {
      await el.press('Enter')
      const notSent = page.getByRole('alert').filter({ hasText: 'Not sent' })
      await notSent.waitFor()
      expect(sent[0].target).toEqual({ agent: 'pi', model: 'cliproxy-group/gpt-6.1-luna' })
      // the bubble that didn't go through still shows the label where it sat in the words
      await shown(page, 'Add a small task').waitFor()
      expect((await page.locator('[data-you]', { hasText: 'Add a small task' }).last().textContent())?.trim()).toBe('Add a small task @GPT-6.1-Luna')
    } finally {
      sending.fail = false
    }
    const before = sent.length
    await page.getByRole('alert').filter({ hasText: 'Not sent' }).getByRole('button', { name: 'Retry' }).click()
    await until(async () => sent.length, (n) => n === before + 1)
    expect(sent.at(-1)!.target).toEqual({ agent: 'pi', model: 'cliproxy-group/gpt-6.1-luna' })
    expect(sent.at(-1)!.mentionAt).toBe(16)
    expect(sent.at(-1)!.text).toBe('Add a small task')
    await shown(page, 'Add a small task').waitFor()
    await page.close()
  }, 40_000)

  test('Home, a task chat and Autopilot keep the box they had: no picker, no label, no pair', async () => {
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
  }, 40_000)
})
