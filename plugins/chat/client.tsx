// Chat: every agent, coordinator or reviewer, gets the same chat. Replies render markdown; question cards answer
// a CLI's own menus; what you send shows at once and goes in at once, even mid-turn; only while the CLI shows a menu
// or is starting does it wait, and the bubble says why.
import clsx from 'clsx'
import { createContext, Fragment, memo, useContext, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type ComponentType, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { act, chatName, definePlugin, getDraft, getState, goChat, has, holdReload, openTask, registry, setDraft, setOutbox, setUI, taskOf, useDraft, useSnap, useSnapIn, useStore, useUI, type Attachment, type UI } from '@client/kernel.ts'
import { keyOf, partsOf, priorOf, reasonOf, SEND_TIMEOUT, type Outgoing } from '@client/outbox.ts'
import { AlertIcon, BackIcon, CameraIcon, ChatIcon, CheckIcon, Count, DeleteIcon, dimmed, Dot, DownIcon, DownloadIcon, Empty, field, FileIcon, ic, IconButton, KeyIcon, LinkButton, LiveWave, MachineIcon, Menu, MenuItem, MenuSeparator, MenuSetting, MicIcon, ModeIcon, MoreIcon, NextIcon, PageIcon, PhotoIcon, PlanIcon, PlusIcon, Primary, QuestionIcon, ReloadIcon, ReplyIcon, RestartIcon, roundBtn, SearchIcon, SecretField, Sent, SmileIcon, Tab, Tabs, TextBox, UpIcon, useElapsed, XIcon } from '@client/ui.tsx'
import { canDictate, dictate, dictSample, type Dictation } from '@client/dictation.ts'
import { extOf, isImage } from '@shared/files.ts'
import { modeName, QUESTION_DISMISSED, type CardAsk, type Chat, type ExchangeNote, type Message, type Place, type Question, type QuestionPart, type ReplyQuote, type SecretAsk, type TaskAgentChoice, type UpdateCard } from '@shared/types.ts'
import { buzz, mine, openBar, openPicker, quick, react } from '@plugins/reactions/client.tsx'
import { EDGE } from '@client/gestures.ts'
import { still } from '@client/motion.ts'
import { draggingFiles, dropped, named, pasted } from './paste.ts'
import { attach, percentOf, remove as removeAttachment, retry as retryUpload, waiting } from './upload.ts'
import { dayLabel } from './days.ts'
import { FindBar, openFind } from './find.tsx'
import { Fold } from './fold.tsx'
import { Window, type RowInfo } from './window.tsx'
import { useHistory } from './history.tsx'
import { Markdown } from './markdown.tsx'
import { answeredBy, cancelReply, canReply, isArtifact, jumpTo, startReply } from './reply.ts'
import { busy, typing, working } from './typing.ts'
import { JobsSheet, JobsTag, LiveLine, TurnLine } from './activity.tsx'
import { AgentControls, PlaceRestartItem, RestartSheet, TaskRestartItem } from '@client/restart.tsx'
import { ModelBar } from '@client/model.tsx'
import { afterEdit, inWords, mentionAt, mentionMatches, mentionParts, placePick, sentWords, tokenOf, type Edit, type Picked } from '@client/mention.ts'

/* ---------- messages ---------- */

/** how a picked task agent shows inline, in the box and in what was sent with it: the accent, with a wash behind it, and
 *  only those: in the message box the words are the same characters drawn over it, so nothing of the caret or the wrap
 *  may move (no padding, no weight). Its corner is the shared inline one, as inline code has */
const mentionInk = 'rounded-inline bg-accent/10 text-accent'

/** Human messages, including full task briefs and generated settings, exactly as written, with the task agent picked in
 *  the message box inline where it sat (a message sent with none reads as the plain words it was) */
function YourText({ text, mention }: { text: string; mention?: Message['mention'] }) {
  if (!mention) return <div className="whitespace-pre-wrap wrap-anywhere">{text}</div>
  const parts = mentionParts(text, mention)
  return (
    <div className="whitespace-pre-wrap wrap-anywhere">
      {parts.before}
      <span data-mention-inline className={mentionInk}>
        {parts.label}
      </span>
      {parts.after}
    </div>
  )
}

export { Markdown }

/** the reaction bar is open on this message (one bubble redraws when it opens, not every one) */
const usePicked = (id: string, chat: string) => useUI((u) => u.pick === id && (u.pickChat ?? chat) === chat)

export function From({ children }: { children: ReactNode }) {
  return <div className="mb-0.5 text-[0.75rem] text-fg3 phone:text-[0.8125rem]">{children}</div>
}

/** out: what you just sent, not back from the agent's log yet (last: its last bubble, which says when it failed) */
function Bubble({ msg, chat, from, out, last }: { msg: Message; chat: Chat; from: string; out?: Outgoing; last?: boolean }) {
  const you = msg.who === 'you'
  // an artifact's card on its own is held, reacted to and replied to as a whole, like a bubble
  const art = isArtifact(msg)
  const canReact = has('reactions') && !msg.waiting && !out && !!(msg.text || msg.file || art)
  const replies = canReply(msg, out)
  const picked = usePicked(msg.id, chat.key)
  const selecting = useUI((u) => u.selecting === msg.id)
  const text = useRef<HTMLDivElement>(null)
  // one on its way isn't a message yet: a hold (or ⋯ with a mouse) offers only to take it out
  const [menu, setMenu] = useState(false)
  const pending = out && out.state !== 'failed' ? out : undefined
  // a finger holds a message to react (like iMessage) and slides it right to reply; Select text in the bar lets it
  // select instead, until a tap elsewhere
  const hold = useHold(canReact && !selecting ? (at) => openBar(chat.key, msg.id, at) : pending ? () => setMenu(true) : null, replies && !selecting ? () => startReply(chat.key, msg) : null)
  useEffect(() => {
    if (!selecting) return
    if (text.current) getSelection()?.selectAllChildren(text.current)
    const off = (e: globalThis.PointerEvent) => !text.current?.contains(e.target as Node) && setUI({ selecting: null })
    addEventListener('pointerdown', off)
    return () => removeEventListener('pointerdown', off)
  }, [selecting])
  const keys = canReact
    ? {
        onKeyDown: (e: KeyboardEvent) => e.key === 'Enter' && e.target === e.currentTarget && openBar(chat.key, msg.id),
        tabIndex: 0,
        'aria-label': 'Message: press Enter to react',
      }
    : {}
  // a file waiting to go in shows faded, without a line saying so
  const body = !!(msg.text || msg.answered || msg.waiting)
  const reacted = !!msg.reactions?.length
  const edge = registry.messageEdge.map(({ View }, i) => <View key={i} msg={msg} chat={chat} />)
  // reactions sit on the bubble's bottom right corner, yours and the agent's alike (like iMessage and WhatsApp); a row
  // wider than a short bubble grows toward the middle of the screen, never off it
  const pills = reacted ? <div className="relative -mt-2 flex max-w-full flex-wrap justify-end gap-1 self-end pr-2.5 pl-1 phone:-mt-2.5">{edge}</div> : null
  // a reply's quote rides on its first part: the words, or the file when there are none
  const quote = msg.reply ? <Quote q={msg.reply} chat={chat.key} from={from} you={you} /> : null
  const wide = !!msg.artifact
  const parts = registry.messageParts.map(({ View }, i) => <View key={i} msg={msg} chat={chat} from={from} />)
  const unit = (anchor: ReactNode, quoted?: boolean) => (
    <div
      data-msg={msg.id}
      data-chat={chat.key}
      data-exchange={msg.exchange?.thread}
      data-you={you ? '' : undefined}
      className={clsx(
        'group/msg relative flex flex-col',
        you ? 'self-end' : 'self-start',
        // an artifact's card keeps the chat's width, less the room for the smiley and reply arrow beside it (a folded
        // one is as wide as its line)
        art ? 'max-w-full has-[[data-card]]:w-full pointer-fine:has-[[data-card]]:w-[calc(100%-4rem)]' : !wide ? 'max-w-full' : you ? 'max-w-[88%]' : 'max-w-[92%] phone:max-w-[96%]',
      )}
    >
      {replies ? <SwipeHint /> : null}
      {quoted ? quote : null}
      {anchor}
      {pills}
      <Beside msg={msg} chat={chat.key} you={you} picked={picked || menu} react={canReact} reply={replies} more={pending && (() => setMenu(true))} />
      {pending && menu ? <PendingMenu out={pending} onClose={() => setMenu(false)} /> : null}
    </div>
  )
  return (
    <>
      {msg.newSession ? <SessionLine /> : null}
      {/* yours on the right, the agent's on the left and a little wider: long replies keep a readable line on a phone */}
      {/* on its way it shows faded, like one waiting, and settles once it is in */}
      {/* data-whole: the message with its parts (a question's card), which an alert's link brings into view */}
      <div
        data-whole={msg.id}
        data-chat={chat.key}
        className={clsx(
          'flex flex-col transition-opacity duration-200',
          you ? 'items-end self-end' : 'items-start self-start',
          // something big (an artifact) takes the chat's whole width; the words above it keep a bubble's
          wide ? 'w-full' : you ? 'max-w-[88%]' : 'max-w-[92%] phone:max-w-[96%]',
          (msg.waiting || out?.state === 'sending') && 'opacity-60',
        )}
      >
        {/* the chat is with one agent, so its name shows only when someone else asks (the CLI's own question) */}
        {!you && msg.question?.asks ? <From>{`${from} · ${msg.question.asks}`}</From> : null}
        {msg.card ? (
          unit(
            <Card
              card={msg.card}
              chat={chat.key}
              at={msg.at}
              press={hold}
              keys={msg.card.task ? undefined : keys}
              className={clsx(canReact && !selecting && clsx(pressable, 'pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]'), touchFor(replies && !selecting), picked && 'shadow-[inset_0_0_0_1.5px_var(--line2),0_0_0_2px_var(--bg)]')}
            />,
          )
        ) : body
          ? unit(
              <div
                data-anchor
                {...keys}
                {...hold}
                className={clsx(
                  // mirrored round corners: the small one points at whoever wrote it. Slack's 15/22 message text
                  'relative max-w-full min-w-0 text-[0.9375rem]/[1.375rem] text-pretty px-3.5 py-2 phone:px-4 phone:py-2.5 phone:text-base/6',
                  you ? 'rounded-bubble rounded-br-[6px] bg-reply' : 'rounded-bubble rounded-bl-[6px] bg-bubble',
                  you ? 'self-end' : 'self-start',
                  // on a touch screen a hold reacts (or offers Remove), so it doesn't start selecting text or a link's preview
                  ((canReact && !selecting) || pending) && clsx(pressable, 'pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]'),
                  // after Select text it selects, though the app's chrome around it doesn't
                  selecting && 'select-text',
                  touchFor(replies && !selecting),
                  picked ? 'shadow-[inset_0_0_0_1.5px_var(--line2),0_0_0_2px_var(--bg)]' : quote && tucks,
                )}
              >
                {msg.answered ? (
                  <div className="text-[0.75rem] text-fg2 phone:text-[0.8125rem]">
                    <CheckIcon className="inline size-3.5 align-[-2px]" /> {msg.answered}
                    {/* answered on its copy in the space's chat: a link there */}
                    {msg.elsewhere ? (
                      <>
                        {' in '}
                        <LinkButton onClick={() => goChat(msg.elsewhere!.chat)}>{msg.elsewhere.name}</LinkButton>
                      </>
                    ) : null}
                  </div>
                ) : null}
                {msg.exchange ? <ExchangeHead note={msg.exchange} /> : null}
                {msg.waiting ? <div className="text-[0.75rem] text-fg2 phone:text-[0.8125rem]">{msg.waitsFor === 'menu' ? <>
                  Waiting for your answer above.{' '}
                  {(() => {
                    const blocker = chat.messages.findLast((m) => m.question?.sent === undefined && !!m.question && !m.waiting)
                    return blocker ? <LinkButton onClick={() => jumpTo(chat.key, blocker.id, { card: true })}>Go to question</LinkButton> : null
                  })()}
                </> : waitLine(msg.waitsFor)}</div> : null}
                {msg.text ? (
                  <div ref={text} data-text>
                    {you ? (
                      <YourText text={msg.text} mention={msg.mention} />
                    ) : msg.exchange ? (
                      // another coordinator's words: shown as the plain text they are, never as this chat's own formatting
                      <div className="wrap-anywhere whitespace-pre-wrap">{msg.text}</div>
                    ) : (
                      <Fold id={msg.id}>
                        <Markdown text={msg.text} />
                      </Fold>
                    )}
                  </div>
                ) : null}
                {msg.exchange ? <ExchangeFoot note={msg.exchange} /> : null}
              </div>,
              true,
            )
          : null}
        {msg.file
          ? unit(
              <div data-anchor {...hold} className={clsx('relative max-w-full select-none [-webkit-touch-callout:none]', (canReact || pending) && pressable, touchFor(replies), you ? 'self-end' : 'self-start')}>
                <FileTile name={msg.file.name} chat={chat.key} path={msg.file.path} tucked={!body && !!quote} />
              </div>,
              !body,
            )
          : null}
        {art
          ? unit(
              <div
                data-anchor
                {...keys}
                {...hold}
                className={clsx('relative flex w-full flex-col items-start', canReact && clsx(pressable, 'pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]'), touchFor(replies))}
              >
                {parts}
              </div>,
            )
          : null}
        {!body && !msg.file && !art && reacted ? <div className="mt-1.5 flex gap-1">{edge}</div> : null}
        {art ? null : parts}
        {out?.state === 'failed' && last ? <NotSent out={out} /> : null}
      </div>
    </>
  )
}

/** why one you sent waits: a busy agent takes it at once, so only a menu (typing could pick an option), an agent still
 *  starting, a CLI command mid-turn or a machine out of reach hold it */
function waitLine(why: Message['waitsFor']) {
  if (why === 'menu') return 'Waiting for your answer above.'
  if (why === 'start') return 'Goes in once the agent has started'
  if (why === 'turn') return 'Goes in once the agent finishes this step'
  if (why === 'route') return 'Goes in once the agent can reach Shepherdr again'
  return 'Goes in once it can be reached'
}

/** under what didn't go through: why, and Retry or Remove; the words stay in the bubble. One that went in but never came
 *  back from the agent's log says so calmly: it may well have reached the agent */
function NotSent({ out, className }: { out: Outgoing; className?: string }) {
  const btn = 'relative font-medium text-fg after:absolute after:-inset-x-1.5 after:-inset-y-2.5 hover:underline'
  return (
    <div role="alert" className={clsx('mt-1 flex flex-wrap items-center justify-end gap-x-3 gap-y-0.5 text-[0.75rem] phone:text-[0.8125rem]', out.lost ? 'text-fg2' : 'text-need', className)}>
      {out.lost ? (
        <span>Not delivered</span>
      ) : (
        <span className="flex items-center gap-1.5">
          <AlertIcon className="size-3.5 shrink-0" />
          Not sent. {out.error}
        </span>
      )}
      <span className="flex items-center gap-1.5 whitespace-nowrap">
        <button type="button" className={btn} onClick={() => retry(out.cid)}>
          Retry
        </button>
        <span aria-hidden="true" className="text-fg3">·</span>
        <button type="button" className={btn} onClick={() => removeOut(out.cid)}>
          Remove
        </button>
      </span>
    </div>
  )
}

/** take one you sent out of the chat, its words and files with it */
const removeOut = (cid: string) => setOutbox((all) => all.filter((o) => o.cid !== cid))

/** a hold on one still on its way (or ⋯ beside it, with a mouse): Remove takes it out, should it never come back. It
 *  opens above it: what is on its way is always at the end of the chat, over the box */
function PendingMenu({ out, onClose }: { out: Outgoing; onClose: () => void }) {
  return (
    <Menu label="Message" onClose={onClose} className="absolute right-0 bottom-full z-21 mb-1.5 w-max min-w-0! origin-bottom-right">
      <MenuItem
        icon={<DeleteIcon className={ic} />}
        onClick={() => {
          onClose()
          removeOut(out.cid)
        }}
      >
        Remove
      </MenuItem>
    </Menu>
  )
}

type At = { x: number; y: number; touch: boolean }

/** Telegram's timing: nothing for the first 120 ms (a tap, or a scroll starting), then the bubble eases down over the
    rest of the hold and it opens; slower than a tap, quicker than Safari's own long press */
const HOLD = 380
/** when a finger last scrolled the chat, its fling included: a finger that lands on a moving chat stops it, it doesn't
    hold a message. The chat following a reply as it comes in doesn't count. */
let scrolled = 0
let touched = 0
if (typeof addEventListener === 'function') {
  const touch = () => (touched = Date.now())
  addEventListener('touchmove', touch, { capture: true, passive: true })
  addEventListener('touchend', touch, { capture: true, passive: true })
  addEventListener('scroll', () => Math.min(Date.now() - touched, Date.now() - scrolled) < 120 && (scrolled = Date.now()), { capture: true, passive: true })
}

/** how far a message slides right before letting go replies to it (like WhatsApp and Telegram) */
const SWIPE = 64
/** how far the chat slides left to show every message's time (like iMessage) */
const PEEK = 80

/** on a touch screen, holding a message (or tapping it twice) does fn, with a light tap from the phone; sliding it
    right replies (swipe), sliding it left shows every message's time while the finger stays; scrolling, a tap on a link or a picture, a swipe from the screen's edge and a mouse are left
    alone */
function useHold(fn: ((at: At) => void) | null, swipe: (() => void) | null = null) {
  const r = useRef<{ x: number; y: number; touch: boolean; fired: boolean; last: number; el?: HTMLElement; timer?: ReturnType<typeof setTimeout>; slide?: 'on' | 'peek' | 'off'; dx: number; armed?: boolean }>({
    x: 0,
    y: 0,
    touch: false,
    fired: false,
    last: 0,
    dx: 0,
  })
  const cancel = () => {
    clearTimeout(r.current.timer)
    r.current.el?.removeAttribute('data-pressing')
  }
  /** the message the finger slides: its bubble with what hangs off it, or the album a picture is in, and the reply
      arrow beside it */
  const row = () =>
    (r.current.slide === 'peek' ? r.current.el?.closest<HTMLElement>('[data-messages]') : (r.current.el?.closest<HTMLElement>('[data-slide]') ?? r.current.el?.closest<HTMLElement>('[data-msg]'))) ?? null
  const slideBack = () => {
    const el = row()
    const dx = r.current.dx
    r.current.slide = undefined
    r.current.dx = 0
    if (!el || !dx) return
    el.style.removeProperty('translate')
    el.style.removeProperty('--swipe')
    el.style.removeProperty('--peek')
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) el.animate([{ translate: `${dx}px 0` }, { translate: '0 0' }], { duration: 220, easing: 'cubic-bezier(.25, 1.12, .4, 1)' })
  }
  useEffect(() => cancel, [])
  if (!fn && !swipe) return {}
  const fire = () => {
    cancel()
    r.current.fired = true
    buzz()
    fn?.({ x: r.current.x, y: r.current.y, touch: true })
  }
  return {
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      cancel()
      const touch = e.pointerType !== 'mouse'
      const again = touch && Date.now() - r.current.last < 300 && Math.hypot(e.clientX - r.current.x, e.clientY - r.current.y) < 24
      r.current = { ...r.current, x: e.clientX, y: e.clientY, touch, fired: false, el: e.currentTarget, slide: undefined, dx: 0, armed: false }
      // a swipe from the screen's edge is the screen's (it goes back, or opens the places)
      if (!touch || Date.now() - scrolled < 250 || e.clientX < EDGE) return
      r.current.armed = true
      if (!fn) return
      if (again) {
        r.current.last = 0
        return fire()
      }
      // pressed in by about 15px across, like Telegram: the same feel on a short bubble and a wide one
      const el = e.currentTarget
      el.style.setProperty('--press', String(Math.max(0.9, (el.offsetWidth - 15) / el.offsetWidth)))
      el.setAttribute('data-pressing', '')
      r.current.timer = setTimeout(fire, HOLD)
    },
    onPointerMove: (e: PointerEvent<HTMLElement>) => {
      const dx = e.clientX - r.current.x
      const dy = e.clientY - r.current.y
      if (Math.hypot(dx, dy) > 10) cancel()
      if (!r.current.armed || r.current.fired || r.current.slide === 'off') return
      if (!r.current.slide) {
        if (Math.hypot(dx, dy) < 10) return
        // mostly rightwards: a reply; leftwards: every message's time; up or down is a scroll, and the browser has it
        if (Math.abs(dx) < Math.abs(dy) * 1.5 || (dx > 0 && !swipe)) return void (r.current.slide = 'off')
        r.current.slide = dx > 0 ? 'on' : 'peek'
        e.currentTarget.setPointerCapture?.(e.pointerId)
      }
      const el = row()
      if (!el) return
      if (r.current.slide === 'peek') {
        // the chat follows the finger left as far as the times need, then holds back
        const x = Math.min(0, dx >= -PEEK ? dx : -PEEK + (dx + PEEK) * 0.25)
        r.current.dx = x
        el.style.translate = `${x}px 0`
        el.style.setProperty('--peek', String(Math.min(1, -x / PEEK)))
        return
      }
      // it follows the finger to the mark, then holds back
      const x = Math.max(0, dx <= SWIPE ? dx : SWIPE + (dx - SWIPE) * 0.25)
      if (x >= SWIPE && r.current.dx < SWIPE) buzz()
      r.current.dx = x
      el.style.translate = `${x}px 0`
      el.style.setProperty('--swipe', String(Math.min(1, x / SWIPE)))
    },
    onPointerUp: () => {
      cancel()
      if (r.current.slide === 'peek') {
        r.current.fired = true
        r.current.last = 0
        slideBack()
        return
      }
      if (r.current.slide === 'on') {
        const go = r.current.dx >= SWIPE
        // the tap that ends a slide opens nothing
        r.current.fired = true
        r.current.last = 0
        slideBack()
        if (go) swipe?.()
        return
      }
      r.current.last = r.current.touch && !r.current.fired ? Date.now() : 0
    },
    onPointerCancel: () => {
      cancel()
      slideBack()
      r.current.last = 0
    },
    // the tap that ends a hold opens nothing
    onClickCapture: (e: MouseEvent) => {
      if (!r.current.fired) return
      e.preventDefault()
      e.stopPropagation()
      r.current.fired = false
    },
    // a long press on Android also asks for the browser's own menu
    onContextMenu: (e: MouseEvent) => r.current.touch && e.preventDefault(),
    // sideways swipes on it are its own, not the screen's (gestures.ts)
    'data-hold': '',
  }
}

/** a bubble held down eases in, and springs back if let go early; with reduced motion it stays still */
const pressable =
  'motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out motion-safe:data-pressing:scale-(--press) motion-safe:data-pressing:delay-120 motion-safe:data-pressing:duration-260'

/** a message that slides right to reply leaves sideways moves to the page; others let the browser have them (and
    skip its wait for a second tap) */
const touchFor = (slides: boolean) => (slides ? 'touch-pan-y touch-pinch-zoom' : 'touch-manipulation')

/** the reply arrow that comes in beside a message as a finger slides it right */
function SwipeHint() {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute top-1/2 right-full mr-2 grid size-8 -translate-y-1/2 scale-[calc(0.5+0.5*var(--swipe,0))] place-items-center rounded-full bg-bubble text-fg2 opacity-[var(--swipe,0)] pointer-fine:hidden"
    >
      <ReplyIcon className={ic} />
    </span>
  )
}

/** with a mouse, a smiley and a reply arrow beside the message (like Slack and WhatsApp on the web) */
function Beside({ msg, chat, you, picked, react, reply, more, name, over }: { msg: Message; chat: string; you: boolean; picked: boolean; react: boolean; reply: boolean; more?: () => void; name?: string; over?: boolean }) {
  if (!react && !reply && !more) return null
  const btn = over
    ? 'grid size-7 place-items-center rounded-full bg-black/55 text-white backdrop-blur-sm hover:bg-black/70'
    : 'grid size-7 place-items-center rounded-full text-fg3 hover:bg-hover hover:text-fg2'
  return (
    <div
      className={clsx(
        'absolute hidden items-center gap-0.5 transition-opacity focus-within:opacity-100 pointer-fine:flex',
        over ? 'top-1 right-1 gap-1' : clsx('top-1.5', you ? 'right-full mr-1 flex-row-reverse' : 'left-full ml-1'),
        picked ? 'opacity-100' : 'opacity-0 group-hover/msg:opacity-100',
      )}
    >
      {react ? (
        <button
          type="button"
          aria-label={name ? `React to ${name}` : 'React'}
          onClick={(e) => openBar(chat, msg.id, e.detail ? { x: e.clientX, y: e.clientY, touch: false } : undefined)}
          className={clsx(btn, picked && !over && 'bg-hover text-fg2')}
        >
          <SmileIcon className={ic} />
        </button>
      ) : null}
      {reply ? (
        <button type="button" aria-label={name ? `Reply to ${name}` : 'Reply'} onClick={() => startReply(chat, msg)} className={btn}>
          <ReplyIcon className={ic} />
        </button>
      ) : null}
      {more ? (
        <button type="button" aria-label={name ? `More for ${name}` : 'More'} aria-haspopup="menu" onClick={more} className={clsx(btn, picked && !over && 'bg-hover text-fg2')}>
          <MoreIcon className={ic} />
        </button>
      ) : null}
    </div>
  )
}

/** a tap on a quote (or the box's reply line) jumps to the message it answers and lights it up; a div with the
    button role, not a button: a button leaves its width out of its parent's */
function jumps(chat: string, q: ReplyQuote, label: string) {
  if (!q.id) return {}
  const jump = (e: { stopPropagation(): void }) => {
    e.stopPropagation()
    jumpTo(chat, q.id!)
  }
  return {
    role: 'button',
    tabIndex: 0,
    'aria-label': `${label}: ${q.text}. Show it`,
    onClick: jump,
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return
      e.preventDefault()
      jump(e)
    },
  }
}

/** the quote on a reply: one line of the message it answers, in that message's own shade, tucked under the top of the
    reply (like Messenger and iMessage). It takes no width of its own: the message stays as wide as its bubble (so
    reactions and the buttons beside it stay by it) and a long quote reaches past a short reply toward the middle.
    loose: on its own, not tucked (a card answered in the chat quotes the message that answered it) */
export function Quote({ q, chat, from, you, loose, label = 'Replying to' }: { q: ReplyQuote; chat: string; from: string; you: boolean; loose?: boolean; label?: string }) {
  const name = q.who === 'you' ? 'You' : q.who === 'agent' ? from : null
  return (
    <div className={clsx('relative flex', loose ? 'min-w-0' : '-mb-2 w-0 min-w-full', you ? 'justify-end' : 'justify-start')}>
      <div
        {...jumps(chat, q, `${label} ${name ?? 'a message'}`)}
        data-quote
        className={clsx(
          'truncate rounded-bubble px-3 text-[0.8125rem] text-fg2 phone:text-[0.875rem]',
          // the reply covers its bottom 8px: the words sit in the part that shows
          loose ? 'min-w-0 py-1 phone:py-1.5' : 'max-w-[min(18rem,calc(100vw-5rem))] shrink-0 pt-1 pb-3 phone:pt-1.5 phone:pb-3.5',
          q.who === 'you' ? 'bg-reply' : 'bg-bubble',
          loose ? null : you ? 'mr-2' : 'ml-2',
          q.id && 'cursor-pointer hover:text-fg',
        )}
      >
        {name ? <span className="mr-0.5 font-medium">{name} </span> : null}
        {q.file ? <FileIcon className="mr-1 inline size-3.5 align-[-2px]" /> : null}
        {q.artifact ? <PageIcon className="mr-1 inline size-3.5 align-[-2px]" /> : null}
        {q.text}
      </div>
    </div>
  )
}

/** what sits on a quote's bottom edge: a ring in the page colour, so a reply in the same shade still shows its edge */
const tucks = 'shadow-[0_0_0_2px_var(--bg)]'

/* ---------- attachments: each one a message of its own; pictures as small tiles side by side, anything else as a file tile ---------- */

export const fileUrl = (chat: string, path: string, download = false) =>
  `api/file?chat=${encodeURIComponent(chat)}&path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`

/** a picture on its own, with no words: it shows as a tile, and the viewer pages through every one in the chat */
export const isPicture = (m: Message) => !!m.file && !m.text && !m.answered && isImage(m.file.name)

function FileTile({ name, chat, path, tucked }: { name: string; chat: string; path: string; tucked?: boolean }) {
  const ext = extOf(name)
  return (
    <div className={clsx('flex w-[280px] max-w-full items-center gap-1 rounded-box bg-bubble p-1.5', tucked && tucks)}>
      <a href={fileUrl(chat, path)} target="_blank" rel="noopener" className="flex min-w-0 flex-1 items-center gap-2.5 rounded-row p-1 hover:bg-hover">
        <span className="grid size-10 shrink-0 place-items-center rounded-[calc(var(--row-radius)-var(--spacing))] bg-bg text-fg2">
          <FileIcon className={ic} />
        </span>
        <span className="min-w-0">
          <span className="block truncate">{name}</span>
          <span className="block text-[0.75rem] text-fg2 phone:text-[0.8125rem]">{ext ? `${ext.toUpperCase()} file` : 'File'}</span>
        </span>
      </a>
      <a href={fileUrl(chat, path, true)} download={name} aria-label={`Download ${name}`} className="hit grid size-9 shrink-0 place-items-center rounded-full text-fg2 hover:bg-hover phone:size-11">
        <DownloadIcon className={ic} />
      </a>
    </div>
  )
}

/** how pictures sent together lie: one keeps its shape; two or three sit in a row, four in a square, five or six in
 *  two rows of three, and past six the sixth says +N (like WhatsApp and Telegram) */
export function albumRows(n: number) {
  return n <= 3 ? [n] : n === 4 ? [2, 2] : n === 5 ? [3, 2] : [3, 3]
}

/** pictures sent together: small tiles about the size of the ones in the message box, side by side, the album's outer
 *  corners rounded like a bubble's (the small one points at whoever sent them) */
function Album({ msgs, chat, from, out, last: lastPart }: { msgs: Message[]; chat: Chat; from: string; out?: Outgoing; last?: boolean }) {
  const you = msgs[0].who === 'you'
  const rows = albumRows(msgs.length)
  const cols = Math.max(...rows)
  // the sixth tile is covered too: +N counts every picture not seen
  const more = msgs.length > 6 ? msgs.length - 5 : 0
  const big = 'var(--bubble-radius)'
  const small = '4px'
  let i = 0
  return (
    <>
      {msgs[0].newSession ? <SessionLine /> : null}
      <div
        role="group"
        data-slide
        aria-label={msgs.length > 1 ? `${msgs.length} pictures` : undefined}
        style={msgs.length > 1 ? ({ '--cols': cols } as CSSProperties) : undefined}
        className={clsx(
          'relative flex max-w-full flex-col gap-[3px] [--tile:--spacing(21)] phone:[--tile:--spacing(22)]',
          msgs.length > 1 && 'w-[calc(var(--tile)*var(--cols)+3px*(var(--cols)-1))]',
          you ? 'self-end' : 'self-start',
          'transition-opacity duration-200',
          (msgs[0].waiting || out?.state === 'sending') && 'opacity-60',
        )}
      >
        {canReply(msgs[0], out) ? <SwipeHint /> : null}
        {msgs[0].reply ? <Quote q={msgs[0].reply} chat={chat.key} from={from} you={you} /> : null}
        {rows.map((len, r) => (
          <div key={r} className={clsx('flex gap-[3px]', you && 'justify-end')}>
            {Array.from({ length: len }, (_, c) => {
              const m = msgs[i++]
              const last = r === rows.length - 1
              // the album's outer corners are a bubble's; the ones between tiles are small
              const radius = [
                !r && !c ? big : small,
                !r && c === len - 1 ? big : small,
                last && c === len - 1 ? (you ? '6px' : big) : small,
                last && !c ? (you ? big : '6px') : small,
              ].join(' ')
              return <Tile key={keyOf(m)} msg={m} chat={chat} you={you} radius={radius} single={msgs.length === 1} more={i === 6 ? more : 0} out={out} />
            })}
          </div>
        ))}
      </div>
      {out?.state === 'failed' && lastPart ? <NotSent out={out} className="-mt-2.5 self-end" /> : null}
    </>
  )
}

/** one picture in an album, a message of its own: a tap opens it full screen; a hold (or the smiley on it, with a
 *  mouse) reacts, and its reactions sit in its bottom right corner */
function Tile({ msg, chat, you, radius, single, more, out }: { msg: Message; chat: Chat; you: boolean; radius: string; single: boolean; more: number; out?: Outgoing }) {
  const f = msg.file!
  // a picture this browser can't show (HEIC on most desktops) is a file tile, or a small one in an album
  const [broken, setBroken] = useState(false)
  // one on its way isn't a message yet: nothing to react to
  const canReact = has('reactions') && !msg.waiting && !out
  const replies = canReply(msg, out)
  const picked = usePicked(msg.id, chat.key)
  // one on its way offers only Remove, as a bubble does
  const [menu, setMenu] = useState(false)
  const pending = out && out.state !== 'failed' ? out : undefined
  const hold = useHold(canReact ? (at) => openBar(chat.key, msg.id, at) : pending ? () => setMenu(true) : null, replies ? () => startReply(chat.key, msg) : null)
  const edge = msg.reactions?.length ? registry.messageEdge.map(({ View }, i) => <View key={i} msg={msg} chat={chat} />) : null
  const smiley = (beside: boolean) => (
    <>
      <Beside msg={msg} chat={chat.key} you={you} picked={picked || menu} react={canReact} reply={replies} more={pending && (() => setMenu(true))} name={f.name} over={!beside} />
      {pending && menu ? <PendingMenu out={pending} onClose={() => setMenu(false)} /> : null}
    </>
  )
  // on its own it is a file tile like any other file, its reactions on its bottom right corner as on a bubble
  if (broken && single)
    return (
      <div data-msg={msg.id} data-chat={chat.key} data-you={you ? '' : undefined} className="group/msg relative flex max-w-full flex-col">
        <div data-anchor {...hold} className={clsx('relative max-w-full select-none [-webkit-touch-callout:none]', (canReact || pending) && pressable, touchFor(replies))}>
          <FileTile name={f.name} chat={chat.key} path={f.path} />
        </div>
        {edge ? <div className="relative -mt-2 flex max-w-full flex-wrap justify-end gap-1 self-end pr-2.5 pl-1 phone:-mt-2.5">{edge}</div> : null}
        {smiley(true)}
      </div>
    )
  const frame = 'relative block overflow-hidden bg-bubble after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:shadow-[inset_0_0_0_1px_var(--line)]'
  return (
    <div data-msg={msg.id} data-chat={chat.key} data-you={you ? '' : undefined} className={clsx('group/msg relative min-w-0', !single && 'h-(--tile) flex-1')}>
      {broken ? (
        <a
          data-anchor
          href={fileUrl(chat.key, f.path, true)}
          download={f.name}
          aria-label={`Download ${f.name}`}
          {...hold}
          style={{ borderRadius: radius }}
          className={clsx(frame, 'grid size-full place-items-center text-fg2 select-none [-webkit-touch-callout:none] hover:text-fg', (canReact || pending) && pressable, touchFor(replies))}
        >
          <span className="grid justify-items-center gap-0.5 text-[0.6875rem] phone:text-[0.75rem]">
            <FileIcon className={ic} />
            {extOf(f.name).toUpperCase()}
          </span>
        </a>
      ) : (
        <button
          data-anchor
          type="button"
          aria-label={more ? `Open ${f.name} and ${more - 1} more` : `Open ${f.name}`}
          {...hold}
          // one on its way isn't a message yet: it opens on its own, like a file in the message box
          onClick={() => setUI({ photo: out ? { chat: chat.key, file: f } : { chat: chat.key, msg: msg.id } })}
          style={{ borderRadius: radius }}
          className={clsx(frame, 'select-none [-webkit-touch-callout:none]', (canReact || pending) && pressable, touchFor(replies), !single && 'size-full', picked && 'outline-2 outline-offset-2 outline-(--line2)')}
        >
          <img
            src={fileUrl(chat.key, f.path)}
            alt={f.name}
            draggable={false}
            onError={() => setBroken(true)}
            className={single ? 'block max-h-32 max-w-44 min-h-16 min-w-16 object-cover phone:max-h-36 phone:max-w-48' : 'size-full object-cover'}
          />
          {more ? <span className="absolute inset-0 grid place-items-center bg-black/45 text-[1.25rem] font-semibold text-white tabular-nums">+{more}</span> : null}
        </button>
      )}
      {/* reactions sit in the tile's corner: an album has no bubble edge of its own to hang them from */}
      {edge ? <div className="pointer-events-none absolute right-1 bottom-1 flex w-max max-w-[calc(var(--tile,100%)*3)] flex-wrap-reverse justify-end gap-1 *:pointer-events-auto">{edge}</div> : null}
      {smiley(false)}
    </div>
  )
}

type Shot = { file: { name: string; path: string }; msg?: Message }

/** what the viewer pages through: every picture in the chat, or the ones still waiting in the message box */
function shotsOf(photo: NonNullable<UI['photo']>, chat: Chat | undefined, waiting: { name: string; path?: string }[]): Shot[] {
  if (photo.msg) return (chat?.messages ?? []).filter(isPicture).map((m) => ({ file: m.file!, msg: m }))
  return waiting.filter((f) => f.path && isImage(f.name)).map((f) => ({ file: { name: f.name, path: f.path! } }))
}

/** a picture opened full screen: swipe or use the arrow keys for the others, pinch or double-tap to zoom, drag to look
 *  around, swipe it away, tap or press Esc to close */
function Photo() {
  const ui = useUI()
  const chat = useChat(ui.photo?.chat ?? '')
  if (!ui.photo) return null
  const photo = ui.photo
  const all = shotsOf(photo, chat, ui.files[photo.chat] ?? [])
  let at = all.findIndex((s) => (photo.msg ? s.msg?.id === photo.msg : s.file.path === photo.file?.path))
  // one no longer in the chat or the box shows on its own
  const shots = at < 0 && photo.file ? [{ file: photo.file }] : all
  if (at < 0) at = 0
  const shot = shots[at]
  if (!shot) return null
  const go = (s: Shot) => setUI({ photo: s.msg ? { chat: photo.chat, msg: s.msg.id } : { chat: photo.chat, file: s.file } })
  return <PhotoView key={shot.msg?.id ?? shot.file.path} shots={shots} at={at} go={go} chatKey={photo.chat} />
}

type Pt = { x: number; y: number }
const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y)
const mid = (a: Pt, b: Pt) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
const MAX_ZOOM = 5
/** the dark space between two pictures as they slide past */
const GAP = 16

function PhotoView({ shots, at: index, go, chatKey }: { shots: Shot[]; at: number; go: (s: Shot) => void; chatKey: string }) {
  const { file: f, msg } = shots[index]
  const prev = shots[index - 1]
  const next = shots[index + 1]
  const box = useRef<HTMLDivElement>(null)
  const strip = useRef<HTMLDivElement>(null)
  const img = useRef<HTMLImageElement>(null)
  const shade = useRef<HTMLDivElement>(null)
  const closeBtn = useRef<HTMLButtonElement>(null)
  const [broken, setBroken] = useState(false)
  /** the picture's zoom and how far it is moved from the middle */
  const v = useRef({ s: 1, x: 0, y: 0 })
  const pts = useRef(new Map<number, Pt>())
  /** the gesture under way, from where it started; a swipe picks its way (across to page, up or down to close) */
  const g = useRef<{ kind: 'pinch' | 'pan' | 'swipe'; d0: number; s0: number; m0: Pt; t0: Pt; axis?: 'x' | 'y' } | null>(null)
  /** since the first finger went down: did it move, was it ever two fingers */
  const touch = useRef({ at: 0, start: { x: 0, y: 0 }, moved: false, multi: false })
  const lastTap = useRef(0)
  const tapTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const sliding = useRef<ReturnType<typeof setTimeout>>(undefined)
  const close = () => setUI({ photo: null })

  const draw = (animate = false) => {
    const el = img.current
    if (!el) return
    // with reduced motion it lands at once
    el.style.transition = animate && !still() ? 'transform 200ms ease-out' : ''
    el.style.transform = `translate(${v.current.x}px, ${v.current.y}px) scale(${v.current.s})`
  }
  const shift = (x: number, animate = false) => {
    const el = strip.current
    if (!el) return
    el.style.transition = animate && !still() ? 'transform 220ms ease-out' : ''
    el.style.transform = `translateX(${x}px)`
  }
  /** slide to the one before (-1) or after (1); at either end it stays */
  const page = (dir: 1 | -1) => {
    const to = dir > 0 ? next : prev
    if (sliding.current) return
    if (!to) return shift(0, true)
    shift(-dir * (box.current!.clientWidth + GAP), true)
    sliding.current = setTimeout(() => go(to), still() ? 0 : 220)
  }
  /** keep a zoomed picture over the screen: no empty space past its edges */
  const settle = () => {
    const el = img.current
    const b = box.current
    if (!el || !b) return
    const { s } = v.current
    if (s <= 1.01) v.current = { s: 1, x: 0, y: 0 }
    else {
      const mx = Math.max(0, (el.offsetWidth * s - b.clientWidth) / 2)
      const my = Math.max(0, (el.offsetHeight * s - b.clientHeight) / 2)
      v.current.x = Math.min(mx, Math.max(-mx, v.current.x))
      v.current.y = Math.min(my, Math.max(-my, v.current.y))
    }
    draw(true)
  }
  /** zoom to s, keeping the point p (from the middle of the screen) where it is */
  const zoomAt = (s: number, p: Pt, from = v.current) => {
    const k = s / from.s
    v.current = { s, x: p.x - (p.x - from.x) * k, y: p.y - (p.y - from.y) * k }
  }
  const at = (e: { clientX: number; clientY: number }): Pt => {
    const r = box.current!.getBoundingClientRect()
    return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 }
  }
  const begin = () => {
    const [a, b] = [...pts.current.values()]
    const t0 = { x: v.current.x, y: v.current.y }
    g.current = b ? { kind: 'pinch', d0: dist(a, b), s0: v.current.s, m0: mid(a, b), t0 } : { kind: v.current.s > 1 ? 'pan' : 'swipe', d0: 0, s0: v.current.s, m0: a, t0 }
  }

  useEffect(() => {
    closeBtn.current?.focus({ preventScroll: true })
    // a mouse wheel or trackpad pinch zooms where the pointer is
    const el = box.current!
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      zoomAt(Math.min(MAX_ZOOM, Math.max(1, v.current.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)))), at(e))
      if (v.current.s === 1) v.current = { s: 1, x: 0, y: 0 }
      draw()
      clearTimeout(tapTimer.current)
      tapTimer.current = setTimeout(settle, 150)
    }
    // the arrow keys page through them
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      e.preventDefault()
      page(e.key === 'ArrowRight' ? 1 : -1)
    }
    el.addEventListener('wheel', wheel, { passive: false })
    addEventListener('keydown', key)
    return () => {
      el.removeEventListener('wheel', wheel)
      removeEventListener('keydown', key)
      clearTimeout(tapTimer.current)
      // closed mid-slide: it doesn't open again on the next one
      clearTimeout(sliding.current)
    }
  }, [])

  const down = (e: PointerEvent) => {
    if (e.button > 0 || sliding.current) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const p = at(e)
    if (!pts.current.size) touch.current = { at: Date.now(), start: p, moved: false, multi: false }
    pts.current.set(e.pointerId, p)
    if (pts.current.size > 1) touch.current.multi = true
    begin()
  }
  const move = (e: PointerEvent) => {
    if (!pts.current.has(e.pointerId) || !g.current) return
    const p = at(e)
    pts.current.set(e.pointerId, p)
    if (dist(p, touch.current.start) > 8) touch.current.moved = true
    const { kind, d0, s0, m0, t0 } = g.current
    if (kind === 'pinch') {
      const [a, b] = [...pts.current.values()]
      const m = mid(a, b)
      zoomAt(Math.min(MAX_ZOOM, Math.max(1, (s0 * dist(a, b)) / d0)), m0, { s: s0, ...t0 })
      v.current.x += m.x - m0.x
      v.current.y += m.y - m0.y
    } else if (kind === 'pan') v.current = { s: s0, x: t0.x + p.x - m0.x, y: t0.y + p.y - m0.y }
    else {
      const dx = p.x - m0.x
      const dy = p.y - m0.y
      if (!g.current.axis) {
        if (Math.hypot(dx, dy) < 8) return
        g.current.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y'
      }
      // across: the row of pictures follows the finger, holding back at either end
      if (g.current.axis === 'x') return shift((dx > 0 ? prev : next) ? dx : dx / 3)
      // up or down: it follows the finger away and the dark behind it fades
      v.current = { s: 1, x: 0, y: dy }
      if (shade.current) shade.current.style.opacity = String(Math.max(0.3, 1 - Math.abs(dy) / 400))
    }
    draw()
  }
  const up = (e: PointerEvent) => {
    if (!pts.current.delete(e.pointerId)) return
    // a finger lifted from a pinch: the other one goes on moving it
    if (pts.current.size) return begin()
    const gesture = g.current
    g.current = null
    if (gesture?.kind === 'swipe' && gesture.axis === 'x') {
      const dx = at(e).x - gesture.m0.x
      if (Math.abs(dx) > Math.min(80, box.current!.clientWidth / 5) && e.type !== 'pointercancel') page(dx < 0 ? 1 : -1)
      else shift(0, true)
      return
    }
    if (gesture?.kind === 'swipe' && Math.abs(v.current.y) > 100) {
      if (still()) return close()
      // it carries on off the screen
      v.current.y = Math.sign(v.current.y) * innerHeight
      draw(true)
      setTimeout(close, 180)
      return
    }
    if (shade.current) shade.current.style.opacity = '1'
    settle()
    const t = touch.current
    if (t.moved || t.multi || Date.now() - t.at > 350 || e.type === 'pointercancel') return
    // a tap: two quick ones zoom in (or back out); one closes when it isn't zoomed
    clearTimeout(tapTimer.current)
    if (Date.now() - lastTap.current < 300) {
      lastTap.current = 0
      if (v.current.s > 1) v.current = { s: 1, x: 0, y: 0 }
      else zoomAt(2.5, t.start)
      settle()
    } else {
      lastTap.current = Date.now()
      tapTimer.current = setTimeout(() => v.current.s <= 1 && close(), 260)
    }
  }

  // the bars over the picture take their own taps: they start no gesture
  const own = { onPointerDown: (e: PointerEvent) => e.stopPropagation(), onPointerUp: (e: PointerEvent) => e.stopPropagation() }
  const barBtn = 'grid size-10 shrink-0 place-items-center rounded-full bg-white/12 text-white hover:bg-white/20 phone:size-11'
  // with a mouse, round arrows on either side page through them
  const sideBtn = 'absolute top-1/2 hidden size-11 -translate-y-1/2 place-items-center rounded-full bg-black/45 text-white shadow-[0_0_0_1px_rgb(255_255_255/0.12)] backdrop-blur-sm hover:bg-black/65 pointer-fine:grid'
  const neighbour = (s: Shot | undefined, side: 'left' | 'right') =>
    s ? (
      <div aria-hidden="true" className={clsx('absolute inset-y-0 grid w-full place-items-center', side === 'left' ? 'right-[calc(100%+16px)]' : 'left-[calc(100%+16px)]')}>
        <img src={fileUrl(chatKey, s.file.path)} alt="" draggable={false} className="max-h-full max-w-full object-contain" />
      </div>
    ) : null
  return (
    <div role="dialog" aria-modal="true" aria-label={f.name} className="fixed inset-0 z-50 overflow-hidden text-white">
      <div ref={shade} className="absolute inset-0 bg-black" />
      <div
        ref={box}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        className="absolute inset-0 touch-none select-none [-webkit-touch-callout:none]"
      >
        <div ref={strip} className="absolute inset-0 will-change-transform">
          {neighbour(prev, 'left')}
          <div className="absolute inset-0 grid place-items-center">
            {broken ? (
              <p className="px-8 text-center text-white/70">This picture can't be shown here. Download it to open it.</p>
            ) : (
              <img ref={img} src={fileUrl(chatKey, f.path)} alt={f.name} draggable={false} onError={() => setBroken(true)} className="max-h-full max-w-full object-contain will-change-transform" />
            )}
          </div>
          {neighbour(next, 'right')}
        </div>
      </div>
      <div {...own} className="absolute inset-x-0 top-0 flex items-center gap-2 bg-linear-to-b from-black/60 to-transparent px-3 pt-[calc(env(safe-area-inset-top)+10px)] pb-6">
        <div className="min-w-0 flex-1 pl-1">
          <div className="truncate text-[0.8125rem] text-white/80 phone:text-[0.9375rem]">{f.name}</div>
          {shots.length > 1 ? <div className="text-[0.75rem] text-white/55 tabular-nums phone:text-[0.8125rem]">{`${index + 1} of ${shots.length}`}</div> : null}
        </div>
        <a href={fileUrl(chatKey, f.path, true)} download={f.name} aria-label={`Download ${f.name}`} className={barBtn}>
          <DownloadIcon className={ic} />
        </a>
        <button ref={closeBtn} type="button" aria-label="Close" onClick={close} className={barBtn}>
          <XIcon className={ic} />
        </button>
      </div>
      {prev ? (
        <button {...own} type="button" aria-label="Previous picture" onClick={() => page(-1)} className={clsx(sideBtn, 'left-3')}>
          <BackIcon className={ic} />
        </button>
      ) : null}
      {next ? (
        <button {...own} type="button" aria-label="Next picture" onClick={() => page(1)} className={clsx(sideBtn, 'right-3')}>
          <NextIcon className={ic} />
        </button>
      ) : null}
      {msg && has('reactions') && !msg.waiting ? (
        <div {...own} className="absolute inset-x-0 bottom-0 flex justify-center bg-linear-to-t from-black/60 to-transparent px-3 pt-6 pb-[calc(env(safe-area-inset-bottom)+14px)]">
          <div role="group" aria-label="React" className="inline-flex gap-0.5 rounded-full bg-white/12 p-1">
            {quick().map((e) => (
              <button
                key={e}
                type="button"
                aria-label={`React ${e}`}
                aria-pressed={mine(msg, e)}
                onClick={() => react(chatKey, msg.id, e)}
                className="size-10 rounded-full text-[1.125rem] hover:bg-white/15 aria-pressed:bg-white/25 phone:size-11 phone:text-[1.25rem]"
              >
                {e}
              </button>
            ))}
            <button
              type="button"
              aria-label="More emoji"
              onClick={() => openPicker(chatKey, msg.id)}
              className="grid size-10 place-items-center rounded-full bg-white/12 hover:bg-white/20 phone:size-11"
            >
              <PlusIcon className={ic} />
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function SessionLine() {
  return (
    <div className="flex items-center gap-3 text-[0.75rem] font-medium text-fg3 phone:text-[0.8125rem]" role="separator">
      <span className="h-px flex-1 bg-line" />
      New session
      <span className="h-px flex-1 bg-line" />
    </div>
  )
}

function DateLine({ at }: { at: number }) {
  return (
    <div className="self-center text-[0.75rem] font-medium text-fg3 phone:text-[0.8125rem]">
      {dayLabel(at)}
    </div>
  )
}

/** where the replies that came in while you read further up begin */
function NewLine() {
  return (
    <div data-new-line className="flex items-center gap-3 text-[0.75rem] font-medium text-accent phone:text-[0.8125rem]">
      <span className="h-px flex-1 bg-[color-mix(in_srgb,var(--accent)_45%,transparent)]" />
      New
      <span className="h-px flex-1 bg-[color-mix(in_srgb,var(--accent)_45%,transparent)]" />
    </div>
  )
}

/** a message's time; one formatter for every row, as toLocaleTimeString makes a new one for each message drawn */
const clock = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' })

/** one message (or album, or card) across the chat's width, its time just past the right edge for a slide to show */
function Row({ at, arrive, children }: { at: number; arrive: string; children: ReactNode }) {
  return (
    <div data-arrive={arrive} className="relative flex flex-col gap-3.5">
      {children}
      {at ? (
        <time
          dateTime={new Date(at).toISOString()}
          aria-hidden="true"
          className="pointer-events-none absolute bottom-1.5 left-full ml-3 text-[0.75rem] whitespace-nowrap text-fg3 tabular-nums opacity-[var(--peek,0)] phone:ml-4 phone:text-[0.8125rem]"
        >
          {clock.format(new Date(at))}
        </time>
      ) : null}
    </div>
  )
}

const NOW: Record<string, string> = { done: 'done', work: 'working', ready: 'ready', merging: 'merging', queued: 'queued' }

const cardBox = 'relative flex max-w-full items-center gap-2 self-start rounded-box px-3 py-2 text-left text-[0.9375rem] shadow-[inset_0_0_0_1px_var(--line2)]'
/** a card's words: one line while they fit, and a line that does not fit wraps over as many as it takes, so the prose a
    card carries (a takeover, why an agent stopped) is never cut to one unreadable line on a phone; what follows the
    words (a task's state now, its pull request) is kept whole */
const cardLine = 'flex min-w-0 flex-wrap items-baseline'
const cardText = 'min-w-0 break-words'
const cardAside = 'shrink-0 text-[0.8125rem] text-fg2'

/** a card's line: what it is about, in bold, then what it has to say, then what follows it */
function CardText({ lead, text, aside }: { lead?: string; text: string; aside?: ReactNode }) {
  return (
    <span className={cardLine}>
      <span data-card-text className={cardText}>
        {lead ? (
          <>
            <b className="font-semibold">{lead}</b>{' '}
          </>
        ) : null}
        {text}
      </span>
      {aside}
    </span>
  )
}

/** an exchange message's header: the space and machine that sent it, the one it goes to, and its place in the thread */
function ExchangeHead({ note }: { note: ExchangeNote }) {
  return (
    <div data-exchange-from={note.from} className="mb-0.5 flex flex-wrap items-baseline gap-x-1.5 text-[0.75rem] text-fg3 phone:text-[0.8125rem]">
      <ChatIcon className="size-3.5 shrink-0 self-center" />
      <span className="font-medium text-fg2">{note.from}</span>
      <span aria-hidden="true">→</span>
      <span>{note.to}</span>
      <span className="tabular-nums">
        · {note.n} of {note.of}
      </span>
    </div>
  )
}

/** where an exchange message got to: waiting (and why), delivered, expired, stopped or failed */
function ExchangeFoot({ note }: { note: ExchangeNote }) {
  const bad = note.status === 'failed' || note.status === 'expired'
  const text =
    note.status === 'queued'
      ? note.why
        ? `Waiting: ${note.why}`
        : 'Waiting for its coordinator'
      : note.status === 'delivered'
        ? 'Delivered'
        : note.status === 'stopped'
          ? 'Stopped before it was delivered'
          : note.status === 'expired'
            ? 'Expired: not delivered within 24 hours'
            : note.why
              ? `Not delivered: ${note.why}`
              : 'Not delivered'
  return (
    <div data-exchange-status={note.status} className={clsx('mt-0.5 text-[0.75rem] text-pretty phone:text-[0.8125rem]', bad ? 'text-need' : 'text-fg3')}>
      {text}
    </div>
  )
}

/** Shepherdr's update card about a task: a dot, its id and a few words (one line while they fit, more lines when they
    are prose); a tap opens the task, where its summary is; held (or the smiley beside it) it reacts, like a message. A
    mode card marks when the place's coordinator went on a mode; a restart card what its agent started again on; a
    machine's health or a red main says what happened. Those open nothing */
function Card({ card: c, chat, at, press, keys, className }: { card: UpdateCard; chat: string; at?: number; press?: ReturnType<typeof useHold>; keys?: object; className?: string }) {
  const snap = useSnap()!
  // a machine's health: what crossed its limit (red) or came back under it
  if (c.health)
    return (
      <div data-anchor data-health-card={c.health.level} {...press} {...keys} className={clsx(cardBox, className)}>
        <MachineIcon className={clsx(ic, 'shrink-0', c.health.level === 'over' ? 'text-need' : 'text-fg2')} />
        <CardText lead={c.health.machine} text={c.text} />
      </div>
    )
  // the project's main went red on GitHub
  if (c.red)
    return (
      <div data-anchor data-red-card {...press} {...keys} className={clsx(cardBox, className)}>
        <Dot s="need" className="shrink-0" />
        <CardText lead={c.red} text={c.text} />
      </div>
    )
  // its agent started again: on what
  if (c.restart)
    return (
      <div data-anchor data-restart-card {...press} {...keys} className={clsx(cardBox, className)}>
        <RestartIcon className={clsx(ic, 'shrink-0 text-fg2')} />
        <CardText text={c.text} />
      </div>
    )
  // its agent's living handoff note: one card, replaced in place as it keeps it current
  if (c.note)
    return (
      <div data-anchor data-handoff-note {...press} {...keys} className={clsx(cardBox, 'flex-col items-stretch gap-1')}>
        <span className={clsx(cardLine, 'gap-2')}>
          <RestartIcon className={clsx(ic, 'shrink-0 text-fg2')} />
          <b className="font-semibold">Handoff note</b>
          <span className={cardAside}>· {c.note.by}</span>
        </span>
        <p className="whitespace-pre-wrap text-[0.875rem] text-fg2">{c.note.text}</p>
      </div>
    )
  // a task handed to another CLI: the package the next agent was given, in full
  if (c.handoff)
    return (
      <div data-anchor data-handoff-card {...press} {...keys} className={clsx(cardBox, 'flex-col items-stretch gap-1')}>
        <span className={clsx(cardLine, 'gap-2')}>
          <RestartIcon className={clsx(ic, 'shrink-0 text-fg2')} />
          <b className="font-semibold">{c.text}</b>
        </span>
        <pre className="whitespace-pre-wrap font-sans text-[0.8125rem] leading-relaxed text-fg2">{c.handoff.text}</pre>
      </div>
    )
  // a coordinator-to-coordinator exchange: whom it is with, where it got to, and its Stop while it goes
  if (c.exchange) {
    const x = c.exchange
    return (
      <div data-anchor data-exchange-card={x.thread} data-exchange-state={x.state} {...press} {...keys} className={clsx(cardBox, 'flex-col items-stretch gap-1', className)}>
        <span className={clsx(cardLine, 'gap-2')}>
          <ChatIcon className={clsx(ic, 'shrink-0 text-fg2')} />
          <b className="min-w-0 font-semibold text-pretty break-words">Exchange with {x.with}</b>
          <span className={cardAside}>· {x.n} of {x.of}</span>
        </span>
        <span data-exchange-line className="text-[0.875rem] text-pretty text-fg2">
          {x.line}
        </span>
        {x.stop ? (
          <span className="flex justify-end">
            <Primary soft data-exchange-stop onClick={() => void act({ type: 'exchange-stop', chat, thread: x.thread })}>
              Stop
            </Primary>
          </span>
        ) : null}
      </div>
    )
  }
  if (!c.task)
    return (
      <div data-anchor data-mode-card={c.mode} {...press} {...keys} className={clsx(cardBox, className)}>
        <ModeIcon className={clsx(ic, 'shrink-0 text-fg2')} />
        <CardText lead={c.mode ? modeName(c.mode) : ''} text={c.text} />
      </div>
    )
  const t = taskOf(snap, c.task)
  const task = c.task
  const line = (
    <button type="button" data-anchor {...press} onClick={() => openTask(task)} className={clsx(cardBox, 'hover:bg-hover', className)}>
      <Dot s={c.status ?? 'idle'} className="shrink-0" />
      <CardText
        lead={c.task}
        text={c.text}
        aside={
          <>
            {t && t.status !== c.status ? <span className={cardAside}>&nbsp;· now {NOW[t.status] ?? t.status}</span> : null}
            {c.pr ? (
              // set apart like a task row's
              <span className={cardAside}>
                &nbsp;· <PrOnCard pr={c.pr} />
              </span>
            ) : null}
          </>
        }
      />
    </button>
  )
  if (!c.ask) return line
  return (
    <>
      {line}
      <AskOnCard ask={c.ask} task={task} taskTitle={t?.name} space={chat} />
    </>
  )
}

/** what a needs-you card's task asks, answered here as in the task's own chat: its question cards as they stand there,
    or the agent's plain question with a reply box */
function AskOnCard({ ask, task, taskTitle, space }: { ask: CardAsk; task: string; taskTitle?: string; space: string }) {
  // the cards answer into the task's chat; the words that answered one show on it
  const chat: Chat = { key: ask.chat, cli: '', messages: [] }
  const source = { id: task, title: taskTitle }
  if (ask.questions) return ask.questions.map((q) => <QuestionCard key={q.id} q={q} chat={chat} msg={q.id} from={task} space={space} source={source} />)
  return ask.reply ? <ReplyOnCard ask={ask} reply={ask.reply} task={task} space={space} source={source} /> : null
}

/** a plain question, with no choices: its words, and a reply to it that goes to the task's agent */
function ReplyOnCard({ ask, reply, task, space, source }: { ask: CardAsk; reply: NonNullable<CardAsk['reply']>; task: string; space: string; source: CardSource }) {
  const [text, setText] = useDraft(`card-reply:${ask.chat}:${reply.id}`)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const send = async () => {
    setBusy(true)
    setErr('')
    try {
      const r = await act({ type: 'send', chat: ask.chat, text: text.trim(), reply: reply.id, space })
      if (r?.ok === false) setErr(r.error ?? "That didn't go through.")
      else setText('')
    } catch {
      setErr("That didn't go through.")
    } finally {
      setBusy(false)
    }
  }
  const a = ask.answered
  return (
    <CardShell title={`${task} asks`} source={source}>
      <div data-ask-text className="line-clamp-6 break-words whitespace-pre-wrap">{reply.text}</div>
      {a ? (
        <Sent>
          <CheckIcon className={ic} />
          <span className="shrink-0">{a.where === 'space' ? 'Answered here ·' : 'Answered in'}</span>
          <LinkButton onClick={() => goChat(ask.chat)}>{`${task} chat`}</LinkButton>
          {a.text ? <span className="min-w-0 truncate text-fg2">“{a.text.replace(/\s+/g, ' ')}”</span> : null}
        </Sent>
      ) : ask.open ? (
        <>
          <TextBox name="reply" data-kept label={`Reply to ${task}`} className={noteBox} placeholder="Type something…" value={text} onChange={setText} />
          <div className="flex items-center justify-end gap-2">
            {err ? <span role="alert" className="mr-auto text-[0.75rem] text-need phone:text-[0.8125rem]">{err}</span> : null}
            <Primary soft disabled={busy || !text.trim()} onClick={send}>
              Send
            </Primary>
          </div>
        </>
      ) : null}
    </CardShell>
  )
}

/** a task's pull request on its card: a link of its own (the card itself opens the task), so it is no <a> inside the
    card's button */
function PrOnCard({ pr, className }: { pr: { number: number; url: string }; className?: string }) {
  const open = (e: { stopPropagation(): void; preventDefault(): void }) => {
    e.stopPropagation()
    e.preventDefault()
    window.open(pr.url, '_blank', 'noopener')
  }
  return (
    <span
      role="link"
      tabIndex={0}
      data-pr={pr.number}
      onClick={open}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && open(e)}
      onPointerDown={(e) => e.stopPropagation()}
      className={clsx('inline-block font-medium text-focus tabular-nums hover:underline', className)}
    >
      PR #{pr.number}
    </span>
  )
}

/** drawn again only when its messages, what you sent or the New line changes: never as you type, and never for the
 *  agent's state alone (the rows below the messages follow that themselves) */
const Messages = memo(function Messages({ chat, from }: { chat: Chat; from: string }) {
  const outbox = useStore((s) => s.outbox)
  type Item = { at: number; msg: Message; out?: Outgoing; last?: boolean } | { at: number; album: Message[]; out?: Outgoing; last?: boolean }
  const items: Item[] = chat.messages.map((msg) => ({ at: msg.at ?? 0, msg }))
  if (!chat.history) items.sort((a, b) => a.at - b.at)
  // what you just sent comes last, in one list with the rest: when it comes back it keeps its place in the list, so
  // nothing is drawn again (a picture doesn't load twice)
  for (const out of outbox) {
    if (out.chat !== chat.key) continue
    const parts = partsOf(out, chat)
    parts.forEach((msg, i) => items.push({ at: out.at, msg, out, last: i === parts.length - 1 }))
  }
  // pictures sent together (they share their time) sit side by side, like an album
  const lines: Item[] = []
  for (const it of items) {
    const last = lines.at(-1)
    if (!('msg' in it) || !isPicture(it.msg)) lines.push(it)
    else {
      const m = it.msg
      const prev = last && 'album' in last ? last.album.at(-1)! : null
      if (prev && prev.who === m.who && !m.newSession && !!prev.waiting === !!m.waiting && m.at === prev.at && prev.cid === m.cid) {
        const album = last as Extract<Item, { album: Message[] }>
        album.album.push(m)
        album.last = it.last
      } else lines.push({ at: it.at, album: [m], out: it.out, last: it.last })
    }
  }
  // each row as a fact first (a chat of 15 000 messages is walked in a few ms): where it starts a day, where the New line
  // goes, its key, and the ids it holds. Only the rows near what shows are drawn from them (window.tsx)
  const rows: RowInfo[] = []
  let day = ''
  for (const it of lines) {
    const at = it.at > 1e12 ? it.at : 0
    const d = at ? new Date(at).toDateString() : day
    const dated = !!at && d !== day
    day = d
    const first = 'album' in it ? it.album[0].id : it.msg.id
    const key = keyOf('album' in it ? it.album[0] : it.msg)
    rows.push({ key, at, first, dated, ids: 'album' in it ? it.album.map((m) => m.id) : it.msg.id !== key ? [it.msg.id] : undefined })
  }
  const newAt = useContext(NewAt)
  const list = useRef<HTMLDivElement>(null)
  const draw = (i: number) => {
    const it = lines[i]
    const f = rows[i]
    return (
      <Fragment key={f.key}>
        {f.dated ? <DateLine at={f.at} /> : null}
        {newAt === f.first ? <NewLine /> : null}
        <Row at={f.at} arrive={f.key}>
          {'album' in it ? (
            <Album msgs={it.album} chat={chat} from={from} out={it.out} last={it.last} />
          ) : (
            <Bubble msg={it.msg} chat={chat} from={from} out={it.out} last={it.last} />
          )}
        </Row>
      </Fragment>
    )
  }
  return (
    // a finger sliding a message left moves them all (--peek), and each one's time comes in at the right, like iMessage
    <div ref={list} data-messages className="mx-auto flex w-full max-w-read flex-1 flex-col gap-3.5 px-5 pt-5 pb-3 phone:px-4">
      {!rows.length ? <Empty className="p-0!">No messages yet. Write to start.</Empty> : null}
      <Window
        chat={chat.key}
        list={list}
        rows={rows}
        draw={draw}
        tail={<ChatTails chatKey={chat.key} from={from} />}
      />
    </div>
  )
},
  // a chat whose messages did not change keeps its built rows and where they were scrolled: what is under them (the
  // agent working, what it runs in the background) follows the chat itself, in ChatTails
  (a, b) => a.from === b.from && a.chat.key === b.chat.key && a.chat.messages === b.chat.messages,
)

/** the rows under a chat's messages (its agent working, what it runs in the background): drawn again as the chat
 *  changes, without the messages above them being built again */
function ChatTails({ chatKey, from }: { chatKey: string; from: string }) {
  const chat = useChat(chatKey)
  return <>{chat ? registry.chatTail.map(({ View }, i) => <View key={i} chat={chat} from={from} />) : null}</>
}

/** while the agent works, the step it is on in one quiet line; three soft dots in the agent's bubble (like iMessage) where
 *  its log says nothing of its turn; and, between steps, its room with nothing in it */
function Typing({ chat, from }: { chat: Chat; from: string }) {
  // the step it is on now, in place of the dots: in a turn it began itself too (news, its background work woke it),
  // so it never looks idle while it works
  const step = working(chat)
  const dots = !step && typing(chat)
  // its room stays all the while it works, with or without something in it this moment: a step ends and the next has not
  // reached its log yet, and the room's height coming and going under the messages above would move them with it. A turn
  // that will not reply shows the room and no dots, and a step's line takes the dots' place at one height (the dots'
  // bubble: a line of room and its own padding), so nothing above moves as a turn's updates come and go
  if (!busy(chat)) return null
  return (
    <div data-tail className="flex min-h-[calc(1lh+1rem)] w-full flex-col items-start justify-end phone:min-h-[calc(1lh+1.25rem)]">
      {step ? (
        <LiveLine chat={chat} />
      ) : dots ? (
        <div role="status" className="typing self-start rounded-bubble rounded-bl-[6px] bg-bubble px-3.5 py-2 text-fg3 phone:px-4 phone:py-2.5">
          <span className="sr-only">{`${from} is working`}</span>
          <span aria-hidden className="flex h-lh items-center gap-1">
            <i />
            <i />
            <i />
          </span>
        </div>
      ) : null}
    </div>
  )
}

/* ---------- question cards: forms, a CLI's own questions, plans ---------- */

/** a question's card: one width whatever its choices (the chat's width on a phone), its title in a header under a
 *  question mark, or a list for a plan. The title wraps onto as many lines as it needs, the mark on its first line */
type CardSource = { id: string; title?: string }

export function CardShell({ title, plan, icon, action, source, children }: { title: string; plan?: boolean; icon?: ComponentType<{ className?: string }>; action?: ReactNode; source?: CardSource; children: ReactNode }) {
  const Icon = icon ?? (plan ? PlanIcon : QuestionIcon)
  return (
    <div data-card className="mt-2 w-[440px] max-w-full cursor-default overflow-hidden rounded-box bg-bg shadow-[inset_0_0_0_1px_var(--line2)]">
      {source ? (
        <div data-card-source className="px-3 pt-2 text-[0.8125rem] break-words text-fg2">
          <span className="font-semibold">{source.id}</span>{source.title ? ` · ${source.title}` : ''}
        </div>
      ) : null}
      <div className="flex items-start gap-2 border-b border-line py-2 pr-2 pl-3 text-[0.9375rem]">
        <Icon className={clsx(ic, 'mt-[3px] text-fg2')} />
        <b data-card-title className="min-w-0 flex-1 font-semibold text-pretty break-words">{title}</b>
        {action}
      </div>
      <div className="flex flex-col gap-2 p-3">{children}</div>
    </div>
  )
}

/** what was picked on a card not sent yet, kept while the screen is: a long chat draws only the rows near what shows, so
    a card can be drawn again (scrolled away from and back) with what was picked on it still picked */
const chosen = new Map<string, number[]>()

/** how a card was answered: a pick (or an Other answer) on it, a message in the chat, or the CLI's own terminal */
/** how a card settled: a dismissal, a pick or typed answer, a chat message, or the CLI's terminal */
function settledHow(q: Question) {
  if (q.sent === QUESTION_DISMISSED) return 'Dismissed'
  if (q.via === 'chat') return 'Answered in chat'
  if (q.via === 'terminal') return 'Answered in the terminal'
  return q.sent === -1 && !q.said ? 'Answered' : `Sent to ${q.to}`
}

const noteBox = clsx('min-h-10 w-full resize-none rounded-row bg-transparent px-3 py-[9px] placeholder:text-fg3 coarse:min-h-11 phone:min-h-11 phone:text-[1rem]', field)

/** space: a copy of a task's question on its needs-you card in that space's chat, answered there */
type CardProps = { q: Question; chat: Chat; msg: string; from: string; space?: string; source?: CardSource }

/** a question's card: several questions answered together, or the one it asks */
export function QuestionCard(p: CardProps) {
  return p.q.parts ? <PartsCard {...p} /> : <SingleCard {...p} />
}

/** the pick box on a choice: a checkbox when several may be picked, a radio for one */
const pickBox = (multi?: boolean) =>
  clsx('size-4 shrink-0 shadow-[inset_0_0_0_1.5px_var(--fg3)] group-aria-pressed:shadow-[inset_0_0_0_5px_var(--fg)]', multi ? 'rounded-[4px]' : 'rounded-full')

/** the picks kept on each question of a card that asks several, while the screen is */
const chosenParts = new Map<string, number[]>()

/** the typed answers a card of several keeps as a draft, by question; a half-written or old one reads as none */
function typedAnswers(draft: string): Record<string, string> {
  try {
    const v = draft ? (JSON.parse(draft) as unknown) : {}
    return v && typeof v === 'object' ? (v as Record<string, string>) : {}
  } catch {
    return {}
  }
}

/** what one question of a card that asked several was answered with: its words, its picks, or that it was left blank */
function partAnswer(part: QuestionPart) {
  if (part.said) return part.said
  const picks = part.picks?.length ? part.picks : part.sent === undefined ? [] : [part.sent]
  const labels = picks.map((j) => part.choices[j]?.label).filter(Boolean).join(', ')
  return labels || (part.optional ? 'Left blank' : 'Not answered')
}

/** a card that asks several questions at once: each with its own choices and typed answer, then one note and one Send.
 *  Every question is required, unless the card marks it Optional. */
function PartsCard({ q, chat, msg, from, space, source }: CardProps) {
  const parts = q.parts ?? []
  const picks = `${chat.key}:${q.id}`
  const [sel, setPicked] = useState<number[][]>(() => parts.map((_, i) => chosenParts.get(`${picks}:${i}`) ?? []))
  const setSel = (i: number, next: number[]) => {
    if (next.length) chosenParts.set(`${picks}:${i}`, next)
    else chosenParts.delete(`${picks}:${i}`)
    setPicked((all) => all.map((x, j) => (j === i ? next : x)))
  }
  // the note at the card's foot, and the typed answers each question may take, half-typed ones kept over a reload
  const [note, setNote] = useDraft(`card:${chat.key}:${q.id}`)
  const [typedDraft, setTypedDraft] = useDraft(`card-parts:${chat.key}:${q.id}`)
  const typed = typedAnswers(typedDraft)
  const setTyped = (i: number, text: string) => setTypedDraft(JSON.stringify({ ...typed, [i]: text }))
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  const [err, setErr] = useState('')
  const sent = q.sent !== undefined
  const by = answeredBy(q, chat, msg)
  const answerOf = (i: number) => !!typed[i]?.trim() || (sel[i]?.length ?? 0) > 0
  // every required question answered, and something to say back: a card whose questions are all optional still needs one
  // answer or the note
  const ready = parts.every((p, i) => p.optional || answerOf(i)) && (parts.some((_, i) => answerOf(i)) || !!note.trim())
  const choose = (i: number, j: number) => {
    const part = parts[i]
    setSel(i, part.multi ? (sel[i]?.includes(j) ? sel[i].filter((x) => x !== j) : [...(sel[i] ?? []), j]) : [j])
    // a pick replaces the words typed in place of the choices
    if (typed[i]) setTyped(i, '')
  }
  const send = async (mode: 'answer' | 'dismiss' = 'answer') => {
    if (sent || sending.current || (mode === 'answer' && !ready)) return
    sending.current = true
    setBusy(true)
    setErr('')
    let accepted = false
    try {
      const r = await act(mode === 'dismiss' ? { type: 'dismiss', chat: chat.key, question: q.id, space } : {
        type: 'answer',
        chat: chat.key,
        question: q.id,
        choice: -1,
        parts: parts.map((p, i) => ({ choice: sel[i]?.[0] ?? -1, choices: p.multi ? (sel[i] ?? []) : undefined, other: typed[i]?.trim() || undefined })),
        note: note.trim() || undefined,
        space,
      })
      if (r?.ok === false) setErr(r.error ?? "That didn't go through.")
      else {
        accepted = true
        setNote('')
        setTypedDraft('')
        for (let i = 0; i < parts.length; i++) chosenParts.delete(`${picks}:${i}`)
      }
    } catch (e) {
      setErr(reasonOf(e))
    } finally {
      // a successful answer stays locked until the server's answered snapshot arrives
      if (!accepted) {
        sending.current = false
        setBusy(false)
      }
    }
  }
  return (
    <CardShell title={q.title} source={source}>
      <div className="flex flex-col gap-3">
        {parts.map((part, i) => (
          <div key={i} className={clsx('flex flex-col gap-2', i > 0 && 'border-t border-line pt-3')}>
            <div className="flex items-baseline gap-2">
              <b data-part-title className="min-w-0 flex-1 text-[0.9375rem] font-semibold break-words">{part.title}</b>
              {part.optional && !sent ? <span className="shrink-0 text-[0.75rem] text-fg3 phone:text-[0.8125rem]">Optional</span> : null}
            </div>
            {part.choices.map((c, j) => {
              const on = sent ? part.sent === j || !!part.picks?.includes(j) : (sel[i] ?? []).includes(j)
              return (
                <button
                  key={j}
                  type="button"
                  aria-pressed={on}
                  disabled={sent || busy}
                  onClick={() => choose(i, j)}
                  className="group press relative flex min-h-10 w-full items-center gap-2.5 rounded-row px-3 py-2 text-left shadow-[inset_0_0_0_1px_var(--line2)] enabled:hover:bg-hover disabled:cursor-default disabled:opacity-40 aria-pressed:shadow-[inset_0_0_0_1.5px_var(--fg)] disabled:aria-pressed:opacity-100 coarse:min-h-11 phone:min-h-12"
                >
                  <span aria-hidden="true" className={pickBox(part.multi)} />
                  {c.description ? (
                    <span>
                      <span className="block">{c.label}</span>
                      <span className="block text-[0.75rem]/[18px] text-fg2 phone:text-[0.8125rem]/5">{c.description}</span>
                    </span>
                  ) : (
                    c.label
                  )}
                </button>
              )
            })}
            {part.other && !sent ? (
              <input
                name={`other-${i}`}
                disabled={busy}
                data-kept
                aria-label={`Other answer to “${part.title}”`}
                className={noteBox}
                placeholder="Other: type your own answer…"
                value={typed[i] ?? ''}
                onChange={(e) => {
                  setTyped(i, e.target.value)
                  // a typed answer replaces the choices
                  if (e.target.value.trim()) setSel(i, [])
                }}
              />
            ) : null}
            {sent && q.sent !== QUESTION_DISMISSED ? (
              <Sent>
                <CheckIcon className={ic} />
                <span className="min-w-0 break-words text-fg2">{partAnswer(part)}</span>
              </Sent>
            ) : null}
          </div>
        ))}
      </div>
      {by ? <Quote q={by} chat={chat.key} from={from} you={false} loose label="Answered by" /> : null}
      {sent ? (
        <Sent>
          <CheckIcon className={ic} />
          <span className="shrink-0">{q.elsewhere?.label ?? settledHow(q)}</span>
          {q.elsewhere ? <LinkButton onClick={() => goChat(q.elsewhere!.chat)}>{q.elsewhere.name}</LinkButton> : null}
        </Sent>
      ) : (
        <>
          <TextBox
            name="note"
            disabled={busy}
            data-kept
            label="Note"
            className={noteBox}
            placeholder="Add a note (optional)"
            value={note}
            onChange={setNote}
          />
          <div className="flex items-center justify-end gap-2">
            {err ? <span role="alert" className="mr-auto text-[0.75rem] text-need phone:text-[0.8125rem]">{err}</span> : null}
            {q.id.startsWith('ask:') ? <button type="button" disabled={busy} className="min-h-11 text-fg2" onClick={() => send('dismiss')}>Dismiss</button> : null}
            <Primary soft disabled={busy || !ready} onClick={() => send('answer')}>
              Send
            </Primary>
            {busy ? <span role="status" className="text-[0.8125rem] text-fg2">Sending…</span> : null}
          </div>
        </>
      )}
    </CardShell>
  )
}

function SingleCard({ q, chat, msg, from, space, source }: CardProps) {
  // Unmarked cards always require a deliberate pick and Send, including all approval prompts.
  const picks = `${chat.key}:${q.id}`
  const [sel, setPicked] = useState<number[]>(() => chosen.get(picks) ?? [])
  const setSel = (next: number[]) => {
    if (next.length) chosen.set(picks, next)
    else chosen.delete(picks)
    setPicked(next)
  }
  // half-typed notes survive a reload
  const [note, setNote] = useDraft(`card:${chat.key}:${q.id}`)
  const [other, setOther] = useDraft(`card-other:${chat.key}:${q.id}`)
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  const [composing, setComposing] = useState(false)
  const [err, setErr] = useState('')
  const noteRef = useRef<HTMLTextAreaElement>(null)
  const sent = q.sent !== undefined
  const by = answeredBy(q, chat, msg)
  // a plan sent back says what to change in the note
  const needNote = q.noteRequiredFor !== undefined && sel[0] === q.noteRequiredFor
  const picked = sel.length > 0 || !!other.trim()
  // Positive opt-in, plus structural exclusions: unknown kinds and older/plugin cards remain confirmed.
  const ordinary = q.ordinary === true && (q.kind === 'Form' || q.kind === 'Question') && !q.multi && !q.terminal && !q.screen && !q.steps && !q.reject && !q.noNote && q.noteRequiredFor === undefined && !q.id.startsWith('menu:')
  const immediate = ordinary && !sent && !composing && !note && !other
  const choose = (j: number) => setSel(q.multi ? (sel.includes(j) ? sel.filter((x) => x !== j) : [...sel, j]) : [j])
  const send = async (mode: 'answer' | 'reject' | 'dismiss' = 'answer', choice = sel[0] ?? -1) => {
    if (sent || sending.current) return
    // sending a plan back needs a note: the box says so and takes the focus
    if (mode !== 'dismiss' && needNote && !note.trim()) return noteRef.current?.focus()
    sending.current = true
    setBusy(true)
    setErr('')
    let accepted = false
    try {
      const reject = mode === 'reject'
      const r = await act(mode === 'dismiss' ? { type: 'dismiss', chat: chat.key, question: q.id, space } : { type: 'answer', chat: chat.key, question: q.id, choice: reject ? -1 : choice, choices: q.multi ? (reject ? [] : sel) : undefined, note: note.trim() || undefined, other: other.trim() || undefined, space })
      if (r?.ok === false) setErr(r.error ?? "That didn't go through.")
      else {
        accepted = true
        setNote('')
        setOther('')
        chosen.delete(picks)
      }
    } catch (e) {
      setErr(reasonOf(e))
    } finally {
      // Keep a successful answer locked until the server's answered snapshot arrives.
      if (!accepted) {
        sending.current = false
        setBusy(false)
      }
    }
  }
  useEffect(() => {
    if (composing) noteRef.current?.focus()
  }, [composing])
  return (
    <CardShell title={q.title} plan={q.kind === 'Plan'} source={source}>
      {q.screen ? <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs text-fg2">{q.screen}</pre> : null}
      {q.terminal && has('terminal') ? <button type="button" className="text-left text-accent" onClick={() => setUI({ term: chat.key, arts: null, kb: true })}>Open terminal</button> : null}
      {q.steps ? (
        <ol className="flex list-decimal flex-col gap-0.5 pl-5">
          {q.steps.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ol>
      ) : null}
      {immediate && !sent ? <p className="text-[0.8125rem] text-fg2">Choose an answer to send it now.</p> : null}
      {q.choices.map((c, j) => {
        const on = sent ? q.sent === j : sel.includes(j)
        return (
          <button
            key={j}
            type="button"
            aria-pressed={immediate ? undefined : on}
            disabled={sent || busy}
            onClick={() => {
              if (immediate) {
                setSel([j])
                void send('answer', j)
              } else choose(j)
            }}
            className="group press relative flex min-h-10 w-full items-center gap-2.5 rounded-row px-3 py-2 text-left shadow-[inset_0_0_0_1px_var(--line2)] enabled:hover:bg-hover disabled:cursor-default disabled:opacity-40 aria-pressed:shadow-[inset_0_0_0_1.5px_var(--fg)] disabled:aria-pressed:opacity-100 coarse:min-h-11 phone:min-h-12"
          >
            {immediate ? null : <span aria-hidden="true" className={pickBox(q.multi)} />}
            {c.description ? (
              <span>
                <span className="block">{immediate ? `Send: ${c.label}` : c.label}</span>
                <span className="block text-[0.75rem]/[18px] text-fg2 phone:text-[0.8125rem]/5">{c.description}</span>
              </span>
            ) : (
              (immediate ? `Send: ${c.label}` : c.label)
            )}
          </button>
        )
      })}
      {q.other && !sent ? (
        <input
          name="other"
          disabled={busy}
          data-kept
          aria-label="Other answer"
          className={noteBox}
          placeholder="Other: type your own answer…"
          value={other}
          onChange={(e) => {
            setOther(e.target.value)
            // a typed answer replaces the choices
            if (e.target.value.trim()) setSel([])
          }}
        />
      ) : null}
      {sent ? (
        <Sent>
          <CheckIcon className={ic} />
          <span className="shrink-0">{q.elsewhere?.label ?? settledHow(q)}</span>
          {/* answered on its other copy: a link to that chat */}
          {q.elsewhere ? <LinkButton onClick={() => goChat(q.elsewhere!.chat)}>{q.elsewhere.name}</LinkButton> : null}
          {/* the words it was answered with, on one line (a message in the chat shows as its quote, below) */}
          {q.said && q.via !== 'chat' ? <span className="min-w-0 truncate text-fg2">“{q.said.replace(/\s+/g, ' ')}”</span> : null}
        </Sent>
      ) : null}
      {/* the message that answered it, as a reply's quote: a tap jumps to it */}
      {by ? <Quote q={by} chat={chat.key} from={from} you={false} loose label="Answered by" /> : null}
      {sent || (q.terminal && !q.choices.length) ? null : (
        <>
          {immediate ? (
            <button type="button" disabled={busy} className="min-h-11 text-left text-accent" onClick={() => setComposing(true)}>Add a note</button>
          ) : null}
          {(!q.other || ordinary) && !q.noNote && !immediate ? (
            <TextBox
              ref={noteRef}
              name="note"
              disabled={busy}
              data-kept
              label="Note"
              className={noteBox}
              placeholder={needNote ? 'Your note for the agent (needed to send it back)' : 'Add a note (optional)'}
              value={note}
              onChange={setNote}
            />
          ) : null}
          <div className="flex items-center justify-end gap-2">
            {err ? <span role="alert" className="mr-auto text-[0.75rem] text-need phone:text-[0.8125rem]">{err}</span> : null}
            {q.id.startsWith('ask:') ? <button type="button" disabled={busy} className="min-h-11 text-fg2" onClick={() => send('dismiss')}>Dismiss</button> : null}
            {q.reject ? <button type="button" disabled={busy} onClick={() => send('reject')}>{q.reject}</button> : null}
            {!immediate ? <Primary soft disabled={busy || !picked} onClick={() => send()}>
              Send
            </Primary> : null}
            {busy ? <span role="status" className="text-[0.8125rem] text-fg2">Sending…</span> : null}
          </div>
        </>
      )}
    </CardShell>
  )
}

/* ---------- a secret an agent asked for ---------- */

/** a secret typed into a card and not saved yet, and where it goes, kept in memory only (never a draft, never storage)
    while the screen is: a long chat draws only the rows near what shows, so the card can be drawn again */
const unsaved = new Map<string, { value: string; level: string }>()

/** a masked box for a secret an agent asked for by name, and where it is kept (its space, its machine, Everywhere).
 *  The value goes once to the main machine and is never kept here, as a draft or otherwise; the agent is told it is
 *  there, by name only */
function SecretCard({ ask, chat }: { ask: SecretAsk; chat: Chat }) {
  const card = `${chat.key}:${ask.id}`
  const kept = unsaved.get(card)
  const [value, setValue] = useState(() => kept?.value ?? '')
  const [level, setLevel] = useState(() => kept?.level ?? ask.levels[0]?.id ?? 'all')
  /** what is typed stays for the screen (a card drawn away and back keeps it), and goes once it is saved */
  const keep = (v: string, l = level) => {
    if (v) unsaved.set(card, { value: v, level: l })
    else unsaved.delete(card)
    setValue(v)
  }
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const save = async () => {
    if (!value || busy) return
    setBusy(true)
    setErr('')
    try {
      const r = (await act({ type: 'secret', level, name: ask.name, value, card: { chat: chat.key, id: ask.id } })) as { ok?: boolean; error?: string }
      if (r?.ok === false) setErr(r.error ?? "That didn't go through.")
      else {
        unsaved.delete(card)
        setValue('')
      }
    } catch {
      setErr("That didn't go through: Shepherdr can't be reached.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <CardShell title={`Secret: ${ask.name}`} icon={KeyIcon}>
      {ask.why ? <p className="text-pretty break-words">{ask.why}</p> : null}
      {ask.saved ? (
        <Sent>
          <CheckIcon className={ic} />
          <span className="min-w-0 truncate">Saved for {ask.saved}</span>
        </Sent>
      ) : (
        <>
          <SecretField label={ask.name} value={value} onChange={keep} onEnter={save} />
          {ask.levels.length > 1 ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
              <span className="text-[0.75rem] text-fg2 phone:text-[0.8125rem]">For</span>
              <Tabs label="Where it is kept">
                {ask.levels.map((l) => (
                  <Tab
                    key={l.id}
                    on={l.id === level}
                    onClick={() => {
                      keep(value, l.id)
                      setLevel(l.id)
                    }}
                  >
                    {l.label}
                  </Tab>
                ))}
              </Tabs>
            </div>
          ) : null}
          <div className="flex items-center justify-end gap-2">
            <span role="status" className={clsx('mr-auto text-[0.75rem] text-pretty phone:text-[0.8125rem]', err ? 'text-need' : 'text-fg3')}>
              {err || 'Agents use it by name, never seeing it.'}
            </span>
            <Primary soft disabled={busy || !value} onClick={save}>
              Save
            </Primary>
          </div>
        </>
      )}
    </CardShell>
  )
}

/* ---------- sending: it shows at once, and settles once it is in ---------- */

async function deliver(o: Outgoing) {
  const patch = (p: (x: Outgoing) => Partial<Outgoing>) => setOutbox((all) => all.map((x) => (x.cid === o.cid ? { ...x, ...p(x) } : x)))
  // a reload now would cut it off on its way
  const release = holdReload()
  try {
    const r = (await act({ type: 'send', chat: o.chat, text: o.text, attachments: o.files.map((f) => f.path), cid: o.cid, reply: o.reply?.id, target: o.target, mentionAt: o.mention?.at }, AbortSignal.timeout(SEND_TIMEOUT))) as {
      waiting?: boolean
      waitsFor?: Outgoing['waitsFor']
      at?: number
    }
    // the chat may already show it waiting (queued) or gone in: that knows better than the answer
    const serverAt = typeof r?.at === 'number' ? r.at : undefined
    patch((x) => ({ state: 'sent', error: undefined, serverAt, ...(x.queued || x.wentAt ? {} : { waiting: r?.waiting || undefined, waitsFor: (r?.waiting && r.waitsFor) || undefined }) }))
  } catch (e) {
    patch((x) => (x.state === 'sending' ? { state: 'failed', error: reasonOf(e) } : {}))
  } finally {
    release()
  }
}

/** an id of the screen's own (randomUUID needs https, and a tailnet link may be plain http) */
const newCid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

/** send again what didn't go through; it moves down to the end, like a new message. One that went in but never showed
 *  goes as a new message (its old id is spent: the server would take it as sent already). */
function retry(cid: string) {
  const s = getState()
  const o = s.outbox.find((x) => x.cid === cid)
  if (!o) return
  const again: Outgoing = { ...o, cid: o.lost ? newCid() : o.cid, state: 'sending', error: undefined, lost: undefined, waiting: undefined, waitsFor: undefined, queued: undefined, serverAt: undefined, wentAt: undefined, busyAt: undefined, at: Date.now(), prior: priorOf(s.chats[o.chat]) }
  setOutbox((all) => all.map((x) => (x.cid === cid ? again : x)))
  deliver(again)
}

/* ---------- the task agent a coordinator's message box offers ---------- */

/** what @ offers in this chat: a pair a tap, Tab, or the arrows and Enter pick, with its provider where the model's
 *  name may repeat */
function MentionList({ chatKey, found, cur, picked, onPick, onHover }: { chatKey: string; found: TaskAgentChoice[]; cur: number; picked?: Picked; onPick: (c: TaskAgentChoice) => void; onHover: (i: number) => void }) {
  const chosen = (c: TaskAgentChoice) => !!picked && picked.pick.agent === c.agent && picked.pick.model === c.model
  const rows = useRef<(HTMLLIElement | null)[]>([])
  // the row the arrows moved to comes into view, as a menu's does
  useEffect(() => {
    if (cur >= 0) rows.current[cur]?.scrollIntoView({ block: 'nearest' })
  }, [cur])
  return (
    <ul
      id={`mention-${chatKey}`}
      role="listbox"
      aria-label="Task agent"
      data-mention
      // a tap on a row picks it and leaves the box focused: a phone's keyboard stays up
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      className="mb-2 max-h-[min(17rem,40vh)] overflow-y-auto overscroll-contain rounded-box bg-bg p-1 shadow-menu"
    >
      {found.length ? (
        found.map((c, i) => (
          <li
            key={`${c.agent}:${c.model ?? ''}`}
            ref={(el) => {
              rows.current[i] = el
            }}
            id={`mention-${chatKey}-${i}`}
            // one pair is highlighted at a time; the one already picked says so with its check, not a second selection
            role="option"
            aria-selected={i === cur}
            onClick={() => onPick(c)}
            onMouseMove={() => onHover(i)}
            className={clsx(
              'press flex min-h-10 cursor-pointer items-center gap-2 rounded-row px-2.5 text-[0.875rem] text-fg2 coarse:min-h-11 phone:min-h-12 phone:text-[1rem]',
              i === cur && 'bg-hover text-fg',
            )}
          >
            <span className="shrink-0 font-medium text-fg">{c.name}</span>
            <span className="min-w-0 flex-1 truncate">{c.label}</span>
            {c.provider ? <span className="shrink-0 text-[0.75rem] text-fg3 phone:text-[0.8125rem]">{c.provider}</span> : null}
            {chosen(c) ? <CheckIcon className={clsx(ic, 'shrink-0 text-fg3')} /> : null}
          </li>
        ))
      ) : (
        <li role="presentation" className="px-2.5 py-2 text-[0.8125rem] text-fg2 phone:text-[0.9375rem]">
          No agent or model matches.
        </li>
      )}
    </ul>
  )
}

/* ---------- composer ---------- */

/** the picked task agent is gone from this chat's message box: its pair with it, so nothing rides on words that lost it */
function dropMention(chatKey: string) {
  setUI((u) => {
    const { [chatKey]: _, ...rest } = u.mention
    return { mention: rest }
  })
}

export function useChat(key: string) {
  return useStore((s) => s.chats[key])
}

function Composer({ chatKey, placeholder, cli }: { chatKey: string; placeholder: string; cli: string }) {
  const [text, setText] = useDraft(chatKey)
  const files = useUI((u) => u.files[chatKey]) ?? noFiles
  /** what this draft's Send waits for: a file on its way, being finished, or failed and not taken out */
  const held = waiting(files)
  const device = useUI((u) => u.device)
  const focused = useUI((u) => u.focus === chatKey)
  const keyboard = useUI((u) => u.keyboard)
  const plus = useUI((u) => u.plus === chatKey)
  const picked = useUI((u) => u.mention[chatKey])
  // the pick is the words' own '@label': a pick they no longer hold (an edit this screen's tracking missed) shows nothing
  // and sends nothing, and is dropped for good so no pair ever rides beside words that don't show it
  const mention = picked && inWords(text, picked) ? picked : undefined
  const mirror = useRef<HTMLDivElement>(null)
  /** the key the box last heard: a change made by Delete is not the Backspace that takes a whole label */
  const keyed = useRef<string | null>(null)
  /** the range the box said it would change before it changed it, where its browser says so (a native beforeinput) */
  const announced = useRef<Edit | null>(null)
  /** the words the box has already read a change for: what it moved without its own events is what is left over */
  const seen = useRef(text)
  /** where the caret was before the change being read: a Backspace after the label is a caret at its end, not a selection
   *  (none until the box has said, and then anything goes: the same as before it said) */
  const sel = useRef<[number, number] | null>(null)
  // a change that comes from outside the box's own events (dictation, a draft coming back) moves the words without moving
  // the pick: the words as they were say what changed, by the same rule as the box's own edits, and the pair goes where
  // that edit touched its label or cannot be told apart from one that did
  useEffect(() => {
    const before = seen.current
    seen.current = text
    // the box's own edits are read as they happen (below): only a change it never announced is read here, from the words
    // as they were and the caret they left, so a look-alike left where the label was cannot take its pair
    if (!picked || before === text) return
    const was = picked.start
    const length = tokenOf(picked.pick.label).length
    const moved = afterEdit(before, text, was, length, undefined, ref.current?.selectionStart ?? undefined)
    if (moved === null || !text.startsWith(tokenOf(picked.pick.label), moved)) dropMention(chatKey)
    else if (moved !== was) setUI((u) => ({ mention: { ...u.mention, [chatKey]: { ...picked, start: moved } } }))
  }, [picked, text, chatKey])
  // the spaces are all this needs of the snapshot: a snapshot's other parts don't redraw the box
  const snap = useSnapIn(['places'])
  // a task agent is picked in a regular repository space's coordinator chat only: Home, task chats and Autopilot keep
  // the box they had
  const place = snap?.places.find((p) => p.chat === chatKey)
  const offers = !!place && !place.home && place.level === 2 && place.mode === 'regular'
  /** the @ the caret types in, and what follows it: the words are the human's, the pick is not part of them */
  const [at, setAt] = useState<{ open: number; start: number; end: number; q: string; cur: number; moved: boolean } | null>(null)
  /** what this space's machine offers, as the catalog says now; null until asked */
  const [choices, setChoices] = useState<TaskAgentChoice[] | null>(null)
  const asked = useRef(0)
  const ref = useRef<HTMLTextAreaElement>(null)
  const live = useUI((u) => registry.composerLive.find((l) => l.when(u, chatKey)))
  const Idle = registry.composerIdle
  const Mic = registry.composerMic
  useEffect(() => {
    if (focused && device === 'desktop') ref.current?.focus()
  }, [focused, device])
  // another chat in the same place (another pane, a space on another machine): nothing of the last one's catalog stays
  useEffect(() => {
    setChoices(null)
    asked.current = 0
    setAt(null)
  }, [chatKey])
  // asked when the picker opens, and again once its answer is old: Send checks the pick itself, against the catalog now
  useEffect(() => {
    if (!at || !offers) return
    if (choices && Date.now() - asked.current < 30_000) return
    let on = true
    act({ type: 'agent-choices', chat: chatKey })
      .then((r) => {
        if (!on) return
        asked.current = Date.now()
        const list = (r as { choices?: TaskAgentChoice[] } | null)?.choices
        setChoices(Array.isArray(list) ? list : [])
      })
      .catch(() => on && setChoices([]))
    return () => {
      on = false
    }
  }, [at?.open, offers])
  const found = at ? mentionMatches(choices ?? [], at.q) : []
  const cur = found.length ? Math.min(at?.cur ?? 0, found.length - 1) : -1
  // a narrower box wraps the words too; a shorter one (a phone's keyboard coming up) keeps where you type in view
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      setWidth(el.clientWidth)
      if (document.activeElement === el) reveal(el)
      fades(el)
      syncMirror(el)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [!!live])
  // what the box is about to change, from its own browser: React's onBeforeInput is built from other events, so the
  // native one is listened to here. It says exactly which words an edit replaces, which the words after it cannot
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const before = (e: Event) => {
      const ie = e as InputEvent
      const range = typeof ie.getTargetRanges === 'function' ? (ie.getTargetRanges()[0] as unknown as { startOffset: number; endOffset: number } | undefined) : undefined
      announced.current = range ? { from: range.startOffset, to: range.endOffset, input: ie.inputType } : null
    }
    el.addEventListener('beforeinput', before)
    return () => el.removeEventListener('beforeinput', before)
  }, [!!live])
  // its max height follows the screen's (a phone's keyboard coming or going): it fits it again at once, once the app
  // has taken the new height (viewport.ts)
  const [room, setRoom] = useState(0)
  useEffect(() => {
    const vv = window.visualViewport
    const on = () => requestAnimationFrame(() => setRoom(vv?.height ?? innerHeight))
    vv?.addEventListener('resize', on)
    addEventListener('resize', on)
    return () => {
      vv?.removeEventListener('resize', on)
      removeEventListener('resize', on)
    }
  }, [])
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    // the words grow the box upward, between buttons that stay put, up to its max height (CSS), then scroll inside.
    // Measuring at auto height loses where it was scrolled to: it scrolls back, then the line you type comes into full
    // view, padding and all (the browser alone stops short, under the fade)
    const top = el.scrollTop
    // measured at auto height, which is one line: what holds it keeps its height meanwhile, or the chat above would
    // grow for a moment, pull its newest message up out of view and let go of the bottom
    const hold = el.parentElement!
    hold.style.height = `${hold.offsetHeight}px`
    el.style.height = 'auto'
    // once it scrolls, it holds whole lines between its paddings, so at the end the line above shows only in the top
    // padding, where it fades: no line looks cut, and none under the fades is one you can read
    const cs = getComputedStyle(el)
    const [max, lh, pads] = [parseFloat(cs.maxHeight), parseFloat(cs.lineHeight), parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)]
    el.style.height = `${el.scrollHeight > max && lh ? pads + Math.floor((max - pads) / lh) * lh : el.scrollHeight}px`
    hold.style.height = ''
    el.scrollTop = top
    if (document.activeElement === el) reveal(el)
    fades(el)
    syncMirror(el)
    // and again when the box comes back after talking to type or a call: it is a new textarea then
  }, [text, width, room, !!live])
  const send = () => {
    const value = getDraft(chatKey) ?? ''
    // a task agent picked for what is asked goes with it, and its label comes out of the words: the pair rides as the
    // structured pick, never as text. A pick the chat no longer offers (its space turned Autopilot meanwhile) still goes,
    // so Send says why instead of quietly asking for a task on the default.
    const chosen = mention && inWords(value, mention) ? mention : undefined
    const said = sentWords(value, chosen)
    const t = said.text
    // the files this draft holds now, not as they were when the button was drawn
    const current = getState().ui.files[chatKey] ?? noFiles
    // nothing goes while one of them is still on its way, being finished, or failed and not taken out
    if (current.some((f) => f.state !== 'ready')) return
    if (!t && !current.length) return
    // a file alone asks for nothing, and a slash command goes into the CLI as it is: neither carries a pick, and no
    // model's label goes into a command
    const pick = t && !t.startsWith('/') ? chosen : undefined
    setAt(null)
    const reply = getState().ui.reply[chatKey]
    seen.current = ''
    setText('')
    setUI((u) => {
      const { [chatKey]: _, ...replies } = u.reply
      // the + menu goes too (on a desktop Enter can send with it open)
      return { files: { ...u.files, [chatKey]: [] }, reply: replies, plus: u.plus === chatKey ? null : u.plus }
    })
    if (chosen) dropMention(chatKey)
    const out: Outgoing = {
      cid: newCid(),
      chat: chatKey,
      text: t,
      target: pick ? { agent: pick.pick.agent, ...(pick.pick.model ? { model: pick.pick.model } : {}) } : undefined,
      mention: pick ? said.mention : undefined,
      // every one of them is ready, so every one of them has where it is kept
      files: current.flatMap((f) => (f.path ? [{ name: f.name, path: f.path }] : [])),
      reply,
      at: Date.now(),
      state: 'sending',
      prior: priorOf(getState().chats[chatKey]),
    }
    setOutbox((all) => [...all, out])
    deliver(out)
  }
  /** follows what the caret types: opens on an @, narrows with the query after it, closes when it leaves it. The same
   *  token keeps its highlight: moving the caret with the arrow keys is a selection move, not another query */
  const follow = (value: string, caret: number) => {
    const token = offers ? mentionAt(value, caret) : null
    if (!token) return setAt(null)
    setAt((m) => {
      const same = !!m && m.start === token.start && m.q === token.q
      return { open: m?.open ?? Date.now(), start: token.start, end: token.end, q: token.q, cur: same ? m.cur : 0, moved: same ? m.moved : false }
    })
  }
  /** the typed @ and its query become the pair's '@label' in the words, inline where they were typed; an earlier pick's
   *  label comes out first, so one message holds one mention. The caret sits just after it, and nothing is started */
  const pick = (c: TaskAgentChoice) => {
    const value = getDraft(chatKey) ?? ''
    const caret = ref.current?.selectionStart ?? value.length
    const start = at?.start ?? value.length
    const end = Math.max(at?.end ?? caret, caret)
    const was = getState().ui.mention[chatKey]
    const former = was && inWords(value, was) ? { start: was.start, length: tokenOf(was.pick.label).length } : undefined
    const placed = placePick(value, { start, end }, c.label, former)
    setAt(null)
    // the words this screen wrote itself: the change it makes is the label going in, not one to read a second time
    seen.current = placed.text
    setText(placed.text)
    setUI((u) => ({ mention: { ...u.mention, [chatKey]: { pick: c, start: placed.start } } }))
    const after = placed.start + tokenOf(c.label).length
    requestAnimationFrame(() => {
      const box = ref.current
      if (!box) return
      box.focus()
      box.setSelectionRange(after, after)
    })
  }
  /** a picked label is one thing: its words become its @, the pair goes, the caret sits after the @ and the pairs are
   *  offered again */
  const unlabel = (was: Picked, value: string) => {
    const next = value.slice(0, was.start) + '@' + value.slice(was.start + tokenOf(was.pick.label).length)
    dropMention(chatKey)
    seen.current = next
    setText(next)
    follow(next, was.start + 1)
    requestAnimationFrame(() => ref.current?.setSelectionRange(was.start + 1, was.start + 1))
  }
  /** Backspace just after a picked label, as a desktop's keydown says it: the caret sits at its end and nothing is
   *  selected */
  const unlabelled = () => {
    const box = ref.current
    const was = getState().ui.mention[chatKey]
    if (!box || !was || !inWords(box.value, was)) return false
    const end = was.start + tokenOf(was.pick.label).length
    if (box.selectionStart !== end || box.selectionEnd !== end) return false
    unlabel(was, box.value)
    return true
  }
  /** the same Backspace as a phone's keyboard leaves it: its last letter gone from the words and nothing else changed,
   *  which is the one deletion inside the label that stands for taking the whole of it (a keyboard's keydown is often
   *  unnamed on a phone, so this is where it lands) */
  const tookLastLetter = (was: Picked, before: string, after: string) => {
    const end = was.start + tokenOf(was.pick.label).length
    return after === before.slice(0, end - 1) + before.slice(end)
  }
  /** the words drawn over the box follow its own scrolling, and give up as much of their width as its scrollbar takes:
   *  they are the same words, one over the other, wrapped as it wraps them */
  const syncMirror = (el: HTMLTextAreaElement) => {
    const m = mirror.current
    if (!m) return
    const gutter = `${el.offsetWidth - el.clientWidth}px`
    if (m.style.paddingRight !== gutter) m.style.paddingRight = gutter
    if (m.scrollTop !== el.scrollTop) m.scrollTop = el.scrollTop
  }
  return (
    // what goes with the box (send, +, a file's x, its menu) leaves the box the focus: a phone's keyboard stays up
    <div data-kb data-keep-box className={clsx('mx-auto w-full max-w-read shrink-0 px-4 pt-2', keyboard && device === 'phone' ? 'pb-1.5' : 'pb-4')}>
      {registry.composerAbove.map(({ View }, i) => (
        <View key={i} chatKey={chatKey} cli={cli} />
      ))}
      {/* what @ offers here: the task agents of this space's machine, from its own catalog; a pick never starts one */}
      {at && offers ? <MentionList chatKey={chatKey} found={found} cur={cur} picked={mention} onPick={pick} onHover={(i) => setAt((m) => (m && m.cur !== i ? { ...m, cur: i } : m))} /> : null}
      {/* what it runs on now, beside the box: always visible, and the one place its model changes */}
      <ModelBar chatKey={chatKey} />
      {/* a pill: the corners are half its one-line height, so one line has round ends; taller, the buttons keep their
          size and spot in the bottom corners, with the same curve around them (like iMessage) */}
      <div
        data-composer
        // a tap on the box opens it, in the tap's own gesture (which is the only thing a phone opens its keyboard for):
        // the box's padding and the edge around the words focus nothing by themselves, and a phone can drop the focus
        // the tap would have made by itself (a press it held, a page it scrolled, a redraw under the finger), so the
        // tap makes that focus itself, here, at once. A control of its own keeps what its tap does: a button, a menu
        // row, a card's field, and the reply line over the words (it jumps to the message it quotes)
        onClick={(e) => {
          if ((e.target as HTMLElement).closest('button, a, label, input, select, [role=button], [role=menuitem], [contenteditable=true]')) return
          if (ref.current && document.activeElement !== ref.current) ref.current.focus()
        }}
        className="round-box bg-bg p-1.5 shadow-box has-[textarea:focus]:shadow-box-focus"
      >
        {/* what it replies to: one quiet line inside the box, over the words (like WhatsApp and Telegram) */}
        <ReplyStrip chatKey={chatKey} />
        <div data-btns className={live ? 'flex items-center gap-1' : 'grid grid-cols-[auto_minmax(0,1fr)_auto] items-end gap-1'}>
          {live ? (
            <live.View chatKey={chatKey} />
          ) : (
            <>
              {registry.composerPlus ? (
                <IconButton
                  label="Attach files and more"
                  className={roundBtn}
                  pressed={plus}
                  onClick={() => setUI({ plus: plus ? null : chatKey })}
                >
                  <PlusIcon className={ic} />
                </IconButton>
              ) : null}
              <div
                className={clsx(
                  'relative col-start-2 flex min-w-0 self-stretch',
                  // the words fade at an edge with more of them past it (fades() marks the ends on the box itself, which
                  // inherits these): the mask is over both what it draws and what is drawn over it
                  '[--fade-down:0px] [--fade-up:0px] [mask-image:linear-gradient(transparent,#000_var(--fade-up),#000_calc(100%-var(--fade-down)),transparent)]',
                  '[&:has([data-more-up])]:[--fade-up:7px] [&:has([data-more-down])]:[--fade-down:7px] phone:[&:has([data-more-up])]:[--fade-up:10px] phone:[&:has([data-more-down])]:[--fade-down:10px]',
                )}
              >
                {/* the box's own space and place: the words drawn over it make one box with it, exactly (a flex row,
                    so an inline-block box adds no baseline gap below it) */}
                <div className="relative flex min-w-0 flex-1 self-center">
                  {/* a picked task agent reads as one thing in the words: the same text drawn over the box's own (which
                      stays transparent while a pick is in it), its label in the accent. Only colour and wash change: no
                      padding, no weight, so the caret sits where the words read and they wrap as they did */}
                  {mention ? (
                    <div
                      ref={mirror}
                      aria-hidden="true"
                      data-mention-mirror
                      className={clsx(
                        'pointer-events-none absolute inset-0 select-none overflow-hidden whitespace-pre-wrap break-words py-[7px] pl-1.5 text-fg phone:py-2.5',
                        !registry.composerPlus && 'pl-3',
                      )}
                    >
                      {text.slice(0, mention.start)}
                      <span data-mention-inline className={mentionInk}>{tokenOf(mention.pick.label)}</span>
                      {text.slice(mention.start + tokenOf(mention.pick.label).length)}
                    </div>
                  ) : null}
                  <textarea
                    ref={ref}
                    name="message"
                    data-chat={chatKey}
                    data-kept
                    data-quiet
                    aria-label={placeholder}
                    role={at ? 'combobox' : undefined}
                    aria-expanded={at ? true : undefined}
                    aria-controls={at ? `mention-${chatKey}` : undefined}
                    aria-activedescendant={at && cur >= 0 ? `mention-${chatKey}-${cur}` : undefined}
                    aria-autocomplete={at ? 'list' : undefined}
                    rows={1}
                    value={text}
                    placeholder=""
                    onChange={(e) => {
                      const next = e.target.value
                      const before = getDraft(chatKey) ?? ''
                      const was = getState().ui.mention[chatKey]
                      // the key that made the change, when the box heard one: Delete or a cut takes that letter only
                      const key = keyed.current
                      keyed.current = null
                      const said = announced.current
                      announced.current = null
                      // an edit that leaves the very same words (the label pasted over itself) still says it replaced it
                      if (was && inWords(before, was) && (before !== next || said)) {
                        // Backspace right after the label, from a phone as from a keyboard: the whole label goes, its @ stays.
                        // It is the caret sitting at the label's end before the change (not a selection over a letter of it),
                        // and where the box says which key it was, that too: Delete over the same letter is a one-letter edit
                        const end = was.start + tokenOf(was.pick.label).length
                        const atEnd = sel.current === null || (sel.current[0] === end && sel.current[1] === end)
                        const back = said ? atEnd && said.input === 'deleteContentBackward' && said.from === end - 1 && said.to === end : atEnd && key !== 'Delete' && tookLastLetter(was, before, next)
                        if (back) {
                          unlabel(was, before)
                          return
                        }
                        // otherwise the label moves with the words before it, and an edit or a selection over any of it takes
                        // the pair away with it, so no stale pair is left beside words that no longer show it
                        const moved = afterEdit(before, next, was.start, tokenOf(was.pick.label).length, said ?? undefined, e.target.selectionStart ?? undefined)
                        if (moved === null || !next.startsWith(tokenOf(was.pick.label), moved)) dropMention(chatKey)
                        else if (moved !== was.start) setUI((u) => ({ mention: { ...u.mention, [chatKey]: { ...was, start: moved } } }))
                      }
                      seen.current = next
                      setText(next)
                      follow(next, e.target.selectionStart ?? next.length)
                    }}
                    onPaste={(e) => {
                      // a screenshot or a copied file attaches, as + does; text pastes as text
                      const list = pasted(e.clipboardData)
                      if (!list.length) return
                      e.preventDefault()
                      attach(chatKey, list)
                    }}
                    onScroll={(e) => {
                      fades(e.currentTarget)
                      syncMirror(e.currentTarget)
                    }}
                    // the caret moved (an arrow key, a tap, a letter typed, after which a phone scrolls to the caret
                    // itself, short of the padding): its line comes into full view
                    onSelect={(e) => {
                      sel.current = [e.currentTarget.selectionStart, e.currentTarget.selectionEnd]
                      reveal(e.currentTarget)
                      fades(e.currentTarget)
                      syncMirror(e.currentTarget)
                      // typing follows the @ it is in, and a caret moved out of it leaves the picker
                      if (at) follow(getDraft(chatKey) ?? '', e.currentTarget.selectionStart)
                    }}
                    onFocus={() => setUI({ focus: chatKey })}
                    onBlur={() => {
                      // the picker goes with the keyboard (a tap on one of its rows never blurs the box)
                      setAt(null)
                      if (getState().ui.focus === chatKey) setUI({ focus: null })
                    }}
                    onKeyDown={(e) => {
                      keyed.current = e.key
                      // Backspace just after a picked label takes the whole label, never one letter of it
                      if (e.key === 'Backspace' && unlabelled()) {
                        e.preventDefault()
                        return
                      }
                      if (at) {
                        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                          e.preventDefault()
                          if (found.length) setAt((m) => (m ? { ...m, moved: true, cur: (Math.min(m.cur, found.length - 1) + (e.key === 'ArrowDown' ? 1 : found.length - 1)) % found.length } : m))
                          return
                        }
                        // a tap on a row, Tab on the one highlighted, or Enter once the arrows moved it: the pair is picked,
                        // never launched. Enter with nothing moved sends the words as they are, so a typed or pasted @word
                        // stays ordinary chat; Shift+Enter is a newline and picks nothing; every other key types on.
                        const tab = e.key === 'Tab' && !e.shiftKey
                        const goes = tab || (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing)
                        const picks = goes && cur >= 0 && (tab || at.moved)
                        if (picks) {
                          e.preventDefault()
                          pick(found[cur])
                          return
                        }
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          setAt(null)
                          return
                        }
                      }
                      if (e.key === 'Enter' && !e.shiftKey && device === 'desktop' && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        send()
                      }
                      if (e.key === 'Escape') {
                        e.preventDefault()
                        // a reply is dropped first, then the box lets go
                        if (getState().ui.reply[chatKey]) return cancelReply(chatKey)
                        ref.current?.blur()
                        setUI({ focus: null })
                      }
                    }}
                    className={clsx(
                      // at most 8 lines (less with a phone's keyboard up): past that it scrolls inside, an edge with more
                      // words past it fading out over its padding, so no line looks cut and every whole line stays crisp
                      // (the one you type too), the scrollbar only while it moves
                      'max-h-[min(calc(8lh+0.875rem),calc(var(--app-h,100dvh)*0.32))] min-h-[34px] w-full flex-1 resize-none self-center overflow-y-auto overscroll-y-contain bg-transparent py-[7px] pl-1.5 outline-none phone:max-h-[min(calc(8lh+1.25rem),calc(var(--app-h,100dvh)*0.32))] phone:min-h-11 phone:py-2.5',
                      mention ? 'text-transparent caret-fg' : 'text-fg',
                      !registry.composerPlus && 'pl-3',
                      text ? 'whitespace-pre-wrap' : 'whitespace-nowrap',
                  )}
                  />
                </div>
                {!text ? (
                  <span
                    aria-hidden="true"
                    className={clsx('pointer-events-none absolute inset-y-0 right-0 flex items-center text-fg3', registry.composerPlus ? 'left-1.5' : 'left-3')}
                  >
                    <span className="truncate">{placeholder}</span>
                  </span>
                ) : null}
              </div>
              <div data-btns className="col-start-3 flex items-center gap-1">
                {Mic ? <Mic chatKey={chatKey} /> : null}
                {held.any ? (
                  // a file in this draft isn't ready: nothing to press, and why, for the tile that says so
                  <button
                    type="button"
                    disabled
                    aria-label="Send, waiting for attachments"
                    aria-describedby={waitId(chatKey)}
                    className="relative grid size-[34px] shrink-0 cursor-not-allowed place-items-center rounded-full bg-fg/35 text-bg phone:size-11"
                  >
                    <UpIcon className={ic} />
                  </button>
                ) : text.trim() || files.length || !Idle ? (
                  <button
                    type="button"
                    aria-label="Send"
                    onClick={() => {
                      // a light tap from the phone as it goes, like ChatGPT's
                      if (matchMedia('(pointer: coarse)').matches) buzz()
                      send()
                    }}
                    className="press-dim relative grid size-[34px] shrink-0 place-items-center rounded-full bg-fg text-bg after:absolute after:-inset-1.5 phone:size-11"
                  >
                    <UpIcon className={ic} />
                  </button>
                ) : (
                  <Idle chatKey={chatKey} />
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

const noFiles: Attachment[] = []

/** mark which ends of the message box have more words past them, for its fades */
function fades(el: HTMLElement) {
  // only words past the padding count: a box a few px short of its end (a phone showing the caret) has none below
  const cs = getComputedStyle(el)
  el.toggleAttribute('data-more-up', el.scrollTop > parseFloat(cs.paddingTop) + 1)
  el.toggleAttribute('data-more-down', el.scrollTop + el.clientHeight < el.scrollHeight - parseFloat(cs.paddingBottom) - 1)
}

/** the line with the caret in full view in the message box, with the padding round it, so no fade is on it */
function reveal(el: HTMLTextAreaElement) {
  if (el.scrollHeight <= el.clientHeight || el.selectionStart !== el.selectionEnd) return
  const cs = getComputedStyle(el)
  const [pt, pb, pl, pr, lh] = [cs.paddingTop, cs.paddingBottom, cs.paddingLeft, cs.paddingRight, cs.lineHeight].map(parseFloat)
  if (!lh) return
  // which line the caret is on: the words up to it, wrapped as the box wraps them, in a copy nobody sees
  const copy = document.createElement('div')
  const props = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'wordSpacing', 'lineHeight', 'tabSize', 'textIndent', 'textTransform', 'whiteSpace', 'overflowWrap', 'wordBreak'] as const
  for (const k of props) copy.style[k] = cs[k]
  Object.assign(copy.style, { position: 'absolute', top: '0', left: '-9999px', visibility: 'hidden', width: `${el.clientWidth - pl - pr}px` })
  copy.textContent = el.value.slice(0, el.selectionEnd)
  const caret = copy.appendChild(document.createElement('span'))
  caret.textContent = '\u200b'
  document.body.appendChild(copy)
  const line = Math.floor(caret.offsetTop / lh)
  copy.remove()
  const top = line * lh
  const bottom = pt + (line + 1) * lh + pb
  if (top < el.scrollTop) el.scrollTop = top
  else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight
}

/** in the message box while it replies, over the words: "Replying to" whom and the start of it on one line, with a
    small x to drop it; a tap on the line shows the message. It starts in line with the + under it, the x over send */
function ReplyStrip({ chatKey }: { chatKey: string }) {
  const q = useUI((u) => u.reply[chatKey])
  const snap = useSnap()
  if (!q) return null
  const name = q.who === 'you' ? 'You' : snap ? chatName(snap, chatKey) : 'Agent'
  return (
    <div data-reply-strip className="flex h-7 items-center gap-2 pr-0.75 pl-2.25 text-[0.8125rem] phone:h-8 phone:pr-2 phone:pl-3.5 phone:text-[0.875rem]">
      <div {...jumps(chatKey, q, `Replying to ${name}`)} className="min-w-0 flex-1 cursor-pointer truncate text-fg2">
        {/* a long name gives way, so some of the words always show */}
        Replying to <span className="inline-block max-w-[45%] truncate align-top font-medium text-fg">{name}</span>{' '}
        {q.file ? <FileIcon className="mr-1 inline size-3.5 align-[-2px]" /> : null}
        {q.artifact ? <PageIcon className="mr-1 inline size-3.5 align-[-2px]" /> : null}
        {q.text}
      </div>
      {/* taking the reply away keeps the keyboard up */}
      <button
        type="button"
        aria-label="Cancel reply"
        onPointerDown={(e) => e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => cancelReply(chatKey)}
        className="hit grid size-7 shrink-0 place-items-center rounded-full text-fg3 hover:bg-hover hover:text-fg2"
      >
        <XIcon className={ic} />
      </button>
    </div>
  )
}

/** the line that says why Send waits while a file in this draft isn't ready: the button names it in its description */
const waitId = (chatKey: string) => `attach-wait-${chatKey}`

/** in a few words, what Send is waiting for in this draft */
function waitWords({ uploading, finishing, failed }: ReturnType<typeof waiting>) {
  const words = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`
  const on = uploading + finishing
  if (failed && on) return `${words(on)} still going, ${failed} failed — Send waits`
  if (failed) return `${words(failed)} failed — Retry or remove ${failed === 1 ? 'it' : 'them'} to send`
  // the bytes are all sent: the server is still saying where it keeps it
  if (finishing && !uploading) return `Finishing ${words(finishing)} — Send waits`
  return `Uploading ${words(on)} — Send waits until ${on === 1 ? 'it is' : 'they are'} ready`
}

/** files waiting in the message box, in a row that scrolls sideways, each in the order it was picked: a picture as a
 *  thumbnail you can open full screen once it is ready, anything else as a small tile. While a file is on its way its
 *  tile shows how far it got, Finishing, or why it failed; each has a round x to take it out (which cuts it off) */
function Attachments({ chatKey }: { chatKey: string }) {
  const files = useUI((u) => u.files[chatKey]) ?? noFiles
  const row = useRef<HTMLDivElement>(null)
  const count = useRef(files.length)
  // a file just added scrolls into view at the end of the row
  useLayoutEffect(() => {
    const el = row.current
    if (el && files.length > count.current) el.scrollLeft = el.scrollWidth
    count.current = files.length
  }, [files.length])
  useEffect(() => {
    // a mouse wheel scrolls the row sideways, since it has no scrollbar to grab
    const el = row.current
    if (!el) return
    const wheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) >= Math.abs(e.deltaY) || el.scrollWidth <= el.clientWidth) return
      e.preventDefault()
      el.scrollLeft += e.deltaY
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [files.length > 0])
  if (!files.length) return null
  const held = waiting(files)
  return (
    <>
      <div
        ref={row}
        role="list"
        aria-label="Attached files"
        className="-mx-4 mb-1 flex gap-2 overflow-x-auto overscroll-x-contain px-4 motion-safe:scroll-smooth [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {files.map((f) => (
          <Pending key={f.id} f={f} chatKey={chatKey} onRemove={() => removeAttachment(chatKey, f.id)} onRetry={() => retryUpload(chatKey, f.id)} />
        ))}
      </div>
      {/* the line that says why Send waits; it keeps its place once every tile is ready, so nothing under it moves when
          the last file gets there (the tiles keep theirs as bytes land) */}
      <div
        id={waitId(chatKey)}
        role="status"
        data-attachment-wait
        className="mb-2 flex h-[1.125rem] items-center text-[0.75rem] leading-none text-fg2 phone:h-[1.1875rem] phone:text-[0.8125rem]"
      >
        {held.any ? waitWords(held) : null}
      </div>
    </>
  )
}

/** a progress ring: the share of the file's bytes that went, as the browser counted them (never all of them: being
 *  ready is the server's answer) */
const RING = 2 * Math.PI * 13

/** a file's bytes: a ring with the share inside when the browser counts them, a turning ring when it can't (and, where
 *  there is no line of words under it, what it is doing) */
function Progress({ f, name, words }: { f: Attachment; name: string; words?: boolean }) {
  const percent = percentOf(f)
  if (percent !== null)
    return (
      <div
        role="progressbar"
        aria-label={`Uploading ${name}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={`${percent}%`}
        className="relative grid size-8 place-items-center"
      >
        <svg viewBox="0 0 32 32" aria-hidden="true" className="absolute inset-0 size-8 -rotate-90">
          <circle cx="16" cy="16" r="13" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2.5" />
          <circle cx="16" cy="16" r="13" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeDasharray={RING} strokeDashoffset={RING * (1 - percent / 100)} />
        </svg>
        <span className="relative text-[0.5625rem] font-medium tabular-nums">{percent}%</span>
      </div>
    )
  return (
    // nothing to count: the browser can't say how many bytes there are (or the file is the server's, being finished)
    <div role="progressbar" aria-label={f.state === 'finishing' ? `Finishing ${name}` : `Uploading ${name}`} className="grid place-items-center gap-1">
      <svg viewBox="0 0 24 24" aria-hidden="true" className="size-6 motion-safe:animate-spin">
        <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2.5" />
        <path d="M12 3a9 9 0 0 1 9 9" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
      </svg>
      {words ? <span className="text-[0.5625rem] leading-none">{f.state === 'finishing' ? 'Finishing' : 'Uploading'}</span> : null}
    </div>
  )
}

/** the same file again, in its place: nothing of the failed attempt rides with it, and the box keeps the keyboard */
function RetryFile({ f, onRetry, className, children }: { f: Attachment; onRetry: () => void; className: string; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={`Retry ${f.name}`}
      title={f.error ? `Retry ${f.name}: ${f.error}` : `Retry ${f.name}`}
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onRetry}
      className={className}
    >
      {children}
    </button>
  )
}

function Pending({ f, chatKey, onRemove, onRetry }: { f: Attachment; chatKey: string; onRemove: () => void; onRetry: () => void }) {
  const [broken, setBroken] = useState(false)
  const path = f.path
  const ready = f.state === 'ready' && !!path
  const square = isImage(f.name)
  const picture = ready && !!path && square && !broken
  const ext = extOf(f.name)
  return (
    // its box is the same size from the pick to the ready tile, so the row never jumps as bytes land
    <div role="listitem" data-attachment-state={f.state} className="relative h-16 shrink-0 phone:h-[72px]">
      {picture ? (
        <button
          type="button"
          aria-label={`Open ${f.name}`}
          onClick={() => {
            // full screen, the keyboard goes down (the box keeps it for its other buttons)
            blurBox()
            setUI({ photo: { chat: chatKey, file: { name: f.name, path } } })
          }}
          className="relative block size-16 overflow-hidden rounded-box bg-bubble after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:shadow-[inset_0_0_0_1px_var(--line)] phone:size-[72px]"
        >
          <img src={fileUrl(chatKey, path)} alt={f.name} draggable={false} onError={() => setBroken(true)} className="size-full object-cover" />
        </button>
      ) : square ? (
        // a picture on its way, or one this browser can't decode: its own square, the same as the thumbnail that takes
        // its place, so the row never shifts as bytes land
        <div
          {...(ready
            ? { role: 'img', 'aria-label': `${f.name}, it can't be shown here`, title: `${f.name} (it can't be shown here)` }
            : { 'aria-hidden': true })}
          className="grid size-16 place-items-center rounded-box bg-bubble text-fg3 phone:size-[72px]"
        >
          <PhotoIcon className="size-5" />
        </div>
      ) : (
        <div
          title={f.name}
          className={clsx(
            'flex h-full w-[184px] items-center gap-2.5 rounded-box bg-bubble pr-8 pl-2.5 phone:w-[200px]',
            // a failed file is ringed in red, like the message that doesn't go
            f.state === 'failed' && 'after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:shadow-[inset_0_0_0_1.5px_var(--need)]',
          )}
        >
          <span className={clsx('grid size-10 shrink-0 place-items-center rounded-[calc(var(--box-radius)-var(--spacing)*2.5)] bg-bg', f.state === 'failed' ? 'text-need' : 'text-fg2')}>
            {f.state === 'failed' ? <AlertIcon className={ic} /> : ready ? <FileIcon className={ic} /> : <Progress f={f} name={f.name} />}
          </span>
          <span className="min-w-0">
            <span className="block truncate text-[0.8125rem] phone:text-[0.9375rem]">{f.name}</span>
            <span className="block truncate text-[0.75rem] text-fg2 phone:text-[0.8125rem]">
              {f.state === 'failed' ? (
                <>
                  <span className="text-need">Failed</span> ·{' '}
                  <RetryFile f={f} onRetry={onRetry} className="font-medium text-need hover:underline">
                    Retry
                  </RetryFile>
                </>
              ) : f.state === 'ready' ? (
                ext ? `${ext.toUpperCase()} file` : 'File'
              ) : f.state === 'finishing' ? (
                'Finishing…'
              ) : (
                'Uploading…'
              )}
            </span>
          </span>
        </div>
      )}
      {square && !ready ? (
        <div
          className={clsx(
            'absolute inset-0 flex flex-col items-center justify-center rounded-box',
            f.state === 'failed'
              ? 'bg-black/50 after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:shadow-[inset_0_0_0_1.5px_var(--need)]'
              : 'pointer-events-none bg-black/45 text-white',
          )}
        >
          {f.state === 'failed' ? (
            <RetryFile f={f} onRetry={onRetry} className="flex items-center gap-1 rounded-full bg-white/95 px-1.5 py-0.5 text-[0.6875rem] font-medium text-black shadow hover:bg-white">
              <ReloadIcon className="size-3.5" /> Retry
            </RetryFile>
          ) : (
            <Progress f={f} name={f.name} words />
          )}
        </div>
      ) : null}
      {/* dark and ringed, so it shows on any picture in light and dark; taking a file out keeps the keyboard up */}
      <button
        type="button"
        aria-label={`Remove ${f.name}`}
        onPointerDown={(e) => e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onRemove}
        className="absolute top-1 right-1 grid size-[22px] place-items-center rounded-full bg-black/60 after:absolute after:-inset-1 after:rounded-full text-white shadow-[0_0_0_1.5px_rgb(255_255_255/0.85)] backdrop-blur-sm hover:bg-black/75"
      >
        <XIcon className="size-3.5" />
      </button>
    </div>
  )
}

/** the + menu, and the device's file pickers it opens: they stay once the menu has closed, to hear what was picked */
function PlusMenu({ chatKey }: { chatKey: string }) {
  const open = useUI((u) => u.plus === chatKey)
  const file = useRef<HTMLInputElement>(null)
  const photo = useRef<HTMLInputElement>(null)
  const upload = (e: ChangeEvent<HTMLInputElement>) => {
    attach(chatKey, Array.from(e.target.files ?? []))
    e.target.value = ''
  }
  return (
    <>
      <input ref={file} type="file" name="file" data-chat={chatKey} multiple hidden onChange={upload} />
      <input ref={photo} type="file" name="photo" accept="image/*" capture="environment" hidden onChange={upload} />
      {open ? <PlusOpen chatKey={chatKey} file={file} photo={photo} /> : null}
    </>
  )
}

/** The + menu: attachments close it; plugin settings can stay open. Launch controls open the restart sheet. */
function PlusOpen({ chatKey, file, photo }: { chatKey: string; file: RefObject<HTMLInputElement | null>; photo: RefObject<HTMLInputElement | null> }) {
  const phone = useUI((u) => u.device === 'phone')
  const snap = useSnap()
  const close = () => setUI({ plus: null })
  const screenshot = async () => {
    close()
    if (phone) return photo.current?.click()
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true })
      const track = stream.getVideoTracks()[0]
      const video = document.createElement('video')
      video.srcObject = stream
      await video.play()
      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      canvas.getContext('2d')!.drawImage(video, 0, 0)
      track.stop()
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'))
      if (!blob) return
      attach(chatKey, [named(new File([blob], '', { type: 'image/png' }), new Date())])
    } catch {
      /* cancelled */
    }
  }
  const cli = useChat(chatKey)?.cli ?? 'Agent'
  const settings = snap ? registry.composerSettings.filter((x) => x.when(snap, chatKey)) : []
  return (
    <Menu label="Attach files and more" tabs onClose={close} className="mb-2 w-fit max-w-full origin-bottom-left">
      <MenuItem
        icon={<FileIcon className={ic} />}
        onClick={() => {
          close()
          file.current?.click()
        }}
      >
        File or photo
      </MenuItem>
      <MenuItem icon={<CameraIcon className={ic} />} onClick={screenshot}>
        {phone ? 'Take a photo' : 'Screenshot'}
      </MenuItem>
      <MenuSeparator />
      <AgentControls chatKey={chatKey} cli={cli} />
      {settings.map(({ View }, i) => (
        <View key={i} chatKey={chatKey} />
      ))}
    </Menu>
  )
}

/** Talk to type: the box records what you say, then it lands in the box to edit */
let dictation: Dictation | null = null

export function toggleDictation(chatKey: string) {
  const ui = getState().ui
  if (ui.dict === chatKey) return finishDictation()
  // a call has the microphone and the box: talk to type waits until it ends
  if (ui.call) return
  if (ui.dict) cancelDictation()
  // the words go where you were typing (in place of what you had selected), or else at the end
  const box = boxOf(chatKey)
  const at = box && document.activeElement === box ? [box.selectionStart, box.selectionEnd] : null
  // the box records instead of taking typing, so the keyboard goes down
  ;(document.activeElement as HTMLElement | null)?.blur?.()
  setUI({ dict: chatKey, dictStarted: Date.now(), dictDone: false, focus: null, plus: null })
  dictation = dictate((said) => {
    dictation = null
    if (getState().ui.dict !== chatKey) return
    const now = getDraft(chatKey) ?? ''
    const [from, to] = at && at[1] <= now.length ? at : [now.length, now.length]
    const before = now.slice(0, from)
    const after = now.slice(to)
    let caret = to
    if (said) {
      const words = (before && !/\s$/.test(before) ? ' ' : '') + said
      setDraft(chatKey, before + words + (after && !/^\s/.test(after) ? ' ' : '') + after)
      caret = before.length + words.length
    }
    setUI({ dict: null, dictDone: false })
    // the box comes back as a new textarea: the cursor goes into it right after the words, its line in view
    let tries = 10
    const back = () => {
      const el = boxOf(chatKey)
      if (!el) return --tries && requestAnimationFrame(back)
      el.focus()
      el.setSelectionRange(caret, caret)
    }
    requestAnimationFrame(back)
  })
}

function boxOf(chatKey: string) {
  return document.querySelector<HTMLTextAreaElement>(`textarea[data-chat="${CSS.escape(chatKey)}"]`)
}

export function finishDictation() {
  setUI({ dictDone: true })
  dictation?.finish()
}

export function cancelDictation() {
  const d = dictation
  dictation = null
  setUI({ dict: null, dictDone: false })
  d?.cancel()
}

function Mic({ chatKey }: { chatKey: string }) {
  const on = useUI((u) => u.dict === chatKey)
  if (!canDictate()) return null
  return (
    <IconButton label="Talk to type" className={roundBtn} pressed={on} onClick={() => toggleDictation(chatKey)}>
      <MicIcon className={ic} />
    </IconButton>
  )
}

/** While you talk to type the box records: Cancel, a red dot and the time, the live wave of your voice, Done */
export function DictationBox() {
  const ui = useUI()
  const t = useElapsed(ui.dictStarted)
  return (
    <>
      <IconButton label="Cancel" className={roundBtn} onClick={cancelDictation}>
        <XIcon className={ic} />
      </IconButton>
      <p className="flex shrink-0 items-center gap-2 pr-1 pl-2 text-[0.8125rem] text-fg2 tabular-nums phone:text-[0.9375rem]">
        <span aria-hidden="true" className="size-2 rounded-full bg-need motion-safe:animate-pulse" />
        <span role="status" className="sr-only">
          {ui.dictDone ? 'Putting it in the box' : 'Recording'}
        </span>
        {t}
      </p>
      <LiveWave sample={dictSample} label="Your voice" className="mr-1.5 flex-1" />
      <button
        type="button"
        aria-label="Done: put it in the box"
        disabled={ui.dictDone}
        onClick={() => finishDictation()}
        className={clsx('press-dim relative grid size-[34px] shrink-0 place-items-center rounded-full bg-fg text-bg after:absolute after:-inset-1.5 phone:size-11', dimmed)}
      >
        <CheckIcon className={ic} />
      </button>
    </>
  )
}

/** the first of the agent's messages that came in while you read further up: the New line goes before it */
const NewAt = createContext<string | null>(null)

/** how far up (px) counts as reading back: the chat stops following new replies, and the jump to the latest shows */
const AWAY = 80
/** how long a jump to a message may glide (a slow phone takes its time) */
const JUMP_GLIDE = 2000

/** how far (px) a finger moves before its way is known: sideways (a reply, the drawer) or up and down (a scroll) */
const SLOP = 24

/** the message box has the focus (a phone's keyboard is up for it) */
const boxFocused = () => !!document.activeElement?.matches('textarea[name=message]')

function blurBox() {
  if (boxFocused()) (document.activeElement as HTMLElement).blur()
}

/** a tap on what goes with the message box (inside data-keep-box: send, +, a file's x, a reaction) leaves the box the
 *  focus, so a phone's keyboard stays up, as in iMessage and Slack; a text field there still takes it */
function keepBox(e: Event) {
  const t = e.target as HTMLElement
  if (boxFocused() && t.closest?.('[data-keep-box]') && !t.closest('input, textarea, select, [contenteditable=true]')) e.preventDefault()
}

/** a chat opens at its newest message and follows new ones (pages growing too) while you are at the bottom. Scrolled
    up, a round arrow jumps back down, counting the replies that came in meanwhile, and a New line marks where they
    begin (like WhatsApp and Slack); what you send clears it. */
/** how far up from the newest message a chat was read, kept across a reload for a new build (the tab's own storage) */
function scrollKeep(chatKey: string, left: number) {
  try {
    sessionStorage.setItem(`shepherdr.scroll.${chatKey}`, String(Math.round(left)))
  } catch {
    /* private window: it opens at the newest message */
  }
}

function scrollKept(chatKey: string): number | null {
  try {
    const v = sessionStorage.getItem(`shepherdr.scroll.${chatKey}`)
    sessionStorage.removeItem(`shepherdr.scroll.${chatKey}`)
    return v ? Number(v) : null
  } catch {
    return null
  }
}

function StickToBottom({ chatKey, children }: { chatKey: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  /** until when a jump to a message (a quote's, an alert's link) is still gliding to it */
  const jumping = useRef(0)
  const [away, setAway] = useState(false)
  const [newAt, setNewAt] = useState<string | null>(null)
  // the agent's messages, and how many of them you had seen at the bottom
  const replies = useStore((s) => (s.chats[chatKey]?.messages ?? []).filter((m) => m.who === 'agent' && !m.waiting).map((m) => m.id).join('\n'))
  const ids = replies ? replies.split('\n') : []
  /** the replies you had in view at the bottom: the others came in while you read further up */
  const read = useRef<Set<string> | null>(null)
  read.current ??= new Set(ids)
  const unseen = ids.filter((id) => !read.current!.has(id))
  /** you read to the bottom since the line was drawn: new ones later start a new line */
  const caughtUp = useRef(false)
  // a layout effect, not an effect after the paint: the New line goes in the same paint as the reply it marks. Set after
  // the paint, the reply showed for one frame where the chat's end put it, then the line (24px and the list's gap) took
  // its room above it and dropped the reply 38px (measured frame by frame, and by layout-activity's own recording): a
  // reply arriving while you read further up bobbed while what you were reading held still
  useLayoutEffect(() => {
    if (!away) {
      for (const id of ids) read.current!.add(id)
      caughtUp.current = true
    } else if (unseen.length && (!newAt || caughtUp.current)) {
      setNewAt(unseen[0])
      caughtUp.current = false
    }
  }, [replies, away])
  const unread = away ? unseen.length : 0
  // what you send scrolls the chat down to it, wherever you were
  const sentAt = useStore((s) => s.outbox.reduce((n, o) => (o.chat === chatKey ? Math.max(n, o.at) : n), 0))
  const seen = useRef(sentAt)
  useLayoutEffect(() => {
    if (sentAt <= seen.current) return
    seen.current = sentAt
    pinned.current = true
    setNewAt(null)
    box.current!.scrollTop = box.current!.scrollHeight
  }, [sentAt])
  useLayoutEffect(() => {
    const el = box.current!
    el.scrollTop = el.scrollHeight
    // read further up when the screen reloaded for a new build: back where you were, as far from the newest message
    // (held there while the chat draws in, its newest messages last)
    let back = scrollKept(chatKey)
    const placeBack = () => {
      if (back === null || el.scrollHeight - el.clientHeight < back) return
      pinned.current = false
      el.scrollTop = el.scrollHeight - el.clientHeight - back
      lastTop.current = el.scrollTop
      setAway(true)
    }
    placeBack()
    const settled = back === null ? undefined : setTimeout(() => (back = null), 1500)
    const keepScroll = () => {
      if (!pinned.current) scrollKeep(chatKey, el.scrollHeight - el.scrollTop - el.clientHeight)
    }
    addEventListener('shepherdr:reloading', keepScroll)
    // read further up, the chat keeps its bottom edge where it was as the box gets shorter or taller (the message box
    // growing as you type, the keyboard): what was just above the message box stays just above it, as in iMessage
    let height = el.clientHeight
    const keep = () => {
      if (back !== null) return placeBack()
      if (pinned.current) el.scrollTop = el.scrollHeight
      // (not while a jump glides up: setting it stops the glide)
      else if (performance.now() > jumping.current) el.scrollTop += height - el.clientHeight
      height = el.clientHeight
    }
    const ro = new ResizeObserver(keep)
    ro.observe(inner.current!)
    // and when the box itself gets shorter (the keyboard opens), the newest message stays in view: at once, so what
    // glides with the keyboard (viewport.ts) starts from the right place
    ro.observe(el)
    addEventListener('app-resized', keep)
    // a jump to a message (a quote's, an alert's, find's): its glide starts near the bottom, so no taking hold of it
    // again on the way, nor keeping the bottom edge (what draws late, a slow phone or a busy page, would stop it short)
    const glide = () => {
      pinned.current = false
      jumping.current = performance.now() + JUMP_GLIDE
    }
    el.addEventListener('chat-jump', glide)
    return () => {
      ro.disconnect()
      removeEventListener('app-resized', keep)
      removeEventListener('shepherdr:reloading', keepScroll)
      clearTimeout(settled)
      el.removeEventListener('chat-jump', glide)
    }
  }, [])
  // an alert's link: once this chat shows its card, the card comes into view, lit up, its buttons ready
  const jump = useStore((s) => s.ui.jump)
  const msgs = useStore((s) => s.chats[chatKey]?.messages)
  useEffect(() => {
    const m = jump ? msgs?.find((x) => x.id === jump || x.question?.id === jump) : undefined
    if (!m) return
    // after the chat has settled at its newest message
    const t = setTimeout(() => {
      if (jumpTo(chatKey, m.id, { card: !!m.question && m.question.id === jump })) setUI({ jump: null })
    }, 120)
    return () => clearTimeout(t)
  }, [jump, msgs])
  // as in iMessage, scrolling the chat keeps a phone's keyboard up: it goes down only when the finger drags down past
  // the message box into the keyboard, or on a plain tap on the chat
  const swipe = useRef<{ x: number; y: number; scroll?: boolean } | null>(null)
  const lastTop = useRef(0)
  const toBottom = () => {
    const el = box.current!
    pinned.current = true
    el.scrollTo({ top: el.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget
          const left = el.scrollHeight - el.scrollTop - el.clientHeight
          // only a scroll up lets go of the bottom: a picture loading grows the list under a scroll on its way down,
          // and the chat must still end at the newest message, not short of it under the arrow
          if (left < AWAY) pinned.current ||= performance.now() > jumping.current
          else if (el.scrollTop < lastTop.current) pinned.current = false
          lastTop.current = el.scrollTop
          setAway(!pinned.current)
        }}
        onTouchStart={(e) => {
          const t = e.touches[0]
          // one from the screen's edge is the screen's (the drawer, going back), even as a thumb's arc dips down
          const edge = t.clientX - e.currentTarget.getBoundingClientRect().left < EDGE
          swipe.current = e.touches.length === 1 && boxFocused() && !edge ? { x: t.clientX, y: t.clientY } : null
        }}
        onTouchMove={(e) => {
          const from = swipe.current
          const t = e.touches[0]
          if (!from || !t) return
          // a sideways swipe (a reply, the drawer) is never a drag into the keyboard
          const dx = Math.abs(t.clientX - from.x)
          const dy = Math.abs(t.clientY - from.y)
          if (!from.scroll && Math.max(dx, dy) > SLOP) {
            if (dx > dy) return void (swipe.current = null)
            from.scroll = true
          }
          // down past the bottom of the box, onto the keyboard
          const kb = document.activeElement?.closest('[data-composer]')?.getBoundingClientRect().bottom
          if (kb !== undefined && t.clientY > kb) {
            swipe.current = null
            blurBox()
          }
        }}
        onClick={(e) => {
          if (!matchMedia('(pointer: coarse)').matches || !boxFocused() || !getSelection()?.isCollapsed) return
          if ((e.target as HTMLElement).closest('a, button, input, textarea, select, label, iframe, [role=button], [role=menuitem], [contenteditable=true]')) return
          blurBox()
        }}
        className="flex min-h-0 flex-1 touch-pan-y touch-pinch-zoom flex-col overflow-x-hidden overflow-y-auto overscroll-contain"
      >
        <div ref={inner} data-kb className="flex flex-1 flex-col">
          <NewAt.Provider value={newAt}>{children}</NewAt.Provider>
        </div>
      </div>
      {/* read further up, the chat fades out at the bottom, so the arrow sits on the fade, not on crisp words (like
          ChatGPT) */}
      {away ? <div aria-hidden="true" data-fade-under-jump className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-linear-to-b from-transparent to-bg to-55%" /> : null}
      {away ? (
        <button
          type="button"
          aria-label={unread ? `${unread} new ${unread === 1 ? 'reply' : 'replies'}: jump to the latest` : 'Jump to the latest'}
          onClick={toBottom}
          // in the middle, over the gap between the two sides' bubbles, as in ChatGPT and Slack
          className="absolute bottom-2 left-1/2 z-10 grid size-10 -translate-x-1/2 place-items-center rounded-full bg-bg text-fg2 shadow-menu hover:text-fg phone:size-11"
        >
          <DownIcon className={ic} />
          {/* centred on the button's edge at its top right, a ring of the page around it so it reads clear of the
              button's shadow */}
          <Count n={unread} className="absolute -top-0.75 -right-0.75 shadow-[0_0_0_2px_var(--bg)] phone:-top-1 phone:-right-1" />
        </button>
      ) : null}
    </div>
  )
}

/* ---------- the chat ---------- */

function ChatView({ chatKey, placeholder, unreachable }: { chatKey: string; placeholder: string; unreachable?: string }) {
  const from = useStore((s) => chatName(s.snap!, chatKey))
  const chat = useChat(chatKey)
  const searching = useUI((u) => u.find?.chat === chatKey && !!u.find.q.trim())
  const history = useHistory(chat ?? { key: chatKey, cli: 'Claude Code', messages: [] }, searching)
  const override = useUI((u) => registry.chatBody.find((b) => b.when(u, chatKey)))
  if (override) return <override.View chatKey={chatKey} />
  return (
    <DropFiles chatKey={chatKey}>
      <FindBar chatKey={chatKey} messages={history.chat.messages} searching={history.searching} error={history.searchError} />
      <StickToBottom key={chatKey} chatKey={chatKey}>
        {unreachable ? (
          <div className="mx-auto w-full max-w-read px-5 pt-4">
            <div role="status" className="rounded-box bg-bubble px-3 py-2.5 text-[0.8125rem] text-pretty text-fg2 phone:text-[0.9375rem]">
              {unreachable}
            </div>
          </div>
        ) : null}
        {history.controls}
        <Messages chat={history.chat} from={from} />
      </StickToBottom>
      <Composer chatKey={chatKey} placeholder={placeholder} cli={chat?.cli ?? 'Claude Code'} />
    </DropFiles>
  )
}

/** Search in this chat, first in a chat's ⋯ menu (a coordinator's or a task's) */
function FindItem({ chatKey }: { chatKey: string }) {
  return (
    <>
      <MenuItem icon={<SearchIcon className={ic} />} onClick={() => openFind(chatKey)}>
        Search in this chat
      </MenuItem>
      {registry.views.search ? <MenuItem icon={<SearchIcon className={ic} />} onClick={() => setUI({ search: true, searchScope: { kind: 'chat', id: chatKey }, menu: false, taskMenu: false })}>
        Search this chat and beyond
      </MenuItem> : null}
    </>
  )
}

/** files dragged onto a chat attach to its message box; while they hover, the chat dims softly under a quiet note */
function DropFiles({ chatKey, children }: { chatKey: string; children: ReactNode }) {
  const [over, setOver] = useState(false)
  // enter and leave fire for every child the drag crosses: count them, so the highlight doesn't flicker
  const depth = useRef(0)
  return (
    <div
      data-drop
      className="relative flex min-h-0 flex-1 flex-col"
      onDragEnter={(e) => {
        if (!draggingFiles(e.dataTransfer)) return
        e.preventDefault()
        depth.current++
        setOver(true)
      }}
      onDragOver={(e) => {
        if (!draggingFiles(e.dataTransfer)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
      }}
      onDragLeave={(e) => {
        if (!draggingFiles(e.dataTransfer)) return
        if (--depth.current <= 0) {
          depth.current = 0
          setOver(false)
        }
      }}
      onDrop={(e) => {
        if (!draggingFiles(e.dataTransfer)) return
        e.preventDefault()
        depth.current = 0
        setOver(false)
        attach(chatKey, dropped(e.dataTransfer))
      }}
    >
      {children}
      {over ? (
        <div
          role="status"
          className="pointer-events-none absolute inset-2 z-20 grid place-items-center rounded-box bg-bg/80 shadow-[inset_0_0_0_1.5px_var(--focus)] backdrop-blur-[2px]"
        >
          <span className="flex items-center gap-2 rounded-full bg-bubble px-3.5 py-2 text-fg2">
            <FileIcon className={ic} />
            Drop to attach
          </span>
        </div>
      ) : null}
    </div>
  )
}

export default definePlugin({
  name: 'chat',
  setup(reg) {
    reg.views.chat = ChatView
    reg.chatTail.push({ order: 90, View: Typing })
    reg.messageParts.push({ order: 10, View: ({ msg, chat }) => (msg.activity ? <TurnLine a={msg.activity} chat={chat.key} /> : null) })
    reg.composerAbove.push({ order: 10, View: JobsTag })
    reg.overlays.push(JobsSheet)
    reg.messageParts.push({ order: 60, View: ({ msg, chat, from }) => (msg.question ? <QuestionCard q={msg.question} chat={chat} msg={msg.id} from={from} /> : null) })
    reg.messageParts.push({ order: 61, View: ({ msg, chat }) => (msg.secret ? <SecretCard ask={msg.secret} chat={chat} /> : null) })
    reg.composerPlus = PlusMenu
    reg.composerMic = Mic
    reg.composerLive.push({ when: (ui, chatKey) => ui.dict === chatKey, View: DictationBox })
    // while it records, Enter puts it in the box and Esc drops it
    reg.keys.push({
      order: 5,
      handle: ({ e, ui }) => {
        if (!ui.dict || (e.key !== 'Enter' && e.key !== 'Escape') || (e.target as HTMLElement)?.closest?.('input, textarea, button')) return false
        e.preventDefault()
        if (e.key === 'Enter') finishDictation()
        else cancelDictation()
        return true
      },
    })
    reg.placeMenu.push({ order: 50, View: ({ place }) => <FindItem chatKey={place.chat} /> }, { order: 55, joined: true, View: PlaceRestartItem })
    reg.agentMenu.push({ order: 50, View: FindItem }, { order: 55, View: TaskRestartItem })
    reg.overlays.push(RestartSheet)
    reg.composerAbove.push({ order: 20, View: Attachments }, { order: 30, View: PlusMenu })
    reg.overlays.push(Photo)
    addEventListener('pointerdown', keepBox, true)
    addEventListener('mousedown', keepBox, true)
    // a file dropped beside a chat (a header, the task list) mustn't open in the tab and take the app away
    window.addEventListener('dragover', (e) => {
      if (!draggingFiles(e.dataTransfer) || (e.target as HTMLElement)?.closest?.('[data-drop]')) return
      e.preventDefault()
      e.dataTransfer!.dropEffect = 'none'
    })
    window.addEventListener('drop', (e) => draggingFiles(e.dataTransfer) && !(e.target as HTMLElement)?.closest?.('[data-drop]') && e.preventDefault())
  },
})
