// A file's way into the message box. The moment one is picked, pasted, taken or dropped it gets its own tile, in the
// order it was picked, and uploads on its own to the chat it was picked in: its tile shows the bytes the browser says
// went, Finishing once they are all sent until the server says where it kept the file, and Failed (keeping the same
// file for a Retry) when it doesn't. Nothing here outlives the page: a reload keeps only the ready ones.
import { getState, holdReload, setUI, type Attachment } from '@client/kernel.ts'

/** the file behind each tile that isn't ready yet, so Retry sends that one: never a re-pick */
const picked = new Map<string, File>()
/** each attempt still on its way: taking its tile out cuts the request off, and lets a reload happen again */
const attempts = new Map<string, { xhr: XMLHttpRequest; end: () => void }>()

let seq = 0
const nextId = () => `a${Date.now().toString(36)}-${(++seq).toString(36)}`

/** only this tile, in its own chat, if it is still there: a removed, sent or other chat's tile hears nothing */
function patch(chatKey: string, id: string, f: (a: Attachment) => Attachment) {
  setUI((u) => {
    const list = u.files[chatKey] ?? []
    const at = list.findIndex((a) => a.id === id)
    if (at < 0) return {}
    const next = [...list]
    next[at] = f(list[at])
    if (next[at] === list[at]) return {}
    return { files: { ...u.files, [chatKey]: next } }
  })
}

function markFailed(chatKey: string, id: string, why: string) {
  patch(chatKey, id, (a) => (a.state === 'ready' ? a : { ...a, state: 'failed', sent: 0, error: why }))
}

/** how far along a tile is, in whole percent, or null when there is nothing honest to show: the browser didn't say how
 *  many bytes there are, the file is being finished, or it failed. Bytes that are all sent turn the tile to finishing,
 *  so this never reads 100 */
export function percentOf(a: Attachment) {
  if (a.state !== 'uploading' || a.total <= 0) return null
  return Math.floor((a.sent / a.total) * 100)
}

/** what makes Send wait in this draft: files on their way, being finished, or failed and not taken out */
export function waiting(files: readonly Attachment[]) {
  let uploading = 0
  let finishing = 0
  let failed = 0
  for (const f of files) {
    if (f.state === 'uploading') uploading++
    else if (f.state === 'finishing') finishing++
    else if (f.state === 'failed') failed++
  }
  return { uploading, finishing, failed, any: uploading + finishing + failed > 0 }
}

function answer(text: string) {
  try {
    const v = JSON.parse(text) as unknown
    return v && typeof v === 'object' ? (v as { path?: unknown; error?: unknown }) : null
  } catch {
    return null
  }
}

/** the request, on the route and with the header it always had, with real progress and a way to cut it off */
function start(chatKey: string, att: Attachment) {
  const file = picked.get(att.id)
  if (!file) {
    markFailed(chatKey, att.id, 'The file is gone. Pick it again.')
    return
  }
  const body = new FormData()
  body.append('chat', chatKey)
  body.append('file', file)
  const xhr = new XMLHttpRequest()
  const release = holdReload()
  let over = false
  const end = () => {
    if (over) return
    over = true
    release()
    if (attempts.get(att.id)?.xhr === xhr) attempts.delete(att.id)
  }
  const failed = (why: string) => {
    markFailed(chatKey, att.id, why)
    end()
  }
  attempts.set(att.id, { xhr, end })
  try {
    xhr.open('POST', 'api/upload')
    xhr.setRequestHeader('x-shepherdr', '1')
  } catch {
    failed('The upload could not start')
    return
  }
  xhr.upload.onprogress = (e) => {
    const total = e.lengthComputable && e.total > 0 ? e.total : 0
    patch(chatKey, att.id, (a) => {
      if (a.state !== 'uploading') return a
      // the last byte the browser can count is the transfer done: from here it is the server's answer that makes the
      // file ready, and the tile says Finishing (so it never shows a share it has already reached)
      if (total > 0 && e.loaded >= total) return { ...a, state: 'finishing', sent: total, total }
      // a percentage that hasn't moved is not news: no redraw for every chunk of a big file
      const was = percentOf(a)
      const now = total > 0 ? Math.floor((e.loaded / total) * 100) : null
      if (was === now) return a
      return { ...a, sent: e.loaded, total }
    })
  }
  // every byte is sent: from here it is the server's answer that makes it ready, never the browser's count
  xhr.upload.onload = () => patch(chatKey, att.id, (a) => (a.state === 'uploading' ? { ...a, state: 'finishing' } : a))
  xhr.onload = () => {
    const r = answer(xhr.responseText)
    const path = typeof r?.path === 'string' && r.path.trim() ? r.path : ''
    if (xhr.status >= 200 && xhr.status < 300 && path) {
      patch(chatKey, att.id, (a) => ({ ...a, state: 'ready', path, sent: a.total || file.size, total: a.total || file.size }))
      picked.delete(att.id)
    } else {
      failed(typeof r?.error === 'string' && r.error ? r.error : `The server did not take it (${xhr.status})`)
    }
    end()
  }
  xhr.onerror = () => failed('No answer from the server')
  // taken out (or sent, or its chat gone): the tile is already gone, and nothing comes back for it
  xhr.onabort = () => end()
  try {
    xhr.send(body)
  } catch {
    failed('The upload could not start')
  }
}

/** picked, pasted, taken or dropped files join the box at once, in the order they came, each uploading on its own */
export function attach(chatKey: string, list: File[]) {
  if (!list.length) return
  const added = list.map((f): Attachment => ({ id: nextId(), name: f.name, size: f.size, state: 'uploading', sent: 0, total: 0 }))
  list.forEach((f, i) => picked.set(added[i].id, f))
  setUI((u) => ({ plus: u.plus === chatKey ? null : u.plus, files: { ...u.files, [chatKey]: [...(u.files[chatKey] ?? []), ...added] } }))
  // started once the tiles are in, so even an answer at once finds its own
  for (const a of added) start(chatKey, a)
}

/** the same file again, in the same place in the row: a new pick of it, so nothing of the failed attempt can land on it */
export function retry(chatKey: string, id: string) {
  const file = picked.get(id)
  const was = (getState().ui.files[chatKey] ?? []).find((a) => a.id === id)
  if (!file || was?.state !== 'failed') return
  const fresh: Attachment = { id: nextId(), name: was.name, size: was.size, state: 'uploading', sent: 0, total: 0 }
  picked.delete(id)
  picked.set(fresh.id, file)
  setUI((u) => {
    const list = u.files[chatKey] ?? []
    const at = list.findIndex((a) => a.id === id)
    if (at < 0) return {}
    const next = [...list]
    next[at] = fresh
    return { files: { ...u.files, [chatKey]: next } }
  })
  start(chatKey, fresh)
}

/** taking a tile out cuts its upload off and forgets the file a retry would have sent */
export function remove(chatKey: string, id: string) {
  const on = attempts.get(id)
  attempts.delete(id)
  on?.xhr.abort()
  on?.end()
  picked.delete(id)
  setUI((u) => {
    const list = u.files[chatKey] ?? []
    const next = list.filter((a) => a.id !== id)
    if (next.length === list.length) return {}
    return { files: { ...u.files, [chatKey]: next } }
  })
}
