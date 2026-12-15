// The model beside the message box: what the chat's agent reports running on now, and the one deliberate place to
// change it. A CLI that takes the exact model in place changes it on this session, and the label follows its own report;
// the others ask first for a restart of the same chat, CLI and session. It never shows Settings or a pick it hasn't
// verified, and it stays visible (read only) while its agent is asleep, stopped, busy or done.
import clsx from 'clsx'
import { useEffect, useRef, useState } from 'react'
import type { ChatModelChoice } from '@shared/types.ts'
import { act, chatName, useSnap, useStore } from './kernel.ts'
import { Dialog } from './rowmenu.tsx'
import { CheckIcon, ic, Menu, MenuItem, MenuLabel, ModelIcon, Primary, UpDownIcon } from './ui.tsx'

/** a level as the screen says it: Extra high, Low */
const level = (v: string) => (v === 'xhigh' ? 'Extra high' : v.charAt(0).toUpperCase() + v.slice(1))

type Reply = { ok?: boolean; error?: string; choices?: ChatModelChoice[] }

export function ModelBar({ chatKey }: { chatKey: string }) {
  const model = useStore((s) => s.chats[chatKey]?.model)
  const snap = useSnap()
  const [open, setOpen] = useState(false)
  const [choices, setChoices] = useState<ChatModelChoice[] | null>(null)
  const [reading, setReading] = useState(false)
  /** the model being changed to, by id: the old label stays until it is verified */
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** the pick a restart is needed for, and the run it was drawn on: asked about in a dialog first */
  const [confirm, setConfirm] = useState<{ pick: ChatModelChoice; from?: string; runtime?: string; cli: string; label: string; effort?: string } | null>(null)
  const asked = useRef(0)
  /** which read is current: a chat switched while one was on its way never takes that answer */
  const request = useRef(0)
  useEffect(() => {
    request.current++
    setOpen(false)
    setChoices(null)
    setError(null)
    setConfirm(null)
    setBusy(null)
    setReading(false)
    asked.current = 0
  }, [chatKey])
  if (!model) return null
  const list = choices ?? model.choices ?? []
  const name = snap ? chatName(snap, chatKey) : chatKey
  const showed = `${model.label}${model.lastUsed ? ' · last used' : ''}`
  const why = model.unavailable
  const read = async () => {
    // its CLI may be saying its models now: the catalogue is read again when the list opens, never invented
    const known = (choices ?? model.choices ?? []).length
    if (reading || (known && Date.now() - asked.current < 15_000)) return
    const id = ++request.current
    setReading(true)
    try {
      const r = (await act({ type: 'model-choices', chat: chatKey })) as Reply
      if (id !== request.current) return
      asked.current = Date.now()
      setChoices(Array.isArray(r?.choices) ? r.choices : [])
    } catch {
      if (id === request.current) setChoices([])
    } finally {
      if (id === request.current) setReading(false)
    }
  }
  const toggle = () => {
    if (busy) return
    if (open) {
      setOpen(false)
      return
    }
    setError(null)
    setOpen(true)
    void read()
  }
  const pick = async (c: ChatModelChoice) => {
    setOpen(false)
    if (c.id === model.id) return
    setError(null)
    // a restart is needed: ask before anything is stopped, so Cancel leaves the agent and its label as they were
    if (!c.inPlace) {
      // the run this pick was drawn on, not the one that may be running when Restart is clicked
      setConfirm({ pick: c, cli: model.cli, label: model.label, from: model.id ?? 'unknown', ...(model.runtime ? { runtime: model.runtime } : {}), ...(model.effort ? { effort: model.effort } : {}) })
      return
    }
    setBusy(c.id)
    const r = (await act({ type: 'model-switch', chat: chatKey, model: c.id, from: model.id ?? 'unknown', runtime: model.runtime ?? 'unknown' }).catch((e: Error) => ({ ok: false, error: e.message }))) as Reply
    setBusy(null)
    if (r?.ok === false) setError(r.error ?? 'It could not be changed.')
  }
  const restart = async () => {
    const c = confirm
    if (!c || busy) return
    setBusy(c.pick.id)
    setError(null)
    const r = (await act({ type: 'model-switch', chat: chatKey, model: c.pick.id, restart: true, from: c.from ?? 'unknown', runtime: c.runtime ?? 'unknown' }).catch((e: Error) => ({ ok: false, error: e.message }))) as Reply
    setBusy(null)
    if (r?.ok === false) return setError(r.error ?? 'It could not be restarted.')
    setConfirm(null)
  }
  // the effort a restart keeps, where its new model takes it; never claim a changed one is the original
  const kept = !!(confirm?.effort && confirm.pick.efforts.includes(confirm.effort))
  const effortWords = !confirm
    ? ''
    : !confirm.effort
      ? "Its effort isn't reported: the restart uses the CLI's default."
      : kept
        ? `Effort stays ${level(confirm.effort)}.`
        : `Its new model doesn't take ${level(confirm.effort)}: effort returns to the CLI's default.`
  return (
    <div data-model-row data-chat={chatKey} className="mb-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 px-1">
      <div className="relative min-w-0 max-w-full">
        <button
          type="button"
          data-model-button
          data-chat={chatKey}
          data-model-last-used={model.lastUsed ? '' : undefined}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-busy={busy ? true : undefined}
          data-model-readonly={why ? '' : undefined}
          aria-label={`Model: ${showed}${why ? `. ${why}` : busy ? '. Switching' : '. Change model'}`}
          onClick={toggle}
          className={clsx(
            'inline-flex h-7 max-w-full min-w-0 items-center gap-1 rounded-full bg-bubble px-2.5 text-[0.75rem] text-fg2 transition-colors phone:h-8 phone:text-[0.8125rem]',
            busy ? 'cursor-progress' : 'hover:bg-sel hover:text-fg',
            why && 'text-fg3',
          )}
        >
          <ModelIcon className={clsx(ic, 'shrink-0')} />
          <span data-model-label className="min-w-0 truncate">
            {model.label}
            {model.lastUsed ? <span className="text-fg3"> · last used</span> : null}
          </span>
          {busy ? <span aria-hidden className="live-dot size-1.5 shrink-0 rounded-full bg-[var(--work)]" /> : <UpDownIcon className={clsx(ic, 'shrink-0')} />}
        </button>
        {open ? (
          <Menu label="Models" onClose={() => setOpen(false)} className="absolute bottom-full left-0 z-20 mb-1 w-[min(22rem,calc(100vw-2rem))] origin-bottom-left">
            {why ? <div role="status" className="px-2 py-2 text-[0.75rem] text-fg3 phone:px-3 phone:text-[0.8125rem]">{why}</div> : null}
            {reading ? <MenuLabel>Reading its models…</MenuLabel> : null}
            {!reading && !list.length ? <MenuLabel>{`Its CLI hasn't named its models yet.`}</MenuLabel> : null}
            {list.length ? (
              <div className="max-h-[min(60vh,20rem)] overflow-y-auto overscroll-contain">
                {list.map((c) => (
                  <MenuItem
                    key={c.id}
                    role="menuitemradio"
                    aria-checked={c.id === model.id}
                    aria-label={`${c.label}${c.inPlace ? '' : ' · restart required'}`}
                    disabled={!!why || !!busy}
                    icon={c.id === model.id ? <CheckIcon className={ic} /> : null}
                    onClick={() => void pick(c)}
                  >
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{c.label}</span>
                      {!c.inPlace ? <span className="text-[0.6875rem] text-fg3 phone:text-[0.75rem]">Restart required</span> : null}
                    </span>
                  </MenuItem>
                ))}
              </div>
            ) : null}
          </Menu>
        ) : null}
      </div>
      {error && !confirm ? (
        <span role="alert" className="min-w-0 flex-1 text-pretty text-[0.75rem] text-need-fg phone:text-[0.8125rem]">
          {error}
        </span>
      ) : null}
      {confirm ? (
        <Dialog
          title={`Restart ${name} to change model?`}
          onCancel={() => {
            if (!busy) {
              setConfirm(null)
              setError(null)
            }
          }}
          buttons={
            <Primary disabled={!!busy} onClick={() => void restart()}>
              {busy ? 'Restarting…' : 'Restart'}
            </Primary>
          }
        >
          <p>
            Changing the model in {confirm.cli} needs a restart. It keeps the same chat, its session and its work.
          </p>
          <p className="mt-1.5 text-fg3">{effortWords}</p>
          <p className="mt-1.5 text-fg3">
            {confirm.pick.label}
            {confirm.pick.label === confirm.label ? '' : ` replaces ${confirm.label}`}.
          </p>
          {error ? (
            <p role="alert" className="mt-2 text-need-fg">
              {error}
            </p>
          ) : null}
        </Dialog>
      ) : null}
    </div>
  )
}
