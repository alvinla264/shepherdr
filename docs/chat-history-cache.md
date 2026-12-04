# Chat history caches: Pi, Claude Code and Codex

Transcripts are authoritative. The existing `Chats.pull` / yielding `readOn` seam now schedules all three supported
chat readers; it does not add other Herdr readers. A synchronous startup/pull only stats files and schedules work.
One chat retains at most 2,000 recent events in file order, **across** files and harness switches. Older history is
request-local. The same rebuilding/error and generation-bound paging UI applies to every harness.

## Shared validation and work

`readers/history.ts` owns descriptor/path snapshot validation, SHA-256 prefix verification, JSONL assembly,
atomic disposable cache writes, quotas and pagination. Each scheduled piece reads at most about 2 MiB; fragments
remain bytes until a complete newline-terminated record is available, including UTF-8 and CRLF. A single JSON parse
is indivisible. No transcript is parsed at startup. Missing, malformed, unsupported, oversized or unreadable cache
entries are misses; cache write failure still permits history viewing.

A cache hit requires the exact path/device/inode/size/nanosecond mtime/ctime and bounded edge fingerprint. On a
metadata change the file's visible events and totals clear immediately. A growing file can reuse its checkpoint
only after background SHA-256 verification of **all** cached source bytes, including an incomplete final line.
Parsing resumes at the last complete line, so a partial record is reread, not lost or parsed twice. Replacement,
shrinkage, same-size rewrite or a failed prefix check rebuilds only that file. Every piece checks the named path
and open descriptor before and after reading; publication checks the source again. A change cancels that generation.
Old cursors reset rather than mix snapshots. Unrelated files keep their valid caches.

## Reader-specific replay invariants

| Reader | Complete-record checkpoint | Safe recent/older replay |
| --- | --- | --- |
| Pi | Existing `session` and `ended` booleans. | Existing reverse scanner resolves assistant retry/turn-start state from a preceding user/assistant boundary or BOF. No Pi disk schema change: its derived turn-flow/activity context stays in memory, and a window that cannot prove ownership replays forward while messages show as verified. |
| Claude Code | Session flag, last 20 split-reply texts, asked/open question IDs and open question items, ended flag, slash-command deduplication, pending steps/seen tools and task-output folder. Maps/Sets serialize as arrays. | A user message, `end_turn` or `turn_duration` does **not** reset these dependencies. Only BOF or a validated checkpoint is safe. Repeated agent/usage IDs replace their original position; token totals use deltas, not repeated-usage sums. |
| Codex | Session flag, asked/open questions and their sync-output/async-next-user resolution mode and items, pending calls, and the persistent `item_completed` mode. | `task_started`/`task_complete` are not resets: a question/call may cross them and completed-item mode survives. Only BOF or a validated checkpoint is safe. |

Verified recent events come first, never the beginning of an unfinished forward scan. An unchanged cache restores
its recent window without a transcript parse. Pi keeps its bounded reverse-first cold path. **For cold Claude/Codex
files without a verified checkpoint, recent publication is deferred while a yielding BOF replay establishes real
context.** The screen stays rebuilding, rather than guessing a suffix's question/answer, split-reply or tool state.
Append replay similarly publishes once its verified continuation reaches the snapshot end. There is no speculative
Pi-style turn cut for these formats. This is deliberately conservative: cold latency can span the full background
rebuild, but never a startup full parse or a misleading old beginning.

Claude/Codex old pages use a yielding request-local BOF replay, retaining only the requested page and replacement
anchors. Replay continues to the snapshot end because a later split record may update a reply whose original
position is on that page. This trades old-page latency for correctness; the existing loading indicator remains on
while the request runs. Cursors address the **original record offset and event index**, preserving cuts inside a
record. A verified EOF checkpoint also settles answers outside a question's page and preserves pending questions
outside the recent cap. On-demand handoff reads the first human constraints separately; it does not substitute
late messages from the recent window. A nonempty chat search automatically follows the same older-page cursors,
shows Searching history until that walk finishes, and searches the merged view-local messages. A page error says
Search incomplete rather than falsely reporting No matches.

## Versioning and mixed harnesses

Pi keeps `cache/pi-history-v1` and its version-1 envelope/payload, with its old compatibility import. New disposable
`cache/claude-history-v1` and `cache/codex-history-v1` entries use the same integrity-checked envelope plus a reader
tag and replacement ownership anchors (first byte/event position, and previous usage amount), plus derived activity/turn-flow state. Reader checkpoints
and derived context are independently validated before restore; entries lacking the new context are misses.
The context retains a still-open turn's tool steps and running jobs even if their source records leave the recent
cap. Closed turns survive only while a retained prompt/reply refers to them; opening an older turn or output uses
a yielding request-local replay. This is derived activity state, not an unbounded retained transcript event array.
Flow summaries preserve human/agent ownership and landed replies for typing/pending-turn decisions; a rebuild
with no verified flow reports an unknown turn instead of guessing one finished. Pi carries the same in-memory
context only, so its v1 payload shape and append checkpoint are untouched.
A future incompatible adapter change must bump that reader's cache
namespace/version; never migrate transcript, chat or task storage. Oversized state is simply not persisted.

The chat's ordered log list selects each file's own reader, not the current agent's harness. Quotas reserve space
newest-first; a cold newest file cannot make an old harness's beginning appear current. While a known small
Claude/Codex file revalidates, its last verified count reserves space without discarding another file's unchanged
visible window. A growing quota restores that file's independently validated disk window, not a needless BOF
reparse. Aggregate cursors bind the
whole ordered file list and every file generation. Displacing already visible events when quotas shrink advances
a file's in-memory cursor revision too: a page issued while the newer file was rebuilding must reset, not skip
the displaced span. Quota growth remains overlap-safe. A rewrite resets the open view's cursor but does not invalidate
other file caches. Captured job paths are projected at the Chats seam, including older pages, not persisted into
source caches.

## CI evidence

`history-checkpoints.test.ts`, `history.test.ts` and `history-startup.test.ts` exercise reader continuity, large
54 MiB fixtures, piece accounting, cold/warm startup, per-file invalidation, prefix rewrite plus append, partial
UTF-8/CRLF lines, cache failures, split replies/usage, mixed-harness pagination, stable IDs/search and handoff.
`layout-chat-search.test.ts` covers automatic paging/search progress for all three harnesses and failed searches.
`pi-history.test.ts` and `pi-startup.test.ts` cover Pi's in-memory flow beyond the cap, old-turn replay and the
unchanged v1 payload; `history-startup.test.ts` covers long pending Claude/Codex turns and running jobs across
the cap and a warm restore.
Existing Pi regression coverage remains in place. Tests and performance fixtures run only in CI; locally only
`bun run typecheck` is permitted. Cold Claude/Codex suffix acceleration and indexed old-page seeking are not claimed.
