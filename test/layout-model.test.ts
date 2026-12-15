// The model beside the message box, in the real chat fixture: what it names, how it fits a phone, changing it in place
// on pi, refusing while busy or asleep, and the restart it asks for where a CLI has no in-place path.
import { afterAll, describe, expect, test } from 'bun:test'
import type { Page } from 'playwright-core'
import { layout, until } from './layout.ts'

const { browser, world, server, sending } = await layout({ everything: true })
const { setModels } = await import('../server/live/models.ts')

afterAll(() => setModels('pi', undefined))

const runtime = (model: string, modelLabel: string, effort?: string) => ({ model, modelLabel, ...(effort ? { effort } : {}), source: 'session' as const, at: Date.now() })
const at = (path: string) => `http://127.0.0.1:${server!.port}/${path}`
const button = (page: Page, chat: string) => page.locator(`[data-model-button][data-chat="${chat}"]`).first()
const composer = (page: Page, chat: string) => page.locator('[data-composer]').filter({ has: page.locator(`textarea[data-chat="${chat}"]`) }).first()
const boxOf = (page: Page, chat: string) => page.locator(`textarea[data-chat="${chat}"]`).first()

describe.skipIf(!browser)('the model beside the message box', () => {
  test('is always there in a coordinator and a task chat, and names the CLI’s own observed model, on phone and desktop', async () => {
    const p = world.snapshot().places.find((x) => !x.home && x.level === 2)!
    const task = 'GTM-15/Agent'
    const was = { p: world.chats[p.chat].agent, t: world.chats[task].agent, cli: world.chats[task].cli }
    world.chats[p.chat].agent = { kind: 'claude', model: 'claude-opus-5-5', modelLabel: 'Opus 5.5', effort: 'high', runtime: runtime('claude-sonnet-5-5', 'Sonnet 5.5', 'high') }
    world.chats[task].agent = { kind: 'codex', model: 'gpt-6-sol', modelLabel: 'GPT-6-Sol', effort: 'low', runtime: runtime('gpt-6.1-sol', 'GPT-6.1-Sol', 'high') }
    world.chats[task].cli = 'Codex'
    try {
      for (const [phone, width] of [[true, 390], [false, 1280]] as const) {
        const page = await browser!.newPage(phone ? { viewport: { width, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width, height: 800 } })
        try {
          for (const [taskId, want, absent] of [[undefined, 'Sonnet 5.5', 'Opus 5.5'], ['GTM-15', 'GPT-6.1-Sol', 'GPT-6-Sol']] as const) {
            await page.goto(at(`?place=${encodeURIComponent(p.id)}${taskId ? `&task=${taskId}` : ''}`))
            // nothing to open: it is there with the box, before any menu
            const b = button(page, taskId ? 'GTM-15/Agent' : p.chat)
            await b.waitFor()
            expect(await b.isVisible()).toBe(true)
            expect(await b.textContent()).toContain(want)
            expect(await b.textContent()).not.toContain(absent)
            const box = (await b.boundingBox())!
            expect(box.x).toBeGreaterThanOrEqual(0)
            expect(box.x + box.width).toBeLessThanOrEqual(width)
            // and it opens from the keyboard, every row reachable, Escape closing it
            await b.focus()
            await page.keyboard.press('Enter')
            await page.getByRole('menu', { name: 'Models' }).waitFor()
            await page.keyboard.press('ArrowDown')
            expect(await page.evaluate(() => document.activeElement?.getAttribute('role'))).toBe('menuitemradio')
            await page.keyboard.press('Escape')
            await page.getByRole('menu', { name: 'Models' }).waitFor({ state: 'detached' })
          }
        } finally {
          await page.close()
        }
      }
    } finally {
      world.chats[p.chat].agent = was.p
      world.chats[task].agent = was.t
      world.chats[task].cli = was.cli
    }
  }, 40_000)

  test('fits a long name on the narrowest phone without covering the box or the page', async () => {
    const p = world.snapshot().places.find((x) => !x.home && x.level === 2)!
    const was = world.chats[p.chat].agent
    const long = 'cliproxy-group/deepseek-v4.1-flash-1017-synthetic-very-long-model-name'
    world.chats[p.chat].agent = { kind: 'pi', model: long, modelLabel: long, effort: 'high', runtime: runtime(long, long, 'high') }
    setModels('pi', {
      models: [
        { id: long, label: long, efforts: ['low', 'high'] },
        { id: 'other/short', label: 'Short', efforts: [] },
      ],
      efforts: ['low', 'high'],
    })
    const page = await browser!.newPage({ viewport: { width: 320, height: 844 }, hasTouch: true })
    try {
      await page.goto(at(`?place=${encodeURIComponent(p.id)}`))
      const b = button(page, p.chat)
      await b.waitFor()
      const box = (await b.boundingBox())!
      const composerBox = (await composer(page, p.chat).boundingBox())!
      const words = await b.locator('[data-model-label]').evaluate((el) => ({ client: el.clientWidth, scroll: el.scrollWidth }))
      // cut with an ellipsis, its whole name still there for a screen reader, inside the phone's width
      expect(words.scroll).toBeGreaterThan(words.client)
      expect(await b.getAttribute('aria-label')).toContain(long)
      expect(box.x + box.width).toBeLessThanOrEqual(320)
      // attached above the box, never over it, and the words keep room to type
      expect(box.y + box.height).toBeLessThanOrEqual(composerBox.y + 1)
      expect((await boxOf(page, p.chat).boundingBox())!.width).toBeGreaterThan(60)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
      // Escape closes it from the keyboard too
      await b.click()
      await page.getByRole('menu', { name: 'Models' }).waitFor()
      await page.keyboard.press('Escape')
      await page.getByRole('menu', { name: 'Models' }).waitFor({ state: 'detached' })
    } finally {
      world.chats[p.chat].agent = was
      setModels('pi', undefined)
      await page.close()
    }
  }, 30_000)

  test('a pi chat changes on the same session and only that chat; a switch refused at apply time leaves the old one', async () => {
    const p = world.snapshot().places.find((x) => !x.home && x.level === 2)!
    const t = world.tasks.find((x) => x.id === 'GTM-15')!
    const key = 'GTM-15/Agent'
    const was = { agent: world.chats[key].agent, cli: world.chats[key].cli, status: t.status }
    setModels('pi', {
      models: [
        { id: 'openai/gpt-5.5', label: 'GPT-5.5', efforts: ['low', 'high'] },
        { id: 'openai/gpt-5.6', label: 'GPT-5.6', efforts: ['low', 'high'] },
      ],
      efforts: ['low', 'high'],
    })
    world.chats[key].agent = { kind: 'pi', model: 'openai/gpt-5.5', modelLabel: 'GPT-5.5', effort: 'high', runtime: runtime('openai/gpt-5.5', 'GPT-5.5', 'high') }
    world.chats[key].cli = 'pi'
    t.status = 'ready'
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
    try {
      await page.goto(at(`?place=${encodeURIComponent(p.id)}&task=GTM-15`))
      const b = button(page, key)
      await b.waitFor()
      expect(await b.textContent()).toContain('GPT-5.5')
      await b.click()
      await page.getByRole('menuitemradio', { name: 'GPT-5.6', exact: true }).click()
      // the label follows the CLI's own report, not the pick
      await until(() => b.textContent(), (s) => !!s?.includes('GPT-5.6'))
      // busy at apply time: nothing is typed, the model it was on stays, and the chat says why. Either the list was
      // already drawn on a ready agent and the server refuses the pick, or a refresh caught the turn and the list says so
      t.status = 'work'
      await b.click()
      const menu = page.getByRole('menu', { name: 'Models' })
      await menu.waitFor()
      await Bun.sleep(400)
      const row = page.getByRole('menuitemradio', { name: 'GPT-5.5', exact: true })
      if (await row.isDisabled()) {
        expect(await menu.textContent()).toMatch(/working/i)
      } else {
        await row.click()
        await page.locator('[role=alert]', { hasText: 'working' }).last().waitFor()
      }
      expect(await b.textContent()).toContain('GPT-5.6')
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    } finally {
      t.status = was.status
      world.chats[key].agent = was.agent
      world.chats[key].cli = was.cli
      setModels('pi', undefined)
      await page.close()
    }
  }, 40_000)

  test('keeps a known model visible as last used while its agent sleeps, and offers no change while it works', async () => {
    const p = world.snapshot().places.find((x) => !x.home && x.level === 2)!
    const was = world.chats[p.chat].agent
    let doneWas: typeof was
    p.asleep = true
    world.chats[p.chat].agent = { kind: 'claude', model: 'claude-opus-5-5', modelLabel: 'Opus 5.5', effort: 'high', runtime: runtime('claude-opus-5-5', 'Opus 5.5', 'high') }
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
    try {
      await page.goto(at(`?place=${encodeURIComponent(p.id)}`))
      const b = button(page, p.chat)
      await b.waitFor()
      expect(await b.textContent()).toContain('Opus 5.5')
      expect(await b.textContent()).toContain('last used')
      expect(await b.getAttribute('data-model-readonly')).toBe('')
      await b.click()
      expect(await page.getByRole('menu', { name: 'Models' }).textContent()).toContain('asleep')
      expect(await page.getByRole('menuitemradio').first().isDisabled()).toBe(true)
      await page.keyboard.press('Escape')
      // a working task: visible, read only, with why
      await page.goto(at('?place=p%3Avm-str%3Aherdr-projects&task=HP-202'))
      const b2 = button(page, 'HP-202/Agent')
      await b2.waitFor()
      await b2.click()
      expect(await page.getByRole('menu', { name: 'Models' }).textContent()).toMatch(/working/i)
      await page.keyboard.press('Escape')
      // a finished task keeps the model its CLI last reported, marked last used, and takes no change
      const done = 'GTM-12/Agent'
      doneWas = world.chats[done].agent
      world.chats[done].agent = { kind: 'claude', model: 'claude-opus-5-5', modelLabel: 'Opus 5.5', effort: 'high', runtime: runtime('claude-opus-5-5', 'Opus 5.5', 'high') }
      await page.goto(at('?place=p%3Avm-str%3Agtm&task=GTM-12'))
      const b3 = button(page, 'GTM-12/Agent')
      await b3.waitFor()
      expect(await b3.textContent()).toContain('Opus 5.5')
      expect(await b3.textContent()).toContain('last used')
      expect(await b3.getAttribute('data-model-readonly')).toBe('')
      await b3.click()
      expect(await page.getByRole('menu', { name: 'Models' }).textContent()).toMatch(/done/i)
    } finally {
      p.asleep = false
      world.chats[p.chat].agent = was
      if (doneWas) world.chats['GTM-12/Agent'].agent = doneWas
      await page.close()
    }
  }, 30_000)

  test('a draft, an attachment, a message on its way and the reading position are left alone by the picker', async () => {
    const p = world.snapshot().places.find((x) => !x.home && x.level === 2)!
    const was = world.chats[p.chat].agent
    world.chats[p.chat].agent = { kind: 'claude', model: 'claude-opus-5-5', modelLabel: 'Opus 5.5', effort: 'high', runtime: runtime('claude-opus-5-5', 'Opus 5.5', 'high') }
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
    let release: () => void = () => undefined
    const cancelSheet = async () => {
      const sheet = page.getByRole('alertdialog', { name: /Restart .* to change model\?/ })
      await sheet.waitFor()
      await sheet.getByRole('button', { name: 'Cancel' }).click()
      await sheet.waitFor({ state: 'detached' })
    }
    try {
      await page.goto(at(`?place=${encodeURIComponent(p.id)}`))
      const b = button(page, p.chat)
      await b.waitFor()
      const box = boxOf(page, p.chat)
      const own = composer(page, p.chat)
      // read further up: the picker must leave that place alone
      await page.evaluate(() => {
        const el = document.querySelector('[data-msg]')!.closest('.overflow-y-auto') as HTMLElement
        el.scrollTop = 0
      })
      const reading = await page.evaluate(() => (document.querySelector('[data-msg]')!.closest('.overflow-y-auto') as HTMLElement).scrollTop)
      await box.fill('a draft to keep')
      await own.locator('button[aria-label="Attach files and more"]').click()
      await page.setInputFiles('input[name="file"]', [{ name: 'keep.txt', mimeType: 'text/plain', buffer: Buffer.from('keep') }])
      const files = page.getByRole('list', { name: 'Attached files' })
      await files.getByText('keep.txt').waitFor()
      await page.waitForFunction(() => !document.querySelector('[data-attachment-state="uploading"], [data-attachment-state="finishing"]'))
      // open a model, ask for the restart, then back out: the draft, the attachment and the reading place stay
      await b.click()
      await page.getByRole('menuitemradio', { name: /^Sonnet 5.5/ }).click()
      await cancelSheet()
      expect(await box.inputValue()).toBe('a draft to keep')
      expect(await files.getByText('keep.txt').count()).toBe(1)
      const after = await page.evaluate(() => (document.querySelector('[data-msg]')!.closest('.overflow-y-auto') as HTMLElement).scrollTop)
      expect(Math.abs(after - reading)).toBeLessThan(3)
      // a message on its way while the picker opens again: it is left to go in
      sending.hold = new Promise<void>((r) => (release = r))
      await box.fill('on its way')
      await own.locator('button[aria-label=Send]').click()
      const waiting = page.getByText('on its way').last()
      await waiting.waitFor()
      await b.click()
      await page.getByRole('menuitemradio', { name: /^Sonnet 5.5/ }).click()
      await cancelSheet()
      expect(await waiting.isVisible()).toBe(true)
      release()
      sending.hold = null
    } finally {
      release()
      sending.hold = null
      world.chats[p.chat].agent = was
      await page.close()
    }
  }, 40_000)

  test('asks first where a restart is needed: Cancel keeps the model, the draft and the other chat; Restart keeps the draft and changes no Settings', async () => {
    const p = world.snapshot().places.find((x) => !x.home && x.level === 2)!
    const other = 'GTM-15/Agent'
    const was = { p: world.chats[p.chat].agent!, o: world.chats[other].agent! }
    const stores = JSON.stringify(world.stores)
    world.chats[p.chat].agent = { kind: 'claude', model: 'claude-opus-5-5', modelLabel: 'Opus 5.5', effort: 'high', runtime: runtime('claude-opus-5-5', 'Opus 5.5', 'high') }
    const otherRun = { kind: 'claude', model: 'claude-sonnet-5-5', modelLabel: 'Sonnet 5.5', effort: 'medium', runtime: runtime('claude-sonnet-5-5', 'Sonnet 5.5', 'medium') }
    world.chats[other].agent = otherRun
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
    try {
      await page.goto(at(`?place=${encodeURIComponent(p.id)}`))
      const b = button(page, p.chat)
      await b.waitFor()
      const box = boxOf(page, p.chat)
      const own = composer(page, p.chat)
      await page.getByRole('button', { name: 'Attach files and more' }).first().click()
      await page.setInputFiles('input[name="file"]', [{ name: 'span.txt', mimeType: 'text/plain', buffer: Buffer.from('span') }])
      const files = page.getByRole('list', { name: 'Attached files' })
      await files.getByText('span.txt').waitFor()
      await page.waitForFunction(() => !document.querySelector('[data-attachment-state="uploading"], [data-attachment-state="finishing"]'))
      await box.fill('half a message to keep')
      await b.click()
      await page.getByRole('menuitemradio', { name: /^Sonnet 5.5/ }).click()
      const sheet = page.getByRole('alertdialog', { name: /Restart .* to change model\?/ })
      await sheet.waitFor()
      expect(await sheet.textContent()).toContain('same chat, its session and its work')
      expect(await sheet.textContent()).toContain('Effort stays High.')
      await sheet.getByRole('button', { name: 'Cancel' }).click()
      await sheet.waitFor({ state: 'detached' })
      // the old model stays, the draft stays, and the other chat is untouched
      expect(await b.textContent()).toContain('Opus 5.5')
      expect(await box.inputValue()).toBe('half a message to keep')
      expect(world.chats[other].agent).toEqual(otherRun)
      // ask again and restart: the same chat and session, no Settings, and the draft is still there
      await b.click()
      await page.getByRole('menuitemradio', { name: /^Sonnet 5.5/ }).click()
      await page.getByRole('alertdialog', { name: /Restart .* to change model\?/ }).getByRole('button', { name: 'Restart', exact: true }).click()
      await page.getByRole('alertdialog', { name: /Restart .* to change model\?/ }).waitFor({ state: 'detached' })
      await until(() => b.textContent(), (s) => !!s?.includes('Not reported'))
      expect(await box.inputValue()).toBe('half a message to keep')
      expect(await files.getByText('span.txt').count()).toBe(1)
      expect(world.chats[p.chat].messages.at(-1)?.card).toMatchObject({ restart: true, text: 'Restarted on Claude Code (Sonnet 5.5, high)' })
      expect(world.chats[other].agent).toEqual(otherRun)
      expect(JSON.stringify(world.stores)).toBe(stores)
    } finally {
      world.chats[p.chat].agent = was.p
      world.chats[other].agent = was.o
      await page.close()
    }
  }, 40_000)
})
