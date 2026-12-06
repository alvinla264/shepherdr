// When a chat shows the agent's typing dots: only while herdr says its agent is working and it is in a turn that ends in
// a reply, so they can never stick after it stops or while only its background work runs, and never while it waits on
// the human.
import type { Chat } from '@shared/types.ts'

/** the agent's room at the end of the chat while it works, and no card of its waits on the human: what it does now in
 *  one line, the dots where its log says nothing of its turn, or nothing at all between steps. One room for the three, so
 *  a turn's updates coming and going never move the messages above it */
export function busy(chat: Chat) {
  if (!chat.working || chat.finished) return false
  // a question card it posted last (its own, or the CLI's menu) waits on the human, whatever the terminal says; Shepherdr's
  // update cards don't count
  const last = chat.messages.findLast((m) => !m.waiting && !m.card)
  return !(last?.question && last.question.sent === undefined)
}

/** the dots show: it works in a turn that ends in a reply, so they never show while only its background work runs */
export function typing(chat: Chat) {
  return busy(chat) && !chat.background
}

/** the live line shows: it works and its log has the turn it is on */
export function working(chat: Chat) {
  return busy(chat) && !!chat.live
}