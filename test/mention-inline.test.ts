// The task agent picked in a message box, inline: one '@label' that is the words' own text, the exact pair kept beside
// it, and where that label goes in what was sent. An edit that touches the label takes the pair with it; an edit before
// it moves it along; the words a coordinator reads never carry the label. Nothing here reads the words back as the pick.
import { describe, expect, test } from 'bun:test'
import { afterEdit, inWords, mentionAt, mentionMatches, mentionParts, placePick, sentWords, tokenOf, type Picked } from '../src/mention.ts'
import type { TaskAgentChoice } from '../shared/types.ts'

const luna: TaskAgentChoice = { agent: 'pi', name: 'pi', label: 'GPT-6.1-Luna', model: 'cliproxy-group/gpt-6.1-luna', provider: 'cliproxy-group' }
const codex: TaskAgentChoice = { agent: 'codex', name: 'Codex', label: 'GPT-6-Luna', model: 'gpt-6-luna' }

describe('the label sits where it was typed', () => {
  test('a typed @query becomes the catalog label, inline, and the caret goes after it', () => {
    // "@6.1-luna" typed at the end of the words
    const placed = placePick('Add a task @6.1-luna', { start: 11, end: 20 }, luna.label)
    expect(placed).toEqual({ text: 'Add a task @GPT-6.1-Luna', start: 11 })
    // and in the middle of them
    const middle = placePick('Fix @luna the bug', { start: 4, end: 9 }, 'Luna')
    expect(middle).toEqual({ text: 'Fix @Luna the bug', start: 4 })
  })

  test('one label per message: picking another replaces the one before', () => {
    const first = placePick('Add a task @6.1', { start: 11, end: 15 }, luna.label)
    // the second is typed after the first one's label
    const typed = 'Add a task @GPT-6.1-Luna and @cod'
    const second = placePick(typed, { start: 29, end: 33 }, codex.label, { start: first.start, length: tokenOf(luna.label).length })
    expect(second.text).toBe('Add a task and @GPT-6-Luna')
    expect(second.text.match(/@/g)).toHaveLength(1)
  })

  test('the pair behind the label is what was picked, never what the label says', () => {
    // two models with the same label: the pair is the exact one tapped
    const sameLabel: TaskAgentChoice = { agent: 'pi', name: 'pi', label: 'GPT-6.1-Terra', model: 'azure/gpt-6.1-terra', provider: 'azure' }
    const placed = placePick('Add @terra', { start: 4, end: 10 }, sameLabel.label)
    const picked: Picked = { pick: sameLabel, start: placed.start }
    expect(inWords(placed.text, picked)).toBe(true)
    expect(sentWords(placed.text, picked).mention).toEqual({ at: 3, label: 'GPT-6.1-Terra' })
    // the words that go to the coordinator hold no label, model id or CLI
    const sent = sentWords(placed.text, picked).text
    expect(sent).toBe('Add')
    expect(sent).not.toContain('azure/gpt-6.1-terra')
  })
})

describe('an edit moves the label or takes the pair with it', () => {
  const token = tokenOf(luna.label)
  const words = `Fix ${token} the bug`
  const start = 4

  test('typing before it moves it along, typing after it leaves it where it is', () => {
    expect(afterEdit(words, `Please ${words}`, start, token.length)).toBe(start + 7)
    expect(afterEdit(words, `${words} now`, start, token.length)).toBe(start)
    // a word taken out before it pulls it back by that much
    expect(afterEdit(`Fix the ${token} the bug`, `Fix ${token} the bug`, 8, token.length)).toBe(4)
    // a word taken out after it changes nothing about it
    expect(afterEdit(`${words} again`, words, start, token.length)).toBe(start)
  })

  test('a selection over any of it, or a letter changed in it, takes the whole pair away', () => {
    // a selection deletion that starts before the label and ends inside it
    expect(afterEdit(words, 'Fix the bug', start, token.length)).toBeNull()
    // one that starts inside it and ends after it
    expect(afterEdit(words, `${words.slice(0, 10)}${words.slice(start + token.length)}`, start, token.length)).toBeNull()
    // one letter of it typed over
    expect(afterEdit(words, `Fix @X${token.slice(2)} the bug`, start, token.length)).toBeNull()
    // a phone's Backspace on its last letter (beforeinput never reached the box)
    expect(afterEdit(words, words.slice(0, start + token.length - 1) + words.slice(start + token.length), start, token.length)).toBeNull()
    // words pasted over it
    expect(afterEdit(words, 'Fix something the bug', start, token.length)).toBeNull()
  })

  test('two equal labels: the caret says which one a deletion took, so the pair goes with the one that did', () => {
    const twice = `@GPT-6.1-Luna @GPT-6.1-Luna`
    const label = tokenOf(luna.label)
    // the first one deleted: the words still show a label where the pick was, and the pair is gone with the one taken
    expect(afterEdit(twice, label, 0, label.length, undefined, 0)).toBeNull()
    // the second one deleted, the caret left after the first: the pick's own label is untouched, so the pair stays
    expect(afterEdit(twice, label, 0, label.length, undefined, label.length)).toBe(0)
    // and the same deletion of a shorter word before it still only moves it
    expect(afterEdit(`Fix ${label} bug`, `${label} bug`, 4, label.length, undefined, 0)).toBe(0)
  })

  test('what the box said it would change decides it, where the words alone read two ways', () => {
    const label = tokenOf(luna.label)
    // a paste of the same words over the picked label: the box says it replaced it, so the pair goes, though the words
    // left read exactly as they did
    expect(afterEdit(`Fix ${label} bug`, `Fix ${label} bug`, 4, label.length, { from: 4, to: 4 + label.length })).toBeNull()
    // a look-alike pasted after it never touches it
    expect(afterEdit(`${label} bug`, `${label} ${label} bug`, 0, label.length, { from: label.length, to: label.length })).toBe(0)
    // words typed before it move it along, and one typed inside it takes the pair
    expect(afterEdit(`Fix ${label} bug`, `Fix big ${label} bug`, 4, label.length, { from: 4, to: 4 })).toBe(8)
    expect(afterEdit(`Fix ${label} bug`, `Fix ${label.slice(0, 6)}X${label.slice(6)} bug`, 4, label.length, { from: 10, to: 10 })).toBeNull()
  })

  test('a change the box never announced (dictation, a draft coming back) is read from the words as they were', () => {
    const label = tokenOf(luna.label)
    // words dictated before the label move it along, exactly as typing them does
    expect(afterEdit(`Fix the ${label} bug`, `Fix the whole ${label} bug`, 8, label.length)).toBe(14)
    // the label replaced and a look-alike left elsewhere is an edit over it, so the pair goes rather than move onto words
    // it did not make
    expect(afterEdit(`Fix the ${label} bug`, `Fix the thing ${label}`, 8, label.length)).toBeNull()
  })

  test('a label that is no longer in the words is no pick: nothing rides on it', () => {
    const picked: Picked = { pick: luna, start: 4 }
    expect(inWords('Fix the bug', picked)).toBe(false)
    expect(sentWords('Fix the bug', picked)).toEqual({ text: 'Fix the bug' })
    // and the same words with the label moved: it is not where the pick left it
    expect(inWords(`Fix @X${token.slice(2)} the bug`, picked)).toBe(false)
  })
})

describe('what Send hands over, and what the bubble draws back', () => {
  test('the words without the label, and where the label goes back in them', () => {
    const picked: Picked = { pick: luna, start: 11 }
    // at the end of the words: the space before it stays in the box, not in what is sent
    expect(sentWords('Add a task @GPT-6.1-Luna', picked)).toEqual({ text: 'Add a task', mention: { at: 10, label: 'GPT-6.1-Luna' } })
    // between two words: one space is left between them, not two
    expect(sentWords('Fix @GPT-6.1-Luna the bug', { pick: luna, start: 4 })).toEqual({ text: 'Fix the bug', mention: { at: 4, label: 'GPT-6.1-Luna' } })
    // at the very start of them
    expect(sentWords('@GPT-6.1-Luna fix the bug', { pick: luna, start: 0 })).toEqual({ text: 'fix the bug', mention: { at: 0, label: 'GPT-6.1-Luna' } })
    // and with no pick at all the words are just words
    expect(sentWords('Ping @elias about it')).toEqual({ text: 'Ping @elias about it' })
  })

  test('the bubble puts the label back where it was, with the space that keeps it a word', () => {
    expect(mentionParts('Add a task', { at: 11, label: 'GPT-6.1-Luna' })).toEqual({ before: 'Add a task ', label: '@GPT-6.1-Luna', after: '' })
    expect(mentionParts('Fix the bug', { at: 4, label: 'GPT-6.1-Luna' })).toEqual({ before: 'Fix ', label: '@GPT-6.1-Luna', after: ' the bug' })
    expect(mentionParts('fix the bug', { at: 0, label: 'GPT-6.1-Luna' })).toEqual({ before: '', label: '@GPT-6.1-Luna', after: ' fix the bug' })
    // a place past the words (an older message, an edited one) is the end of them
    expect(mentionParts('Done', { at: 99, label: 'GPT-6.1-Luna' })).toEqual({ before: 'Done ', label: '@GPT-6.1-Luna', after: '' })
    // punctuation needs no space: the bubble reads as the box does, whatever was typed against the label
    expect(mentionParts('!', { at: 0, label: 'GPT-6.1-Luna' })).toEqual({ before: '', label: '@GPT-6.1-Luna', after: '!' })
    expect(mentionParts('(see)', { at: 5, label: 'GPT-6.1-Luna' })).toEqual({ before: '(see)', label: '@GPT-6.1-Luna', after: '' })
    // a space the human had before punctuation is kept in the words, and the bubble shows it as the box had it
    expect(sentWords('Fix @GPT-6.1-Luna !', { pick: luna, start: 4 })).toEqual({ text: 'Fix  !', mention: { at: 4, label: 'GPT-6.1-Luna' } })
    expect(mentionParts('Fix  !', { at: 4, label: 'GPT-6.1-Luna' })).toEqual({ before: 'Fix ', label: '@GPT-6.1-Luna', after: ' !' })
  })
})

describe('the typed @ and what it offers, as before', () => {
  test('only an @ typed at the caret opens the list, and its query runs to the next space', () => {
    expect(mentionAt('Add a task @', 12)).toEqual({ start: 11, end: 12, q: '' })
    expect(mentionAt('Add a task @luna', 16)).toEqual({ start: 11, end: 16, q: 'luna' })
    expect(mentionAt('Add a task @luna now', 16)).toEqual({ start: 11, end: 16, q: 'luna' })
    // an address in the middle of a word is no mention
    expect(mentionAt('Mail me@home', 12)).toBeNull()
    // nor is a typed or pasted @word the caret has left: it stays ordinary text
    expect(mentionAt('Ping @elias about the release', 21)).toBeNull()
  })

  test("a query matches a CLI, a model's name or its id, spaces and dashes aside", () => {
    expect(mentionMatches([luna, codex], '6.1luna')).toEqual([luna])
    expect(mentionMatches([luna, codex], 'codex')).toEqual([codex])
    expect(mentionMatches([luna, codex], 'gpt-6.1-luna')).toEqual([luna])
    expect(mentionMatches([luna, codex], '')).toEqual([luna, codex])
    expect(mentionMatches([luna, codex], 'nothing like it')).toEqual([])
  })
})
