// Files on their way into the message box: a tile per pick at once, real bytes when the browser counts them, Finishing
// until the server says where it kept the file, failed tiles that retry the same file, and Send waiting meanwhile. The
// uploads are a fake XMLHttpRequest the test drives byte by byte, so every state is reached on purpose (layout.ts).
import { describe, expect, test } from 'bun:test'
import type { Locator, Page } from 'playwright-core'
import { layout } from './layout.ts'

const { browser, url } = await layout()

/** the upload requests the page made, as the test can see them */
type Seen = { method: string; url: string; header?: string; chat?: string; file?: string; size?: number; aborted: boolean }

/** Replace XMLHttpRequest with one the test drives: nothing goes over the network, and every answer, byte count and
 *  abort is called for. `__upload.requests` is what the page sent; the rest is the server and the wire, by hand. */
function fakeUploads() {
  type Req = {
    method: string
    url: string
    headers: Record<string, string>
    body: FormData | null
    aborted: boolean
    status: number
    responseText: string
    upload: { onprogress?: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null; onload?: (() => void) | null }
    onload?: (() => void) | null
    onerror?: (() => void) | null
    onabort?: (() => void) | null
  }
  const requests: Req[] = []
  class Fake {
    method = ''
    url = ''
    headers: Record<string, string> = {}
    body: FormData | null = null
    aborted = false
    status = 0
    responseText = ''
    upload: Req['upload'] = {}
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    onabort: (() => void) | null = null
    open(method: string, url: string) {
      this.method = method
      this.url = url
    }
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value
    }
    send(body: FormData) {
      this.body = body
      requests.push(this as unknown as Req)
    }
    abort() {
      this.aborted = true
      this.onabort?.()
    }
  }
  const at = (i: number) => {
    const r = requests[i]
    if (!r) throw new Error(`no upload ${i}`)
    return r
  }
  const w = window as unknown as { XMLHttpRequest: unknown; __upload: Record<string, unknown> }
  w.XMLHttpRequest = Fake
  w.__upload = {
    requests,
    /** the browser says how many bytes went, of how many there are (null: it can't say) */
    progress(i: number, loaded: number, total: number | null) {
      at(i).upload.onprogress?.({ lengthComputable: total !== null, loaded, total: total ?? 0 })
    },
    /** every byte is sent: the file is the server's now */
    sent(i: number) {
      at(i).upload.onload?.()
    },
    /** the server says where it kept it */
    done(i: number, path: string) {
      const r = at(i)
      r.status = 200
      r.responseText = JSON.stringify({ path })
      r.onload?.()
    },
    /** the server refuses it, saying why */
    refuse(i: number, status: number, why: string) {
      const r = at(i)
      r.status = status
      r.responseText = JSON.stringify({ error: why })
      r.onload?.()
    },
    /** no answer at all */
    lost(i: number) {
      at(i).onerror?.()
    },
  }
}

async function open(page: Page) {
  await page.addInitScript(fakeUploads)
  await page.goto(url())
  await page.getByRole('textbox', { name: /Message/ }).waitFor()
}

/** what the page sent, in order */
const uploads = (page: Page): Promise<Seen[]> =>
  page.evaluate(
    () =>
      (window as unknown as { __upload: { requests: { method: string; url: string; headers: Record<string, string>; body: FormData | null; aborted: boolean }[] } }).__upload.requests.map((r) => ({
        method: r.method,
        url: r.url,
        header: r.headers['x-shepherdr'],
        chat: r.body?.get('chat') as string | undefined,
        file: (r.body?.get('file') as File | undefined)?.name,
        size: (r.body?.get('file') as File | undefined)?.size,
        aborted: r.aborted,
      })),
)

const drive = (page: Page, what: 'progress' | 'sent' | 'done' | 'refuse' | 'lost', i: number, a?: number | string | null, b?: number | string | null) =>
  page.evaluate(
    ([what, i, a, b]) => {
      const u = (window as unknown as { __upload: Record<string, (...args: unknown[]) => void> }).__upload
      if (what === 'progress') u.progress(i, a, b)
      else if (what === 'sent') u.sent(i)
      else if (what === 'done') u.done(i, a)
      else if (what === 'refuse') u.refuse(i, a, b)
      else u.lost(i)
    },
    [what, i, a, b] as const,
  )

/** the row of tiles in the message box */
const rowOf = (page: Page) => page.getByRole('list', { name: 'Attached files' })

/** a file pick through +, as a phone or a desktop does it */
async function pick(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]) {
  await page.getByRole('button', { name: 'Attach files and more' }).click()
  await page.setInputFiles('input[name="file"]', files)
}

const txt = (name: string) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) })
const pdf = (name: string) => ({ name, mimeType: 'application/pdf', buffer: Buffer.from(`%PDF-1.4 ${name}`) })

/** every tile of the row in this state, seen at once */
const untilState = (page: Page, state: string, n = 1) => page.waitForFunction((o) => document.querySelectorAll(o.selector).length >= o.n, { selector: `[data-attachment-state="${state}"]`, n })

const tile = (row: Locator, i: number) => row.getByRole('listitem').nth(i)

const sendWaiting = (page: Page) => page.getByRole('button', { name: 'Send, waiting for attachments', exact: true })
const sendReady = (page: Page) => page.getByRole('button', { name: 'Send', exact: true })

describe.skipIf(!browser)('files on their way into the message box', () => {
  for (const [name, viewport] of [
    ['phone', { width: 390, height: 844 }],
    ['desktop', { width: 1280, height: 800 }],
  ] as const)
    test(`each picked file gets its own tile at once, with its own bytes, Finishing, then ready (${name})`, async () => {
      const page = await browser!.newPage({ viewport, hasTouch: name === 'phone' })
      await open(page)
      const box = page.getByRole('textbox', { name: /Message/ })
      // its own words: the file's two variants share one world, so the phone's message is in this chat when the desktop's
      // test runs, and words both sent would be found twice (a strict-mode violation, not the app drawing two)
      const said = `Look at these ${name} files`
      await box.fill(said)
      await pick(page, [txt('notes.txt'), pdf('plan.pdf'), txt('big.txt')])
      const row = rowOf(page)
      await row.getByRole('listitem').nth(2).waitFor()
      // in the order picked, each on its own, and none of them ready
      expect(await row.getByRole('listitem').evaluateAll((els) => els.map((e) => e.getAttribute('data-attachment-state')))).toEqual(['uploading', 'uploading', 'uploading'])
      expect(await row.getByText('notes.txt').count()).toBe(1)
      expect(await row.getByText('plan.pdf').count()).toBe(1)
      // the route, the header and the chat are the ones the upload always had, one request per file
      const sent = await uploads(page)
      expect(sent).toHaveLength(3)
      expect(sent[0]).toMatchObject({ method: 'POST', url: 'api/upload', header: '1', file: 'notes.txt', chat: await box.getAttribute('data-chat') })
      expect(sent.map((s) => s.file)).toEqual(['notes.txt', 'plan.pdf', 'big.txt'])
      // Send waits, says why, and stays out of reach
      await sendWaiting(page).waitFor()
      expect(await sendWaiting(page).isDisabled()).toBe(true)
      expect(await page.locator('[data-attachment-wait]').textContent()).toContain('Uploading 3 files')
      // the draft can still be typed in while they go
      await box.focus()
      await box.press('End')
      await page.keyboard.type(' now')
      expect(await box.inputValue()).toBe(`${said} now`)
      // the bytes the browser counts, as a percentage that never reaches 100%
      await drive(page, 'progress', 0, 250, 1000)
      await page.waitForFunction(() => document.querySelector('[data-attachment-state="uploading"] [role="progressbar"]')?.getAttribute('aria-valuenow') === '25')
      const bar = tile(row, 0).getByRole('progressbar')
      expect(await bar.getAttribute('aria-valuetext')).toBe('25%')
      expect(await tile(row, 0).getByText('25%', { exact: true }).count()).toBe(1)
      await drive(page, 'progress', 0, 999, 1000)
      await page.waitForFunction(() => document.querySelector('[data-attachment-state="uploading"] [role="progressbar"]')?.getAttribute('aria-valuenow') === '99')
      // a browser that can't count the bytes says so instead of making a number up
      await drive(page, 'progress', 1, 0, null)
      const unknown = tile(row, 1).getByRole('progressbar')
      expect(await unknown.getAttribute('aria-valuenow')).toBeNull()
      expect(await unknown.getAttribute('aria-label')).toBe('Uploading plan.pdf')
      // the last byte sent is the transfer done, and no 100% claims otherwise: Finishing, until the server has said
      // where the file is
      await drive(page, 'progress', 0, 1000, 1000)
      await untilState(page, 'finishing')
      expect(await tile(row, 0).getByRole('progressbar', { name: 'Finishing notes.txt' }).count()).toBe(1)
      expect(await tile(row, 0).getAttribute('data-attachment-state')).toBe('finishing')
      expect(await sendWaiting(page).isDisabled()).toBe(true)
      // the server's answer is what makes it ready: the same tile, its path, no bar
      await drive(page, 'done', 0, '~/inbox/fake-notes.txt')
      await untilState(page, 'ready')
      expect(await tile(row, 0).getAttribute('data-attachment-state')).toBe('ready')
      expect(await tile(row, 0).getByRole('progressbar').count()).toBe(0)
      expect(await tile(row, 0).getByText('TXT file').count()).toBe(1)
      expect(await sendWaiting(page).isDisabled()).toBe(true)
      // the rest, each with its own ending
      for (const i of [1, 2]) {
        await drive(page, 'sent', i)
        await drive(page, 'done', i, `~/inbox/fake-${i}.txt`)
      }
      await page.waitForFunction(() => !document.querySelector('[data-attachment-wait]')?.textContent)
      expect(await sendReady(page).isDisabled()).toBe(false)
      await sendReady(page).click()
      // gone from the box, and in the chat with the words
      await row.waitFor({ state: 'detached' })
      await page.getByText(`${said} now`).waitFor()
      await page.close()
    }, 30_000)

  test('a failed file says why, Retry sends the same file again, and Send waits until it is ready (desktop)', async () => {
    const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } })
    await open(page)
    const box = page.getByRole('textbox', { name: /Message/ })
    await box.fill('With a spec')
    await pick(page, [pdf('spec.pdf')])
    const row = rowOf(page)
    await untilState(page, 'uploading')
    await drive(page, 'refuse', 0, 500, 'No space left')
    await untilState(page, 'failed')
    const failed = tile(row, 0)
    expect(await failed.getByRole('button', { name: 'Retry spec.pdf' }).count()).toBe(1)
    expect(await failed.getByRole('button', { name: 'Remove spec.pdf' }).count()).toBe(1)
    expect(await failed.getByText('Failed').count()).toBe(1)
    expect(await failed.getByText('Retry', { exact: true }).count()).toBe(1)
    expect(await page.locator('[data-attachment-wait]').textContent()).toContain('1 file failed')
    // why, in the tile's own words
    expect(await failed.getByRole('button', { name: 'Retry spec.pdf' }).getAttribute('title')).toContain('No space left')
    expect(await sendWaiting(page).isDisabled()).toBe(true)
    // Enter doesn't send it either, and the words stay
    await box.focus()
    await box.press('Enter')
    expect(await row.getByRole('listitem').count()).toBe(1)
    expect(await box.inputValue()).toBe('With a spec')
    // Retry: the same file, sent again, nothing picked over
    await failed.getByRole('button', { name: 'Retry spec.pdf' }).click()
    await page.waitForFunction(() => (window as unknown as { __upload: { requests: unknown[] } }).__upload.requests.length === 2)
    const sent = await uploads(page)
    expect(sent[1]).toMatchObject({ file: 'spec.pdf', size: sent[0].size, url: 'api/upload', header: '1' })
    // a late answer to the attempt that failed lands nowhere: the retry is its own pick, in the same place
    await drive(page, 'done', 0, '~/inbox/late-spec.pdf')
    expect(await row.getByRole('listitem').count()).toBe(1)
    expect(await failed.getAttribute('data-attachment-state')).toBe('uploading')
    expect(await box.inputValue()).toBe('With a spec')
    await drive(page, 'sent', 1)
    await drive(page, 'done', 1, '~/inbox/fake-spec.pdf')
    await untilState(page, 'ready')
    expect(await sendWaiting(page).count()).toBe(0)
    await sendReady(page).click()
    await page.getByText('With a spec').waitFor()
    await page.close()
  }, 30_000)

  test('a server answer with no path is a failure, never a ready file (desktop)', async () => {
    const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } })
    await open(page)
    const box = page.getByRole('textbox', { name: /Message/ })
    await box.fill('Maybe')
    await pick(page, [pdf('odd.pdf')])
    const row = rowOf(page)
    await untilState(page, 'uploading')
    // 200, but no path to keep it at: nothing to send
    await drive(page, 'done', 0, '   ')
    await untilState(page, 'failed')
    expect(await tile(row, 0).getByRole('button', { name: 'Retry odd.pdf' }).count()).toBe(1)
    expect(await sendWaiting(page).isDisabled()).toBe(true)
    // no answer at all is the same failure, on its own file
    await pick(page, [pdf('odd-2.pdf')])
    await page.waitForFunction(() => (window as unknown as { __upload: { requests: unknown[] } }).__upload.requests.length === 2)
    await drive(page, 'lost', 1)
    await untilState(page, 'failed', 2)
    expect(await page.locator('[data-attachment-wait]').textContent()).toContain('2 files failed')
    await page.close()
  }, 30_000)

  test('a failed file taken out lets the ready ones go without it, keeping the words (phone)', async () => {
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
    await open(page)
    const box = page.getByRole('textbox', { name: /Message/ })
    await box.fill('One of two')
    await pick(page, [txt('good.txt'), txt('bad.txt')])
    const row = rowOf(page)
    await row.getByRole('listitem').nth(1).waitFor()
    await drive(page, 'sent', 0)
    await drive(page, 'done', 0, '~/inbox/fake-good.txt')
    await page.waitForFunction(() => document.querySelectorAll('[data-attachment-state="ready"]').length === 1)
    await drive(page, 'refuse', 1, 413, 'Too big')
    await untilState(page, 'failed')
    // the failed one goes, and with only ready files left Send is back
    await row.getByRole('button', { name: 'Remove bad.txt' }).click()
    await page.waitForFunction(() => document.querySelectorAll('[data-attachment-state="failed"]').length === 0)
    expect(await row.getByRole('listitem').count()).toBe(1)
    expect(await sendWaiting(page).count()).toBe(0)
    expect(await box.inputValue()).toBe('One of two')
    await sendReady(page).click()
    await row.waitFor({ state: 'detached' })
    await page.getByText('One of two').waitFor()
    // only the one that was ready went with it
    await page.getByText('good.txt').waitFor()
    expect(await page.getByText('bad.txt').count()).toBe(0)
    await page.close()
  }, 30_000)

  test('taking an uploading file out cuts it off, and nothing that arrives late brings it back (desktop)', async () => {
    const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } })
    await open(page)
    const box = page.getByRole('textbox', { name: /Message/ })
    await box.fill('Two of them')
    await pick(page, [txt('one.txt'), txt('two.txt')])
    const row = rowOf(page)
    await row.getByRole('listitem').nth(1).waitFor()
    await drive(page, 'progress', 1, 400, 1000)
    await page.waitForFunction(() => document.querySelectorAll('[role="progressbar"][aria-valuenow="40"]').length === 1)
    await row.getByRole('button', { name: 'Remove one.txt' }).click()
    await page.waitForFunction(() => document.querySelectorAll('[data-attachment-state]').length === 1)
    expect(await row.getByRole('listitem').count()).toBe(1)
    expect((await uploads(page))[0].aborted).toBe(true)
    // a late answer, a late byte count: the tile is gone, and stays gone
    await drive(page, 'progress', 0, 800, 1000)
    await drive(page, 'done', 0, '~/inbox/late-one.txt')
    expect(await row.getByRole('listitem').count()).toBe(1)
    expect(await tile(row, 0).getAttribute('data-attachment-state')).toBe('uploading')
    // the row never moved, and the other one kept its own bytes
    expect(await tile(row, 0).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('40')
    expect(await box.inputValue()).toBe('Two of them')
    expect(await sendWaiting(page).isDisabled()).toBe(true)
    await drive(page, 'sent', 1)
    await drive(page, 'done', 1, '~/inbox/fake-two.txt')
    await untilState(page, 'ready')
    await sendReady(page).click()
    await page.getByText('Two of them').waitFor()
    expect(await page.getByText('two.txt').count()).toBe(1)
    expect(await page.getByText('one.txt').count()).toBe(0)
    await page.close()
  }, 30_000)

  test('each chat keeps its own files and their progress while switching (desktop)', async () => {
    const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } })
    await open(page)
    const box = page.getByRole('textbox', { name: /Message/ })
    await box.fill('At home')
    await pick(page, [txt('home-a.txt'), txt('home-b.txt')])
    await rowOf(page).getByRole('listitem').nth(1).waitFor()
    await drive(page, 'progress', 0, 300, 1000)
    await page.waitForFunction(() => document.querySelectorAll('[role="progressbar"][aria-valuenow="30"]').length === 1)
    // another chat in the same page: none of home's files, and its own go on their own
    await page.locator('#places li[data-project="p:vm-str:gtm"]').getByRole('button', { name: /^gtm/ }).click()
    await page.waitForFunction(() => !document.querySelector('[aria-label="Attached files"]'))
    expect(await box.inputValue()).toBe('')
    await box.fill('In gtm')
    await pick(page, [pdf('gtm.pdf')])
    await page.waitForFunction(() => (window as unknown as { __upload: { requests: unknown[] } }).__upload.requests.length === 3)
    await drive(page, 'sent', 2)
    expect(await rowOf(page).getByRole('listitem').count()).toBe(1)
    // back home: both of its files are there, the one on its way still at 30%, the words too
    await page.locator('#places li[data-project="p:vm-str:~"]').getByRole('button', { name: /^home/ }).first().click()
    await rowOf(page).getByRole('listitem').nth(1).waitFor()
    expect(await rowOf(page).getByRole('listitem').count()).toBe(2)
    expect(await box.inputValue()).toBe('At home')
    expect(await tile(rowOf(page), 0).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('30')
    expect(await tile(rowOf(page), 1).getAttribute('data-attachment-state')).toBe('uploading')
    // gtm's answer (it was 'sent') lands there, not here
    await drive(page, 'done', 2, '~/inbox/fake-gtm.pdf')
    await page.waitForTimeout(100)
    expect(await rowOf(page).getByRole('listitem').count()).toBe(2)
    expect(await page.locator('[data-attachment-state="ready"]').count()).toBe(0)
    await page.close()
  }, 30_000)
})
