// What an agent does, calmly and in words, in a real browser (layout.ts): a turn's steps as a few quiet rows, what it
// does now in one line, and a tag above the message box while background work runs, each opening one level deeper.
import { describe, expect, test } from 'bun:test'
import { layout, settled } from './layout.ts'

const { browser, server, world } = await layout()
const at = (q: string) => `http://127.0.0.1:${server?.port}/?${q}`
const HP202 = at('place=p%3Avm-str%3Aherdr-projects&task=HP-202')
const GTM15 = at('place=p%3Avm-str%3Agtm&task=GTM-15')

describe.skipIf(!browser)('activity', () => {
  test('a finished turn is a few quiet rows in words before its reply; a row opens to its command and output, a diff in its colours (phone)', async () => {
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    await page.goto(GTM15)
    const block = page.locator('[data-activity]')
    await block.waitFor()
    // the three rows that say most, in words, and how many more: no command line anywhere
    const rows = block.locator('[data-row] > button')
    expect(await rows.allInnerTexts()).toEqual([
      expect.stringMatching(/^Edited 2 files: webhook\.ts, webhook\.test\.ts\s*\+7 −2$/),
      'Ran the webhook tests: 1 failed, 1 passed',
      'Ran the webhook tests: 3 passed',
    ])
    expect(await block.locator('[data-more]').innerText()).toMatch(/^5 more · \d+m$/)
    expect(await block.innerText()).not.toMatch(/bun test|2>&1|\/w\/gtm/)
    // calm: no bubble, each row one line (a phone's rows are 36px for a finger; two lines would be 56), before the reply
    // it led to
    const first = (await rows.first().boundingBox())!
    expect(first.height).toBeLessThan(44)
    expect(await rows.first().evaluate((b) => getComputedStyle(b).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
    const reply = (await page.getByText('Done. It now checks the raw body').boundingBox())!
    expect(first.y).toBeLessThan(reply.y)
    // a failed run shows its failure; a tap opens its command and its output at once
    const failed = rows.nth(1)
    expect(await failed.locator('svg').evaluate((s) => getComputedStyle(s).fill)).not.toBe(await rows.nth(2).locator('svg').evaluate((s) => getComputedStyle(s).fill))
    await failed.tap()
    expect(await failed.getAttribute('aria-expanded')).toBe('true')
    await block.getByText('bun test webhook 2>&1 | tail -20').waitFor()
    await block.locator('pre', { hasText: '1 fail' }).waitFor()
    // the edits: each file's step, and its diff on a tap
    await rows.first().tap()
    await block.getByRole('button', { name: /^Edited webhook\.test\.ts/ }).tap()
    const plus = block.locator('pre span', { hasText: "+test('accepts a re-encoded body'" })
    await plus.waitFor()
    expect(await plus.evaluate((e) => getComputedStyle(e).color)).not.toBe(await block.locator('pre span', { hasText: '@@' }).first().evaluate((e) => getComputedStyle(e).color))
    // the rest
    await block.locator('[data-more]').tap()
    await block.locator('[data-row] > button', { hasText: 'Asked a subagent to review the signature fix' }).waitFor()
    expect(await rows.allInnerTexts()).toEqual([
      'Searched the code for “verifySignature”',
      'Read 4 files: webhook.ts, webhook.test.ts, crypto.ts +1',
      expect.stringMatching(/Edited 2 files: webhook\.ts, webhook\.test\.ts/),
      'Ran the webhook tests: 1 failed, 1 passed',
      'Ran the webhook tests: 3 passed',
      'Asked a subagent to review the signature fix',
      'Checked the types',
      'Committed the changes',
    ])
    await page.close()
  }, 30_000)

  test('while it works: what it does now in words, ticking; background work in a tag above the message box (phone)', async () => {
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    await page.goto(HP202)
    const live = page.locator('[data-live] > button')
    await live.waitFor()
    expect(await live.innerText()).toMatch(/^Reading mute\.test\.ts\s*\d+m \d+s$/)
    // no bubble and no typing dots: one quiet line
    expect(await live.evaluate((b) => getComputedStyle(b).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
    expect(await page.locator('.typing').count()).toBe(0)
    const before = await live.innerText()
    await page.waitForTimeout(1100)
    expect(await live.innerText()).not.toBe(before)
    // its rows so far open in place
    await live.tap()
    await page.locator('[data-live] [data-row]', { hasText: 'Asked a subagent: Review the mute fix' }).waitFor()
    await page.locator('[data-live] [data-row]', { hasText: 'Read 3 files: call.ts, voice.ts, mute.test.ts' }).waitFor()

    // the tag sits centered just above the message box, so it never scrolls away; background agents are subagents
    const tag = page.locator('button[data-jobs]')
    expect(await tag.innerText()).toBe('1 subagent · 1 shell')
    const t = (await tag.boundingBox())!
    const composer = (await page.getByRole('textbox', { name: /Message HP-202/ }).boundingBox())!
    expect(t.y + t.height).toBeLessThanOrEqual(composer.y)
    expect(Math.abs(t.x + t.width / 2 - 195)).toBeLessThan(2)
    // a tap: each piece, what it does now and for how long; then one piece's own steps, and back
    await tag.tap()
    const sheet = page.getByRole('dialog', { name: 'In the background' })
    await sheet.waitFor()
    await sheet.getByText('Subagent · Reading call.test.ts').waitFor()
    await sheet.getByText('Shell · … running layout-voice').waitFor()
    await sheet.getByRole('button', { name: /Review the mute fix/ }).tap()
    const job = page.getByRole('dialog', { name: 'Review the mute fix' })
    await job.getByText('Searched for “onended”').waitFor()
    await job.getByRole('button', { name: 'Back' }).tap()
    await sheet.getByRole('button', { name: /Running tests/ }).tap()
    await page.getByRole('dialog', { name: 'Running tests' }).locator('pre', { hasText: 'mute keeps the call' }).waitFor()
    await page.close()
  }, 30_000)

  test('a coordinator shows its turns’ rows too, with no background words in its header; no task row shows background work (desktop, dark)', async () => {
    const page = await browser!.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' })
    await page.goto(at('place=p%3Avm-str%3Aherdr-projects'))
    const rows = page.locator('[data-activity] [data-row] > button')
    await rows.first().waitFor()
    expect(await rows.allInnerTexts()).toEqual(['Checked the task list', 'Checked GTM-15’s pull request checks', 'Read HEARTBEAT.md'])
    expect(await page.locator('[data-chrome]').first().innerText()).not.toMatch(/background|running|working/)
    const row = page.locator('section[aria-label="Tasks"] li', { hasText: 'Voice call drops on mute' })
    await row.waitFor()
    expect(await row.locator('[data-jobs]').count()).toBe(0)
    expect(await row.innerText()).not.toMatch(/agent|shell|running/)
    await page.close()
  }, 30_000)

  // a turn's first step reaches its log a moment after herdr says it works: until then the chat shows three dots where
  // the live line goes. The two take one height, so a working turn going from one to the other never moves the messages
  // above it (a coordinator chat jumped 16px, 24px on a phone, at each swap, and read as a flicker while it worked).
  test('a working coordinator chat holds still: its dots and its live line take one height, so what shows never moves (phone)', async () => {
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const key = 'p:vm-str:herdr-projects'
    const chat = world.chats[key]
    // its agent works on a turn, as it does for minutes at a time
    const turn = { ...world.chats['HP-202/Agent'].live!, at: Date.now() - 300_000 }
    chat.working = true
    chat.live = turn
    try {
      await page.goto(at('place=p%3Avm-str%3Aherdr-projects'))
      await page.locator('[data-live] > button').waitFor()
      await settled(page)
      /** it follows its newest message: where a chat above it would sit while it does */
      const atNewest = () =>
        page.waitForFunction(() => {
          const list = [...document.querySelectorAll('[data-messages]')].find((l) => l.querySelector('[data-live], .typing'))
          const box = list?.parentElement?.parentElement
          return !!box && box.scrollHeight - box.scrollTop - box.clientHeight < 2
        })
      /** what shows: each message's place on screen, how tall the list and the turn's room at its end are, and how far the
       *  chat ends short of its newest message (0 while it follows it) */
      const seen = () =>
        page.evaluate(() => {
          const list = [...document.querySelectorAll('[data-messages]')].find((l) => l.querySelector('[data-live], .typing'))!
          const box = list.parentElement!.parentElement!
          const slot = list.querySelector<HTMLElement>('[data-live], .typing')!.parentElement!
          return {
            slot: Math.round(slot.getBoundingClientRect().height),
            list: Math.round(list.getBoundingClientRect().height),
            short: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight),
            rows: [...list.querySelectorAll('[data-arrive]')].map((r) => +r.getBoundingClientRect().top.toFixed(1)),
          }
        })
      await atNewest()
      const line = await seen()
      // its log says nothing of the turn for a moment (before its first step, and again between steps): the dots, in the
      // same room, over and over, as a turn's updates come and go
      for (let i = 0; i < 3; i++) {
        chat.live = undefined
        world.emit('chat', key)
        await page.locator('.typing').waitFor()
        await settled(page)
        expect(await seen()).toEqual(line)
        // its step lands again: the line, and nothing above it moved either
        chat.live = turn
        world.emit('chat', key)
        await page.locator('[data-live]').waitFor()
        await settled(page)
        expect(await seen()).toEqual(line)
      }
    } finally {
      // as it was, and closed: no other test of this file reads a chat this one left working
      chat.working = undefined
      chat.live = undefined
      world.emit('chat', key)
      await page.close()
    }
  }, 30_000)

  // a turn that will not reply (a coordinator working through news, or one it began itself) shows no dots, whatever its
  // terminal says, so between its steps there was nothing at the end of the chat: its room came and went with each step's
  // line, and every message on screen jumped 58px with it, over and over, as the turn's updates arrived (a flicker while
  // it worked). The room is its all the while it works, empty or not.
  test('a chat whose turn will not reply holds still: its room stays through the nothing between its steps (phone)', async () => {
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const key = 'p:vm-str:herdr-projects'
    const chat = world.chats[key]
    // a turn herdr says it works, and no reply on its way: only what it does now shows, never the dots
    const turn = { ...world.chats['HP-202/Agent'].live!, at: Date.now() - 300_000 }
    chat.working = true
    chat.background = true
    chat.live = turn
    try {
      await page.goto(at('place=p%3Avm-str%3Aherdr-projects'))
      await page.locator('[data-live] > button').waitFor()
      await settled(page)
      /** it follows its newest message: where a chat above it would sit while it does */
      const atNewest = () =>
        page.waitForFunction(() => {
          const box = document.querySelector('[data-messages]')?.parentElement?.parentElement
          return !!box && box.scrollHeight - box.scrollTop - box.clientHeight < 2
        })
      /** what shows: each message's place on screen, how tall the list and the room at its end are, and how far the chat
       *  ends short of its newest message (0 while it follows it) */
      const seen = () =>
        page.evaluate(() => {
          const list = document.querySelector('[data-messages]')!
          const box = list.parentElement!.parentElement!
          const room = list.querySelector<HTMLElement>('[data-tail]')
          return {
            // none at all when nothing keeps the end of the chat: what a turn that shows nothing used to leave
            room: room ? Math.round(room.getBoundingClientRect().height) : 0,
            list: Math.round(list.getBoundingClientRect().height),
            short: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight),
            rows: [...list.querySelectorAll('[data-arrive]')].map((r) => +r.getBoundingClientRect().top.toFixed(1)),
          }
        })
      await atNewest()
      const line = await seen()
      // the room this change keeps, and the messages whose places it is about: the demo chat's own, so an empty list can
      // never make the comparisons below pass by having nothing to compare
      expect(line.rows.length).toBeGreaterThan(3)
      expect(line.room).toBeGreaterThan(0)
      // its step ends (a tool call returns, and its words come next) and the next one has not reached its log: no dots
      // to take the line's place, and the room stays, so nothing above it moves
      for (let i = 0; i < 3; i++) {
        chat.live = undefined
        world.emit('chat', key)
        await page.waitForFunction(() => !document.querySelector('[data-live]'))
        await settled(page)
        expect(await page.locator('[data-tail] .typing').count()).toBe(0)
        expect(await seen()).toEqual(line)
        // its next step lands: the line, in the room it kept
        chat.live = turn
        world.emit('chat', key)
        await page.locator('[data-live]').waitFor()
        await settled(page)
        expect(await seen()).toEqual(line)
      }
      // and once it stops, the room goes: a chat with nothing to show keeps none of it
      chat.working = undefined
      chat.background = undefined
      chat.live = undefined
      world.emit('chat', key)
      await page.waitForFunction(() => !document.querySelector('[data-tail]'))
      await settled(page)
      expect((await seen()).room).toBe(0)
    } finally {
      // as it was, and closed: no other test of this file reads a chat this one left working
      chat.working = undefined
      chat.background = undefined
      chat.live = undefined
      world.emit('chat', key)
      await page.close()
    }
  }, 30_000)

  // while an agent works, what it runs in the background (a reviewer subagent, a test run) comes and goes, and the tag
  // that says so sits just above the message box. The tag's row used to come and go with it: the chat lost 34px and got
  // them back each time a piece started and finished, and every message on screen moved up, then down, again and again
  // while the agent worked — at its newest message and read further up alike (measured frame by frame in the preview:
  // 34px each way, a phone's width, no message arriving). Its row is the chat's all the while it works, with a tag in it
  // or without one, so nothing above it moves; and a reply that does arrive still brings the chat to its newest message.
  test('a working chat holds still while background work starts and ends, at its newest message and read further up (phone)', async () => {
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const key = 'p:vm-str:herdr-projects'
    const chat = world.chats[key]
    const working = world.chats['HP-202/Agent']
    // a turn it works on, and the two pieces it runs in the background
    const turn = { ...working.live!, at: Date.now() - 300_000 }
    const jobs = working.jobs!
    const was = chat.messages
    // a chat well more than a screen long, so reading further up is a real scroll and the arrow that says so shows
    const long = Array.from({ length: 30 }, (_, i) => ({ id: `hold-${i}`, who: 'agent' as const, text: `Line ${i + 1} of a reply that takes a line or two at a phone's width.`, at: Date.now() + i }))
    type Shot = { top: number; short: number; rows: [string, number][]; room: number; tag: number; shown: boolean; line: boolean }
    /** every frame until stopped: where the chat is scrolled, each message's place on screen, and the rows under the
     *  messages (the chat's room at its end, the tag's row above the message box) */
    const watch = () =>
      page.evaluate(() => {
        const list = document.querySelector('[data-messages]') as HTMLElement
        const box = list.parentElement!.parentElement as HTMLElement
        const shots: { top: number; short: number; rows: [string, number][]; room: number; tag: number; shown: boolean; line: boolean }[] = []
        const w = window as unknown as { shots: typeof shots; done: boolean }
        w.shots = shots
        w.done = false
        const frame = () => {
          const slot = document.querySelector<HTMLElement>('[data-jobs-slot]')
          shots.push({
            top: Math.round(box.scrollTop),
            short: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight),
            rows: [...list.querySelectorAll<HTMLElement>('[data-arrive]')].map((r) => [r.dataset.arrive!, +r.getBoundingClientRect().top.toFixed(1)]),
            room: Math.round((list.querySelector('[data-tail]') as HTMLElement).getBoundingClientRect().height),
            tag: slot ? Math.round(slot.getBoundingClientRect().height) : 0,
            // the tag itself, not just the row kept for it: drawn and in the accessibility tree
            shown: !!document.querySelector('button[data-jobs]'),
            // where the replies that came in while you read further up begin
            line: !!document.querySelector('[data-new-line]'),
          })
          if (!w.done) requestAnimationFrame(frame)
        }
        requestAnimationFrame(frame)
      })
    const shots = () => page.evaluate(() => (window as unknown as { shots: Shot[] }).shots)
    const stop = () => page.evaluate(() => ((window as unknown as { done: boolean }).done = true))
    /** how far the message that moves most ends up from where it first showed: counts what shows over many frames
     *  too, not only a step between two of them. Only the messages that were there when the recording began: one that
     *  arrives during it has no place it was held at, and its own entrance (motion.ts: 10px up and 2% smaller, which a
     *  recording started before it measures in full) is not what you were reading moving */
    const drift = (rec: Shot[]) => {
      const before = new Set((rec[0]?.rows ?? []).map(([k]) => k))
      const first = new Map<string, number>()
      let worst = 0
      for (const f of rec) {
        for (const [k, top] of f.rows) {
          if (!before.has(k)) continue
          const was = first.get(k)
          if (was === undefined) first.set(k, top)
          else worst = Math.max(worst, Math.abs(top - was))
        }
      }
      return worst
    }
    /** the messages that stayed on screen through a recording: one holding still is worth nothing if the chat drew
     *  none of them */
    const throughout = (rec: Shot[]) => {
      const seen = new Map<string, number>()
      for (const f of rec) for (const [k, top] of f.rows) if (top > 0 && top < 844) seen.set(k, (seen.get(k) ?? 0) + 1)
      return [...seen].filter(([, n]) => n > rec.length * 0.9).map(([k]) => k)
    }
    /** background work starting, changing and ending through a turn, with no message of its own: one piece, then two,
     *  then none, then the other alone, then none again, then both */
    const toil = async () => {
      for (const next of [jobs.slice(0, 1), jobs, undefined, jobs.slice(1), undefined, jobs]) {
        if (next) chat.jobs = next
        else delete chat.jobs
        world.emit('chat', key)
        await page.waitForTimeout(400)
      }
    }
    const newest = () =>
      page.waitForFunction(() => {
        const box = document.querySelector('[data-messages]')?.parentElement?.parentElement
        return !!box && box.scrollHeight - box.scrollTop - box.clientHeight < 2
      })
    // read further up, the arrow says `Jump to the latest` and, with replies in meanwhile, `1 new reply: jump to the
    // latest`: a suffix match has to say so (an attribute selector is case-sensitive without `i`)
    const arrow = page.locator('button[aria-label$="jump to the latest" i]')
    try {
      chat.working = true
      chat.live = turn
      await page.goto(at('place=p%3Avm-str%3Aherdr-projects'))
      await page.locator('[data-live] > button').waitFor()
      chat.messages = [...was, ...long]
      world.emit('chat', key)
      await newest()
      await settled(page)

      // at its newest message: the tag comes and goes twice over, and nothing above it moves
      await watch()
      await page.waitForTimeout(250)
      await toil()
      await stop()
      const bottom = await shots()
      // there was a tag to hold still for: it showed, and it went
      expect(bottom.some((f) => f.shown)).toBe(true)
      expect(bottom.some((f) => !f.shown)).toBe(true)
      expect(bottom.length).toBeGreaterThan(30)
      expect(drift(bottom)).toBeLessThan(1)
      // and messages were there to move: some showed on screen through the whole of it
      expect(throughout(bottom).length).toBeGreaterThan(1)
      // and the chat stayed at its newest message throughout, in one row's height under the messages
      expect(Math.max(...bottom.map((f) => f.short))).toBeLessThan(2)
      expect([...new Set(bottom.map((f) => f.tag))].length).toBe(1)
      expect(bottom[0].tag).toBeGreaterThan(20)

      // read further up: a scroll past the near-bottom band the arrow shows in, whatever the chat's own length (a
      // fixed scrollTop clamps at the newest message on a chat that is little more than a screen long, which is still
      // the bottom: no arrow, and nothing to hold still)
      const up = await page.evaluate(() => {
        const box = document.querySelector('[data-messages]')!.parentElement!.parentElement as HTMLElement
        box.scrollTop = Math.max(0, box.scrollHeight - box.clientHeight - 400)
        return { top: Math.round(box.scrollTop), left: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight) }
      })
      expect(up.left).toBeGreaterThan(80)
      expect(up.top).toBeGreaterThan(80)
      await arrow.waitFor()
      await page.waitForTimeout(250)
      await watch()
      await toil()
      await stop()
      const away = await shots()
      expect(away.some((f) => f.shown)).toBe(true)
      expect(away.some((f) => !f.shown)).toBe(true)
      expect(drift(away)).toBeLessThan(1)
      expect(throughout(away).length).toBeGreaterThan(1)
      expect([...new Set(away.map((f) => f.top))]).toEqual([up.top])

      // a reply arriving while they read further up does not pull them away from what they are reading: the chat holds
      // where they put it, and says so (the arrow counts the reply)
      await watch()
      await page.waitForTimeout(250)
      chat.messages = [...chat.messages, { id: 'hold-unseen', who: 'agent' as const, text: 'Also: the voice tests pass again.', at: Date.now() + 50 }]
      world.emit('chat', key)
      await page.waitForTimeout(500)
      await stop()
      const readOn = await shots()
      expect(drift(readOn)).toBeLessThan(1)
      expect([...new Set(readOn.map((f) => f.top))]).toEqual([up.top])
      expect(await arrow.getAttribute('aria-label')).toMatch(/^1 new reply: jump to the latest$/)
      // and the New line came with it, in the same frame: it was a separate frame once, and the reply it marks dropped
      // the height of it and the list's gap (38px, which this recording caught on main)
      const withIt = readOn.filter((f) => f.rows.some(([k]) => k === 'hold-unseen'))
      expect(withIt.length).toBeGreaterThan(2)
      expect(withIt.every((f) => f.line)).toBe(true)

      // a reply that does arrive: the chat comes to it, as it should, so the holding above is not a chat that stopped
      // following its own replies
      await page.evaluate(() => {
        const box = document.querySelector('[data-messages]')!.parentElement!.parentElement as HTMLElement
        box.scrollTop = box.scrollHeight
      })
      await arrow.waitFor({ state: 'detached' })
      await watch()
      await page.waitForTimeout(250)
      const mark = (await shots()).length
      chat.messages = [...chat.messages, { id: 'hold-reply', who: 'agent' as const, text: 'Done: the mute fix is in.', at: Date.now() + 100 }]
      world.emit('chat', key)
      await page.waitForTimeout(500)
      await stop()
      const replied = await shots()
      expect(drift(replied.slice(mark))).toBeGreaterThan(20)
      expect(replied.at(-1)!.short).toBeLessThan(2)
    } finally {
      // as it was, and closed: no other test of this file reads a chat this one left working
      chat.messages = was
      chat.working = undefined
      chat.background = undefined
      chat.live = undefined
      delete chat.jobs
      world.emit('chat', key)
      await page.close()
    }
  }, 30_000)
})
