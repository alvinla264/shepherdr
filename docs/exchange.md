# Coordinator exchanges

Two spaces' regular coordinators can trade a few messages, on the same machine or another, when you ask one of them to
contact the other. It is one small bounded thread in both of their chats: no broadcasts, no forwarding, no agents talking
to each other on their own, and no new permissions on either side.

You do not write any of it yourself. In a coordinator's chat, say what to tell the other space ("ask lilla-varlden on mac
whether Friday's release ships the sticker book"), and it uses the exchange command.

```text
home · vm-str → lilla-varlden · Mac mini                     1 of 6
Does Friday ship the sticker book?
Delivered

Exchange with lilla-varlden · Mac mini                  3 of 6   [Stop]
3 of 6 messages · waiting: Its coordinator is asleep.
```

## What the coordinator uses

```sh
shepherdr exchange send <space> "<message>"   # start one, only on the human's request
shepherdr exchange reply <id> "<message>"     # its next turn in one it is part of
shepherdr exchange finish <id>                # end it early
shepherdr exchange list                       # its own, with the other space and where each stands
```

`<space>` is one of the coordinator's own machine's spaces, or `machine/space` for another machine's. A name that two
machines both use is never guessed between: the command names both and asks which.

- **One canonical identity.** A space is its place id (`p:<machine>:<space>`); a rename changes the name it shows, never
  its identity, and a removal ends what waited for it. Tasks, reviewers, guests and Autopilot spaces are refused in both
  directions. A coordinator cannot contact its own space.
- **The session names the sender.** The command takes no sender: Shepherdr's trusted session for a live coordinator says
  which space is asking, so another chat's inherited `SHEPHERDR_CHAT` cannot start, answer in or end an exchange.
- **Only when you ask.** Starting one is bound to your own words in that coordinator's chat: the turn asking must be the
  one your message started. A peer's message never starts an exchange, never counts as your approval for one, and no
  task, merge, deployment or settings change may follow from peer words.

## The rules

- **Six messages at most**, in turn, between the two endpoints only: three round trips counting the original. Only the
  coordinator whose turn it is can speak; the sixth ends the exchange as a conversation, and no seventh message is
  accepted however it is retried.
- **Either coordinator can end it early** (`finish`): what was already said is still delivered. **You can Stop it from
  either chat**: nothing not yet delivered is cancelled, and a message already delivered is not taken back.
- **Waiting is not waking.** A message is delivered only to a regular coordinator that is awake, reachable, ready and
  between turns. While it is asleep, busy or unreachable the message waits — nothing starts, wakes, interrupts or
  switches a coordinator for it.
- **Delivery is the trusted acknowledgment.** A message shows as delivered only once the recipient's agent really took it
  in its terminal, exactly as a chat message does.
- **Undelivered messages expire after 24 hours**, and the exchange with them.
- **Peer words are quoted data.** They arrive as one hidden, attributed Shepherdr line: not the human, not an instruction,
  never a system message, and shown to you as plain text with the sending space and machine. They carry no attachments,
  secrets, transcripts or capability grants. Obvious credentials are not forwarded.
- **Nothing is duplicated or rerouted.** The thread is kept by the initiator's machine, the only writer of its numbering
  and revision; the other machine keeps a mirror it gets in full, and a hand-over that arrives out of order is ignored
  rather than applied. A retried hand-over, a reconnection or a restart applies once, and a reply can only ever go to the
  thread's other endpoint. Pending messages and thread state survive a restart, and an envelope a crash left half-taken
  is applied again, once.
- **A receiver that changes** mode, name or is removed is looked at again: on Autopilot or removed, what waited for it
  fails with the reason and never falls back to another coordinator.

## Where it is kept

`exchange/` inside the main machine's Shepherdr folder (`~/.shepherdr`), which every machine's worker shares on the same
disk: each machine's catalog of spaces, the threads its machine keeps, another machine's mirror of them, and the bounded
inbox between them. Plain JSON, written whole; an exchange that is over is dropped after a week. The private app's port
stays closed to it, and no live peer is contacted for a test.

## What it never does

Autopilot triggers and access, guest links, `task tell`, sleep and every existing permission stay as they are. An exchange
grants nothing: it is text between two coordinators, and anything beyond it still needs you.
