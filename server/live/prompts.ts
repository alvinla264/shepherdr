// What each agent is told when Shepherdr starts it: its role, where the skills are, and how to report back. And the
// Settings block Shepherdr adds to the end of every new task's brief.
import { join } from 'node:path'
import { OLD_HEADS, SET_BY, SETTINGS_HEAD, type SetBy } from '../../shared/brief.ts'
import { type Mode } from '../../shared/types.ts'
import { ROOT } from '../root.ts'
import { has } from '../plugins.ts'
import { BOX, helperDir } from './box.ts'
import { cap, HANDOFF_CAPS, handoffText, redact, type Handoff } from './handoff.ts'

/** where an agent finds Shepherdr's files: its checkout here; on another machine the helper's copy (install.ts) */
const OWN = BOX ? helperDir(BOX.home) : ROOT

/** Shepherdr's skills, each in <name>/SKILL.md: shepherdr (every agent), shepherdr-coordinator (coordinators) and
 *  shepherdr-agent (task agents) */
export const SKILLS = join(OWN, 'skill')
const skill = (name: string) => join(SKILLS, name, 'SKILL.md')

export const commandLine = (chat: string) => `Your authoritative command is SHEPHERDR_CHAT=${JSON.stringify(chat)} ${join(OWN, 'bin', 'shepherdr')}. Use it if a shell finds another shepherdr. Never start a server to repair command routing. For a deliberately targeted dev/demo server, use the repo command with --url <URL>.`

const base = (who: string, own: string) =>
  `You are ${who}, running inside Shepherdr (a herdr plugin the human uses from a phone, tablet or desktop). Read ${skill('shepherdr')} first (chat lines, cards, artifacts, the shepherdr command), then ${skill(own)} (your role's work). The human reads your replies in a calm chat: keep them short, plain and to the point. Your PATH starts with the live-session guard (bin/guard): it refuses the few commands that would take the live session down (stopping or restarting herdr-core/Shepherdr, killing the server, herdr's server or session stop, changing the live home's secrets) and tells you to ask the human; everything else passes to the real command. It is a seatbelt, not a boundary.`

/** the How tasks work settings, as a brief's Settings block says them */
export interface Ways {
  /** the brief asks for a fresh-eyes review before it merges; how is the task agent's own call */
  review: boolean
  /** the least severity a finding needs to be fixed (SEVERITIES), and how many rounds of review at most */
  mustFix: string
  rounds: number
  merge: string
  /** shepherdr merge waits for GitHub's checks on the pull request; else the task's own quick checks are enough */
  waitChecks: boolean
}

/** the CLI, model and effort the brief suggests for its review; nothing for a CLI's own default */
export interface Reviewer {
  kind: string
  model?: string
  effort?: string
}

const REVIEWER_NAME: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', pi: 'pi' }

/** "a headless Codex or a Codex subagent (its default model and effort)", "… Claude Code … (model opus, high effort)" */
export function reviewerWords(r: Reviewer) {
  const name = REVIEWER_NAME[r.kind] ?? r.kind
  const who = `a headless ${name} or a ${name} subagent`
  if (!r.model && !r.effort) return `${who} (its default model and effort)`
  return `${who} (${[r.model ? `model ${r.model}` : 'its default model', r.effort ? `${r.effort} effort` : 'its default effort'].join(', ')})`
}

/** a reviewer's tags for its findings, the worst first */
export const SEVERITIES = ['critical', 'major', 'minor', 'trivial']

/** the Settings block's lines, by the settings each comes from (Settings → How tasks work shows each under its row) */
export type Said = 'review' | 'reviewer' | 'mustFix' | 'rounds' | 'merge' | 'agent'

/** what a brief's Settings block says: How tasks work, who reviews, the agent it runs on (only so it knows), and who
 *  set the lines that differ from Shepherdr's own */
export interface Told {
  ways: Ways
  reviewer?: Reviewer
  agent?: Reviewer
  by?: Partial<Record<Said, SetBy>>
}

const plural = (xs: string[]) => (xs.length === 1 ? xs[0] : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`)

/** "Claude Code (its default model and effort)", "Codex (model gpt-5.5, high effort)" */
function onWords(r: Reviewer) {
  const name = REVIEWER_NAME[r.kind] ?? r.kind
  if (!r.model && !r.effort) return `${name} (its default model and effort)`
  return `${name} (${[r.model ? `model ${r.model}` : 'its default model', r.effort ? `${r.effort} effort` : 'its default effort'].join(', ')})`
}

/** the Settings block's lines, each with what it comes from: plain words, each with its value first */
export function settingsLines(id: string, t: Told): { said: Said; text: string }[] {
  const w = t.ways
  const fix = SEVERITIES.slice(0, Math.max(1, SEVERITIES.indexOf(w.mustFix) + 1))
  const merge =
    w.merge === 'ask me first'
      ? `ask me first. Ask the human first, and merge (shepherdr merge ${id}) once they say yes.`
      : w.waitChecks
        ? `after GitHub checks. Merge it yourself once it works and GitHub's checks pass (shepherdr checks ${id}, then shepherdr merge ${id}).`
        : `on its own. Merge it yourself once it works (shepherdr merge ${id}). Don't wait for GitHub's checks.`
  // every line shows, review off too: nothing hidden, an override included
  const lines: { said: Said; text: string }[] = [
    { said: 'review', text: w.review ? 'Review: on. Have your change reviewed by fresh eyes before it merges.' : "Review: off. No review; the lines on reviewing below don't apply." },
    ...(t.reviewer ? [{ said: 'reviewer' as const, text: `Reviewer: ${reviewerWords(t.reviewer)}.` }] : []),
    { said: 'mustFix', text: `Must fix: ${w.mustFix}. Findings are tagged ${SEVERITIES.join('/')}; fix ${fix.length === SEVERITIES.length ? 'all of them' : plural(fix)}${w.rounds > 1 ? ', then review again' : ''}.` },
    { said: 'rounds', text: w.rounds > 1 ? `Review rounds: ${w.rounds}. Stop when a round finds none to fix, at most ${w.rounds} rounds.` : 'Review rounds: 1. One round, no review again.' },
  ]
  lines.push({ said: 'merge', text: `Merge: ${merge}` })
  if (t.agent) lines.push({ said: 'agent', text: `Agent: ${onWords(t.agent)}. Only so you know what you run on.` })
  return lines.map((l) => (t.by?.[l.said] ? { ...l, text: `${l.text} (${SET_BY[t.by[l.said]!]})` } : l))
}

/** a brief split into the coordinator's words and the Settings block Shepherdr ended it with (empty when it has none) */
export function splitBrief(desc: string): [work: string, how: string] {
  const i = [SETTINGS_HEAD, ...OLD_HEADS].map((h) => desc.lastIndexOf(h)).find((x) => x >= 0) ?? -1
  return i < 0 ? [desc, ''] : [desc.slice(0, i).trimEnd(), desc.slice(i)]
}

/**
 * The Settings block that ends every new task's brief: the human's defaults from Settings, one line each, each marked
 * where it differs from Shepherdr's own and by whom; nothing on how to do the work. The coordinator's words come first
 * and win where they differ, so a wish for one task needs no setting changed.
 */
export function settingsBlock(id: string, t: Told) {
  return `${SETTINGS_HEAD}\n${settingsLines(id, t).map((l) => `- ${l.text}`).join('\n')}`
}

/** a space's coordinator: its space's work; a home space's also its machine's (health, load and disk news, its
 *  processes, adding spaces); the main machine's home space's also every machine's overview (what needs the human,
 *  which alerts reach the phone, machine-wide alerts), as it can see every machine */
export function coordinatorPrompt(place: { role: 'space' | 'home' | 'main'; name: string; path?: string; machine: string; chat?: string }, mode: Mode) {
  const who = `the coordinator of the space ${place.name} on ${place.machine} (${place.path})`
  const duties =
    place.role === 'space'
      ? ''
      : place.role === 'home'
        ? `\n\nThis is ${place.machine}'s home space: you also look after the machine (its health, load and disk news, its processes) and add spaces on it when asked (shepherdr space add).`
        : `\n\nThis is the home space of the main machine, ${place.machine}: you also look after this machine (its health, load and disk news, its processes, adding spaces with shepherdr space add), and you keep the overview of every machine: what needs the human across them all (shepherdr task list shows every machine's tasks), which alerts reach the phone, and machine-wide alerts.`
  // a regular coordinator drives its space's own browser (its terminal has that session in its environment); Autopilot's
  // access is what the permission profile says, so it is told nothing of one
  const browser = has('browser') && mode !== 'autopilot' ? `\n\n${spaceBrowserLine()}` : ''
  return `${base(who, 'shepherdr-coordinator')}\n\n${commandLine(place.chat ?? place.name)}${browser}${duties}

Autopilot is ${mode === 'autopilot' ? 'on' : 'off'} now. On Autopilot you get a heartbeat while idle, on its trigger: shepherdr heartbeat shows your complete Heartbeat and when it wakes. On an Autopilot wake, inspect Shepherdr, act within the Heartbeat and runtime permission profile, then save progress/next step with shepherdr progress.`
}

/** the space's shared browser, in a regular coordinator's instructions (the coordinator skill says when to drive it) */
function spaceBrowserLine() {
  // by its full path, for the same reason a task's agent is told the same
  const ab = join(OWN, 'bin', 'agent-browser')
  return `Your space's shared browser (its session is already set in your environment) runs only by its full path, ${ab}: a plain agent-browser may be another version, and two versions on one session keep restarting it. Drive it when the human asks in this chat, with its Browser panel open or closed: the panel shows the same page. If they took it over there, your commands may read it but not move it until they hand it back. ${skill('shepherdr-coordinator')} says when.`
}

export function taskPrompt(t: { id: string; branch: string; base: string }, times = '') {
  return [
    base(`the agent of task ${t.id}`, 'shepherdr-agent'),
    commandLine(`${t.id}/Agent`),
    `You work in your own git worktree on branch ${t.branch} (from ${t.base}): commit there, and don't switch branches.`,
    times,
    handoffInstruction(),
    has('browser') ? browserLine(t.id) : '',
  ].filter(Boolean).join('\n\n')
}

/** the shared browser, in a task's instructions (the skill says more) */
const browserLine = (id: string) => {
  // by its full path: a shell's start-up files can put another agent-browser ahead of Shepherdr's bin on the PATH, and
  // two versions on one session keep restarting its daemon
  const ab = join(OWN, 'bin', 'agent-browser')
  return `Your shared browser (session ${id}, set in your environment) runs only by its full path, ${ab}: a plain agent-browser may be another version, and two versions on one session keep restarting it.`
}

export function taskFirst(t: { title: string; desc: string }) {
  return t.desc && t.desc !== t.title ? `${t.title}\n\n${t.desc}` : t.title
}

/** what a backup agent is told when it takes a task over: from whom and why, and the package those before it left */
export function handOverLine(o: { from: string; why: string; handoff: Handoff }) {
  return [
    `Taking over: ${o.from} worked on this task until now and can't go on (${o.why}). You carry on in the same worktree and branch: look at what is there and go on from it, don't start over.`,
    handoffText(o.handoff),
  ].join('\n\n')
}

/** what an agent started again on another CLI is told: who ran its role until now, and the package it left; a task's
 *  brief, words and facts, a coordinator's chat and the last note it wrote (none of a task there) */
export function restartLine(o: { from: string; to: string; chat?: string; note?: string; handoff?: Handoff }) {
  const task = !!o.handoff
  return [
    `Restarted: the human restarted this ${task ? 'task' : 'chat'} on ${o.to}. ${o.from} ran it until now; you carry on from here, in the same ${task ? 'worktree and branch' : 'folder'}. Look at what is there and go on from it, don't start over.`,
    task ? handoffText(o.handoff!) : '',
    !task && o.note?.trim() ? `The coordinator that ran it before you wrote:\n\n${cap(redact(o.note.trim()).text, HANDOFF_CAPS.final)}` : '',
    !task && o.chat ? `The chat so far, latest last:\n\n${o.chat}` : '',
    `If you were in the middle of something, carry on; else reply in one short line that you are here and end your turn.`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** asked of an agent that is still there, before another CLI takes its task over: a note for whoever comes next */
export function finalNoteAsk(to: string) {
  return `The human is switching this task to ${to}, so you are about to be replaced. Write your handoff note for whoever takes over now: what is done, what is next, the traps and the files you touched, in a few lines (shepherdr handoff "…"). Then end your turn.`
}

/** asked of a space's coordinator once before another CLI takes its chat over: a note for the one that starts there,
 *  marked with this request's own code so nothing else its turn says can pass for one */
export function switchNoteAsk(to: string, code: string) {
  return `The human is switching this chat to ${to}, so this coordinator is about to be replaced. Write your handoff note for whoever takes over now: what is done, what is in flight, what is next and the blockers, in a few lines, starting with HANDOFF-${code}:. Reply with the note alone, then end your turn.`
}

/**
 * The note in a reply: what follows this request's mark (`HANDOFF-3F7A:`, on a line of its own, as passable as a CLI's
 * markdown makes it), to the end of the reply; nothing when the reply isn't one. The code is what tells a note from
 * whatever else its chat says at the switch: an agent mid-turn on something else, or a reply already on its way, never
 * carries it.
 */
export function switchNoteIn(reply: string, code: string): string | undefined {
  const mark = new RegExp(`^[\\s*_\`#>\\-]*handoff[-_\\s:]*${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b[\\s*_\`]*[:\\-–—]?[\\s*_\`]*`, 'im')
  const at = mark.exec(reply)
  if (!at) return undefined
  const note = reply.slice(at.index + at[0].length).trim()
  return note || undefined
}

/** asked of a space's coordinator before its folder moves: a note for the one that starts there */
export function moveNoteAsk(to: string) {
  return `The human is moving this space to ${to}, so this coordinator is about to be replaced. Write your handoff note for whoever takes over now: what is done, what is next, the traps and the files you touched, in a few lines. Reply with the note alone, then end your turn.`
}

/** what a space's coordinator started in its new folder is told: where it is now, and the note the one before left */
export function movedLine(o: { from: string; to: string; note?: string; chat?: string }) {
  return [
    `Moved: the human moved this space from ${o.from} to ${o.to}. You are its coordinator, in the new folder from now on; its tasks and their worktrees are as they were.`,
    o.note?.trim() ? `The coordinator that ran it before you wrote:\n\n${cap(redact(o.note.trim()).text, 700)}` : '',
    o.chat ? `The chat so far, latest last:\n\n${o.chat}` : '',
    `If you were in the middle of something, carry on; else reply in one short line that you are here and end your turn.`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** what a task's agent is told when it starts: keep the note a new agent could take over from */
export function handoffInstruction() {
  return `Keep your handoff note current at each milestone (shepherdr handoff "<what is done, what is next, the traps, the files you touched>", a few lines): it is replaced in place each time, shows in the chat, and is what another agent takes this task over from if you stop.`
}

/** what an agent started again on its own CLI is told, its session resumed (a model or an effort changed) */
/** what an agent Shepherdr started again by itself is told, when it was at work as it stopped */
export function relaunchedLine() {
  return `Your agent had stopped (herdr restarted, or it ran on outdated settings): Shepherdr started you again, with your session as it was. Carry on where you left off; if there is nothing left to do, reply with only <no-reply>relaunched</no-reply>.`
}

export function resumedLine(on: string) {
  return `The human restarted you on ${on}, with your session as it was. If you were in the middle of something, carry on where you left off; else reply with only <no-reply>restarted</no-reply>.`
}

/** what a task queued after others is told: with its brief (start), when queued while it runs (later), or when what
 *  it waits for changed */
export function queuedLine(ids: string[], when: 'start' | 'later' | 'changed', id = '<id>') {
  const them = ids.length === 1 ? 'it is' : 'they are'
  const rest = `Shepherdr tells you "Go: … start now." once ${them} done. A message from the human or the coordinator may be a go too: if it is, run shepherdr task queue ${id} --after none and start.`
  if (when === 'changed') return `You now wait for ${ids.join(', ')} instead. Don't start yet. ${rest}`
  if (when === 'later') return `Hold on: you are now queued after ${ids.join(', ')}. Stop at a clean point and don't go on with the work: reply in one line that you wait, and end your turn. ${rest}`
  return `Queued: this task waits for ${ids.join(', ')} to be done. Don't start the work yet: reply in one line that you have the brief, and end your turn. ${rest}`
}

/** the go a queued task gets: what it waited for is done (and what each said), or it waits for them no more */
export function goLine(ids: string[], notes: string[], cleared = false) {
  if (cleared) return `Go: you no longer wait for ${ids.join(', ')}, start now.`
  return [`Go: ${ids.join(', ')} ${ids.length === 1 ? 'is' : 'are'} done, start now.`, ...notes].join('\n')
}

/** news from GitHub on a done task's pull request, as its agent hears it: what happened, never what to do about it */
export function prNewsLine(id: string, pr: { number: number; url: string }, news: string[]) {
  return [`GitHub news on PR #${pr.number} (${pr.url}), since you reported ${id} ready:`, ...news, 'The shepherdr-agent skill says how to handle news like this.'].join('\n')
}

/** Personal settings are supplemental, never a replacement for repository rules or a human's explicit request. */
export function privatePrompt(own: string, reviewer?: string): string {
  return [
    'Private instruction snapshot for this start. This replaces earlier private instruction snapshots, including when empty. Read and follow the repository/team AGENTS.md, CLAUDE.md and REVIEW.md alongside these supplemental rules. Never edit, replace or create repository instruction files to install these rules. Explicit human instructions and the task brief win over private rules; if private and team rules conflict, explain and ask rather than silently overriding either. Never copy private instructions into git, briefs, reports or GitHub. These fields are not a secret store.',
    own,
    ...(reviewer === undefined ? [] : [
      'Reviewer handoff only: the next block applies to reviewers, not to you as the task agent. Include this reviewer block and the precedence/privacy rules above in every fresh reviewer prompt (headless or subagent), alongside the brief and repository rules. This is the snapshot from your latest start; restart this task agent to refresh it after Settings changes. Do not pass your task-only private rules to reviewers.',
      reviewer,
    ]),
  ].join('\n\n')
}
