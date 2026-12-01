// Posted questions remain open across chat turns; plans still wait only until you next write.
import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.SHEPHERDR_HOME ??= mkdtempSync(join(tmpdir(), 'shep-card-'))
const { Chats } = await import('../server/live/chats.ts')

const createChats = () => new Chats({ record: () => undefined } as never, (k) => k, () => 'You')
const question = (id: string) => ({ id, title: id, kind: 'Form' as const, choices: [{ label: 'Yes' }], to: 'T agent' })

test('an open plan, until it is answered or you write', () => {
  const chats = createChats()
  const key = `plan-${crypto.randomUUID()}/Agent`
  expect(chats.openCard(key)).toBeUndefined()
  chats.post(key, { id: 'plan:1', at: 10, question: { ...question('plan:T:1'), kind: 'Plan' } })
  expect(chats.openCard(key)).toBe('plan')
  chats.answer(key, 'plan:T:1', 0)
  expect(chats.openCard(key)).toBeUndefined()
  chats.post(key, { id: 'plan:2', at: 20, question: { ...question('plan:T:2'), kind: 'Plan' } })
  chats.post(key, { id: 'you:1', at: 30, who: 'you', text: 'Something else' })
  expect(chats.openCard(key)).toBeUndefined()
})

test('unanswered questions survive unrelated messages and a reload; answering one never closes another', () => {
  let chats = createChats()
  const key = `ask-${crypto.randomUUID()}/Agent`
  chats.post(key, { id: 'ask:1', at: 10, question: question('ask:1') })
  chats.post(key, { id: 'you:1', at: 20, who: 'you', text: 'Something else' })
  expect(chats.openCard(key)).toBe('ask')
  expect(chats.openCardTitle(key)).toBe('ask:1')
  chats = createChats()
  expect(chats.openCard(key)).toBe('ask')
  chats.post(key, { id: 'ask:2', at: 30, question: question('ask:2') })
  chats.answer(key, 'ask:2', 0)
  chats.post(key, { id: 'you:2', at: 40, who: 'you', text: 'Another topic' })
  chats = createChats()
  expect(chats.openCardTitle(key)).toBe('ask:1')
  expect(chats.log(key).answers['ask:2']).toBe(0)
  chats.answer(key, 'ask:1', 0)
  chats = createChats()
  expect(chats.openCard(key)).toBeUndefined()
  expect(chats.log(key).answers).toEqual({ 'ask:1': 0, 'ask:2': 0 })
})
