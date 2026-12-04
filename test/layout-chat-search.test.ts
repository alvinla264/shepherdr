// On-demand search follows the same history paging seam as upward scrolling. CI browser coverage only.
import { describe, expect, test } from 'bun:test'
import type { Message } from '../shared/types.ts'
import { layout } from './layout.ts'

const { browser, world, url } = await layout()

describe.skipIf(!browser)('search beyond a chat startup window', () => {
  for (const cli of ['Pi', 'Claude Code', 'Codex']) test(`${cli}: finds an old word without manually loading pages and reports progress, not a false miss`, async () => {
    const key = 'p:vm-str:~'
    const msg = (id: string, text: string): Message => ({ id, who: 'agent', text })
    world.chats[key].cli = cli
    world.chats[key].messages = [msg('newest', 'The recent reply')]
    world.chats[key].history = { generation: cli, before: 'middle' }
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 } })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const cursors: string[] = []
    await page.route('**/api/chat-history?**', async (route) => {
      const cursor = new URL(route.request().url()).searchParams.get('before')!
      cursors.push(cursor)
      await gate
      const messages = cursor === 'middle' ? [msg('middle', 'No matching word here')] : [msg('oldest', 'The unique telescope constraint')]
      await route.fulfill({ json: { generation: cli, messages, transcript: messages.map((m) => m.id), before: cursor === 'middle' ? 'oldest' : undefined } })
    })
    await page.goto(url())
    await page.locator('[data-msg="newest"]').waitFor({ timeout: 30_000 })
    await page.getByRole('button', { name: /^Menu/ }).click()
    await page.getByRole('menuitem', { name: 'Search in this chat', exact: true }).click()
    await page.getByRole('searchbox', { name: 'Search in this chat' }).fill('telescope')
    await page.getByRole('status').filter({ hasText: 'Searching history…' }).waitFor()
    expect(await page.getByText('No matches', { exact: true }).count()).toBe(0)
    release()
    await page.locator('[role=search] [role=status]').filter({ hasText: '1 of 1' }).waitFor()
    await page.locator('[data-msg="oldest"]').waitFor()
    expect(cursors).toEqual(['middle', 'oldest'])
    await page.getByRole('searchbox', { name: 'Search in this chat' }).fill('nonexistentword')
    await page.getByText('No matches', { exact: true }).waitFor()
    expect(cursors).toEqual(['middle', 'oldest'])
    delete world.chats[key].history
    await page.close()
  }, 30_000)

  test('a failed old-page request says search is incomplete instead of reporting no matches', async () => {
    const key = 'p:vm-str:~'
    world.chats[key].messages = [{ id: 'search-error-new', who: 'agent', text: 'Recent' }]
    world.chats[key].history = { generation: 'search-error', before: 'old' }
    const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } })
    let attempts = 0
    await page.route('**/api/chat-history?**', (route) => { attempts++; return route.fulfill({ status: 503, body: 'Unavailable' }) })
    await page.goto(url())
    await page.locator('[data-msg="search-error-new"]').waitFor({ timeout: 30_000 })
    await page.getByRole('button', { name: /^Menu/ }).click()
    await page.getByRole('menuitem', { name: 'Search in this chat', exact: true }).click()
    await page.getByRole('searchbox', { name: 'Search in this chat' }).fill('old word')
    await page.getByText('Search incomplete', { exact: true }).waitFor()
    expect(await page.getByText('No matches', { exact: true }).count()).toBe(0)
    expect(attempts).toBe(1)
    delete world.chats[key].history
    await page.close()
  })
})
