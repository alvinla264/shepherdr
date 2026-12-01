import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Chat, ChatHistoryPage, Message } from '@shared/types.ts'

type Pages = { generation: string; messages: Message[]; before?: string; loaded: boolean }

/** Older pages belong to this open view, not the server's recent-event window or a persisted store. */
export function useHistory(chat: Chat): { chat: Chat; controls: ReactNode } {
  const history = chat.history
  const generation = history?.generation ?? ''
  const [pages, setPages] = useState<Pages>({ generation, messages: [], loaded: false })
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
    setPages({ generation, messages: [], loaded: false })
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
        setPages({ generation, messages: [], loaded: false })
        setStale(generation)
        return
      }
      setPages((old) => {
        // Pages arrive newest-to-oldest. Preserve transcript order even when timestamps are equal or missing.
        const messages = new Map(page.messages.map((m) => [m.id, m]))
        for (const m of old.generation === generation ? old.messages : []) messages.set(m.id, m)
        return { generation, messages: [...messages.values()], before: page.before, loaded: true }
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

  if (!history) return { chat, controls: null }
  // The recent window can expand while a page is in flight. Its authoritative order wins for every overlap.
  const recentIds = new Set(chat.messages.map((m) => m.id))
  const messages = [...(current?.messages ?? []).filter((m) => !recentIds.has(m.id)), ...chat.messages]
  const changed = stale === generation
  return {
    chat: { ...chat, messages: changed ? [] : messages },
    controls: <div ref={head} data-history className="mx-auto flex w-full max-w-read flex-col items-center gap-2 px-5 pt-3 text-[0.8125rem] text-fg2">
      {history.rebuilding || changed ? <p role="status">Rebuilding history… Showing verified messages as they load.</p> : null}
      {history.error || error ? <p role="status">{history.error || error}</p> : null}
      {loading ? <p role="status">Loading older history…</p> : before && !changed ? <button type="button" className="rounded-row px-3 py-2 hover:bg-well" onClick={() => void load()}>Load older history</button> : null}
    </div>,
  }
}
