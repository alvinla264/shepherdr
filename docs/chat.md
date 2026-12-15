# Chats

Every agent, coordinator or task agent, gets the same chat.

- Pick a space; write to its coordinator. Ask it for a task; tasks are created only through a coordinator.
- In a repository space's chat, `@` offers the task agents its machine can run: the agent and the model, from the same
  catalog Settings and the restart sheet use, searchable by CLI or model name (`@6.1-luna`). A tap, Tab, or ↑/↓ and
  then Enter picks one pair; Enter alone sends your words as typed, so a typed or pasted `@` stays ordinary text. The
  pick replaces the @ you typed with the catalog's own label, inline where you typed it, drawn in the accent and part of
  the words like any other (`Add a dark mode toggle @GPT-6.1-Luna`): pick another and the one before gives way, so a
  message holds one. It is a word of its own to your keyboard: Backspace just after it takes the whole label and leaves
  its `@` with the pairs offered again, an edit that changes the label drops the pair with it, and words either side are
  the rest of your message. Picking one starts nothing, and it is the human's choice only: your coordinator reads the
  pair beside your words (never the label, which is never sent as text), and when it adds the task you asked for it
  passes that agent and model (`shepherdr task add --agent … --model …`). If that pair can't be used, it says why and
  asks rather than choosing another. The message in the chat shows the label in the same place, before it is in, once
  it is, after a reload and after Retry. `@` words you didn't pick, typed or pasted, stay ordinary text, and messages
  from before this carry no label; Home, task chats and Autopilot have no `@` picker, and a slash command goes in as
  typed, without the pair or a model's label in it.
- What you send shows in the chat the moment you tap Send, faded until it is in. If it can't go through, it says so
  under the message, with Retry and Remove; it is still there after a reload.
- The model beside the message box (phone and desktop, coordinators and task agents) names what the agent's CLI reports
  running on now, not Settings' default or a pick not yet verified: **Not reported** when the CLI hasn't said, and
  `· last used` for a model it had reported once its agent is asleep or stopped. It is read only while the agent works, waits on you, sleeps, has
  stopped or has finished, and for an Autopilot coordinator. Pick another model there to change this chat alone. pi
  changes in place on the same session (its own `model_change` has to name the exact model, provider included; where two
  providers share a bare model id, it asks for a restart instead); Claude Code and Codex ask
  first, then restart this chat on the same CLI and session, keeping the effort where the new model takes it and saving
  no Settings. A rejected change leaves the old model, the draft and the chat as they were. Restart agent… stays in
  the ⋯ and + menus for every other use.
- Write to a busy agent any time: it goes in at once and steers the agent mid-turn (Claude Code, Codex and pi take it
  at their next step). It waits only while the agent shows a menu or permission prompt, where typed text could pick an
  option (the bubble says so, and it goes in once the prompt is answered), or while the agent is still starting.
  An agent herdr hasn't counted ready yet but whose terminal holds it and herdr calls idle is typed into directly once
  that lasts a full minute, longer than a CLI takes to start, so nothing waits minutes on a starting agent. Commands like
  /compact or a model change wait for the turn to end. A wait never lasts forever: after ten minutes the
  message stops standing in the way, so what you send next goes in ahead of it, and it is given back under its own words
  as not sent, with Retry. What Shepherdr itself queued (a heartbeat, a news line, an answer typed on a card, which has
  no bubble of its own) is never dropped: it keeps its place and goes in when it can.
- Startup trust and MCP approval prompts appear as choice cards, even before the first message. The card keeps the
  CLI's screen text and offers Open terminal if it cannot read the choices. Answers are checked before messages go
  in. Only task worktrees Shepherdr creates are pre-trusted in Claude Code and Codex; a space you picked still asks.
- A choice card asks one question, or several at once. Each question on a card has its own choices, its own
  description under them and its own typed answer; you answer them all and tap Send once. Every question is required
  unless its title says Optional. What reaches the agent is one line per question, each with its question. Permission,
  approval and plan cards always take a pick and then Send; a card marked ordinary sends on the choice's tap, one
  question at a time. A Shepherdr question card (`shepherdr ask`) stays open across unrelated messages until you
  answer it or tap Dismiss: Dismiss closes that card only, sends its agent a distinct dismissal event rather than an
  answer, and stays dismissed after a reload.
- A slash command you type (`/clear`, `/new`, `/compact`, `/model sonnet`, a custom one) goes into the agent's CLI as
  you typed it, once its turn is over, and the CLI runs it. The chat shows it as you typed it, and what the CLI printed
  as its answer. After `/clear` or `/new` a quiet New session line starts the new session, whose log the chat reads
  from then on. A menu or view the command opens in the terminal (`/model` alone, `/usage`) comes into the chat and is
  closed, so your next message goes in; one that asks a question (Codex's `/new`: where should the new conversation
  run?) is a card to answer, and what you write meanwhile waits for it. A command the CLI didn't run fails with Retry.
- Nothing is typed into a terminal that no longer holds the agent. If its CLI exited (the pane is back at its shell)
  or something else runs there (an editor, a pager, a test), a message is not typed: one that was meant for the agent
  waits for it and goes in first once it is back, and never holds up what you send next for more than ten minutes: after
  that the waiting message is given back with Retry. A terminal running another program is left alone, with the chat
  saying which program holds it. The app's own Terminal panel still types as you do: you see the pane there.
- Every chat shows what its agent does, calmly and in plain words (Claude Code and Codex, read from their logs). Just
  before a turn's last reply its steps sit as at most three quiet rows, each an icon for its kind (read, edit, run,
  search, web, subagent) and what it did: `Checked the task list`, `Edited 2 files: app.ts, panel.tsx  +12 −3`,
  `Ran tests: 41 passed`, `Searched the code for “review”`. Files read or changed group into one row, and the rows that
  say most (changes, test runs, failures) show first; `4 more · 5m` shows the rest. A tap on a row opens what it ran
  (the command, the path, the pattern) and its output or diff; no command line shows until then. The words come from
  the agent's own short description of a command (Claude Code's `description`), else from what the command runs
  (`git status` is `Checked git status`, `bun test` is `Ran tests`, an unknown program `Ran <its name>`), else the
  tool. While a turn runs, one quiet line in place of the typing dots says what it does now and for how long
  (`Checking the task list  12s`), coordinators' turns too (their header still says nothing of it). While work it
  started in the background runs (subagents, background shells and monitors, a headless `codex exec` or `claude -p`,
  which counts as a subagent), a small tag sits just above the message box (`1 subagent · 1 shell`), only in its own
  chat (task rows stay clean); a tap shows each piece, what it does now (its latest step, or its output's last line)
  and for how long, and each opens to its own steps or its recent output. Nothing streams by default and nothing
  flashes; a turn it answered with nothing (news it had nothing to say about) shows no rows.
- On a phone or tablet it behaves like an app: every screen it opens (a space, a task, the sidebar drawer, settings,
  search, a task's Files or Diff, an artifact) is a step back, so iOS's swipe back and Android's back go one step at a
  time (task, then space, then the sidebar) and an alert's link opens with its space behind it. Swipe from the
  left edge for the sidebar (left again to put them away), right across a task's chat or settings to go back, and down
  on a sheet's grabber to close it; each follows your finger, and a quick flick is enough. A message slid right still
  replies, and held it still reacts. Screens push and pop, sheets slide, menus spring, tasks glide between groups; with
  reduced motion they just fade. No pull to refresh: everything is live.
- On a desktop, or a tablet with a keyboard, everything works from the keyboard: press `?`. Option+↑/↓ (Alt off a
  Mac) goes to the space above or below in the sidebar, as it shows (headings and folded ones skipped), from
  anywhere, the message box too, and leaves you typing in that space's box.
- On a wide screen, drag a sidebar's inner edge to resize it (double-click resets). Hide the sidebar for more chat room
  with the button at its top or `⌘B`. Each device remembers its own.
- Split view, as Slack's: on a desktop the middle holds up to three panes side by side (as many as the window has room
  for), each a space's chat, a task's chat, an artifact or a space's tasks, with its own header and message box. Open
  one with **Open in split view** in a space's or task's ⋯, an artifact card or full screen, or a task's header ⋯, or
  `⌘`-click (Ctrl-click off a Mac) a space, a task or an artifact's title. The focused pane has a thin line along its
  top: the sidebar's selection, the lists on the right and the keys follow it, and a space picked opens in it. Drag
  the line between two panes to resize them (double-click shares the room evenly); each pane's header has **Make it
  the only one** and **Close pane**. Each device remembers its own; a phone or tablet shows one at a time, as always.
- A task's chat has a side panel, like T3 Code's: on a desktop a column right of the chat, opened with the toggle at
  the end of the task's header, resized by its edge, its tabs **Terminal**, **Files**, **Diff** and **Pull request**
  (open or shut, width and tab remembered on the device); on a phone or tablet the same items in the task header's ⋯,
  each a full-screen sheet that Back closes (on a desktop its ⋯ lists them too). Every chat's ⋯, a task's or a
  coordinator's, starts with **Search in this chat**. All of it is read only. Terminal is the agent's live herdr terminal: click
  it and every key goes in, Esc too; `Ctrl+`` ` opens it and goes back to the chat. Files lists the worktree (tracked
  files and new ones git doesn't ignore), finds one by name and shows it by its kind: Markdown as formatted text, an
  HTML page in a sealed frame, anything else as highlighted source. Diff shows what the task changed
  against where it left main, committed or not: its files as a tree with lines added and taken out, and each file's
  unified diff. Pull request shows the task's PR on GitHub (state, checks, a link), asked of `gh` on the remote's own
  host; greyed out until one is open. The server reads only that worktree: a file is read only when git lists it
  there and it really lies inside it (no `..`, no links out, nothing ignored, never `.git`). Coordinator chats have no
  panel; their terminal flips the chat, from the ⋯ menu or `Ctrl+`` `.

Every agent learns the chat lines, cards, artifacts and the `shepherdr` command from
[skill/shepherdr](../skill/shepherdr/SKILL.md); coordinators their tasks, news, merges and Autopilot from
[skill/shepherdr-coordinator](../skill/shepherdr-coordinator/SKILL.md); task agents the way from brief to merged from
[skill/shepherdr-agent](../skill/shepherdr-agent/SKILL.md). Their prompts (`server/live/prompts.ts`) say only who they are,
their space (and a home space's machine duties) or task, and which skills to read. `shepherdr help` lists the command.
