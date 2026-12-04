import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Chat, ChatHistoryPage, Message } from '@shared/types.ts'

type Pages = { generation: string; messages: Message[]; transcripts: Set<string>; before?: string; loaded: boolean }

/** From the older pages and the recent window, one list in order: a transcript message that both have keeps the
 *  recent copy (it can grow), and a post keeps the page copy (its place among older messages). */
function merge(pages: Pages | undefined, recent: Message[]): Message[] {
  const transcripts = pages?.transcripts ?? new Set<string>()
  const page = pages?.messages ?? []
  const recentIds = new Set(recent.map((m) => m.id))
  const pagePosts = new Set(page.filter((m) => !transcripts.has(m.id)).map((m) => m.id))
  return [...page.filter((m) => !(transcripts.has(m.id) && recentIds.has(m.id))), ...recent.filter((m) => !pagePosts.has(m.id))]
}

/** Older pages belong to this open view, not the server's recent-event window or a persisted store. */
export function useHistory(chat: Chat, searching = false): { chat: Chat; controls: ReactNode; searching: boolean; searchError?: string } {
  const history = chat.history
  const generation = history?.generation ?? ''
  const [pages, setPages] = useState<Pages>({ generation, messages: [], transcripts: new Set(), loaded: false })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [stale, setStale] = useState<string>()
  const head = useRef<HTMLDivElement>(null)
  const active = useRef<AbortController | null>(null)
  const latest = useRef(generation)
  latest.current = generation
  const current = pages.generation === generation ? pages : undefined
  const before = current?.loaded ? current.before : history?.before
  const loadRef = useRef<() => void>(() => {})

  useEffect(() => {
    active.current?.abort()
    active.current = null
    setLoading(false)
    setError('')
    setStale(undefined)
    setPages({ generation, messages: [], transcripts: new Set(), loaded: false })
    return () => { active.current?.abort(); active.current = null }
  }, [chat.key, generation])

  const load = async () => {
    if (!before || active.current || stale === generation) return
    const controller = new AbortController()
    active.current = controller
    setLoading(true)
    setError('')
    try {
      const response = await fetch(`/api/chat-history?${new URLSearchParams({ chat: chat.key, before })}`, { signal: controller.signal })
      if (!response.ok) throw new Error('Could not load older history. Try again.')
      const page: ChatHistoryPage = await response.json()
      if (latest.current !== generation || controller.signal.aborted) return
      if (page.error) throw new Error(page.error)
      if (page.reset || page.generation !== generation) {
        setPages({ generation, messages: [], transcripts: new Set(), loaded: false })
        setStale(generation)
        return
      }
      setPages((old) => {
        // Pages arrive newest-to-oldest. An older page owns the posts in its span; the transcript keeps the recent
        // window's copy when they overlap, so order survives the window growing.
        const prev = old.generation === generation ? old : undefined
        const transcripts = new Set([...(prev?.transcripts ?? []), ...(page.transcript ?? [])])
        const own = new Set(page.messages.map((m) => m.id))
        const posts = new Set(page.messages.filter((m) => !transcripts.has(m.id)).map((m) => m.id))
        const kept = (prev?.messages ?? []).filter((m) => !own.has(m.id) && !posts.has(m.id))
        return { generation, messages: [...page.messages, ...kept], transcripts, before: page.before, loaded: true }
      })
    } catch (e) {
      if (!controller.signal.aborted && latest.current === generation) setError(e instanceof Error ? e.message : 'Could not load older history. Try again.')
    } finally {
      if (active.current === controller) { active.current = null; setLoading(false) }
    }
  }
  loadRef.current = () => { void load() }

  useEffect(() => {
    const el = head.current?.closest('.overflow-y-auto') as HTMLElement | null
    if (!el) return
    let top = el.scrollTop
    const scroll = () => {
      const next = el.scrollTop
      if (next < top && next < 240) loadRef.current()
      top = next
    }
    el.addEventListener('scroll', scroll, { passive: true })
    return () => el.removeEventListener('scroll', scroll)
  }, [chat.key, !!history])

  const changed = stale === generation
  // Search is an explicit request for older history too. Walk the same validated cursors rather than silently
  // reporting "No matches" for a word that lies outside the startup window. Pages remain view-local.
  useEffect(() => {
    if (!searching || !before || loading || error || history?.error || changed) return
    const timer = setTimeout(() => loadRef.current(), 200)
    return () => clearTimeout(timer)
  }, [searching, before, loading, error, history?.error, changed])

  if (!history) return { chat, controls: null, searching: false }
  const messages = merge(current, chat.messages)
  return {
    chat: { ...chat, messages: changed ? [] : messages },
    searching: searching && !!(before || loading || history.rebuilding || changed),
    searchError: history.error || error || undefined,
    controls: <div ref={head} data-history className="mx-auto flex w-full max-w-read flex-col items-center gap-2 px-5 pt-3 text-[0.8125rem] text-fg2">
      {history.rebuilding || changed ? <p role="status">Rebuilding history… Showing verified messages as they load.</p> : null}
      {history.error || error ? <p role="status">{history.error || error}</p> : null}
      {loading ? <p role="status">Loading older history…</p> : before && !changed ? <button type="button" className="rounded-row px-3 py-2 hover:bg-well" onClick={() => void load()}>Load older history</button> : null}
    </div>,
  }
}
