# Pi transcript history cache

Transcripts remain authoritative. This is a new disposable local cache, not a migration of chat logs or agent records.
The shared implementation and Claude Code/Codex checkpoint invariants are in [Chat history caches](chat-history-cache.md).

## File-local schema and validation

`cache/pi-history-v1/<sha256(path, device, inode)>.json` stores version, absolute source path, device/inode,
size and nanosecond mtime/ctime, SHA-256 of the complete source snapshot, complete JSONL offset, Pi parser state,
a recent event window (with source byte offsets), a byte/event cursor and token total. Writes use a temporary file
and atomic rename; missing, corrupt, oversized or unsupported entries are cache misses. Cache I/O failure never
changes the transcript or prevents reading it. No old stored format is changed or imported.

Exact fingerprint metadata restores a cache without parsing transcript contents. Changed metadata clears that
file's visible events before any read. A growing file may reuse its cached prefix only after its SHA-256 has been
verified in background pieces; otherwise it rebuilds. Rewrites, replacement, shrinkage, read errors and failed
fingerprints invalidate only that file. Path and open-descriptor identity are checked before and after work; a
concurrent change discards that piece and restarts against the new snapshot. Cached events are never published
while their source is unverified.

## Work and recent history

All Pi I/O starts in the existing Chats `PIECE`/`readOn` background loop, at most 2 MiB per scheduled piece.
A reverse scanner prioritizes the newest complete records. The initial reverse search budget is 8 MiB; work that
needs more bytes continues across scheduled pieces, with the rebuilding indication still visible. It does not
skip oversized records or guess the parser state at a cut: it finds a preceding user/assistant turn boundary (or
BOF) before publishing. A JSONL record may span any number of pieces; UTF-8 is decoded only once the line is whole.
One JSON record's parse is indivisible, but reads and long-line assembly yield between pieces.

A separate forward rebuild computes the complete snapshot digest, summary and parser checkpoint, retaining only
the recent window. It is never used to display the old beginning of a large file as if it were recent. Append
validation reuses a valid prefix/checkpoint and parses only its new tail. Totals remain visibly rebuilding until
verified. Incomplete final lines are not parsed, and are reread from their start after append. A file change during
any job cancels that generation; a new generation starts from the new source, never a mixture of snapshots.

Chats retain at most 2,000 recent events across all Pi, Claude Code and Codex files, in transcript order, including
harness switches. Each file cache is independently useful, so one 54 MiB rewrite cannot invalidate other chats.

## Pagination and screen

The recent chat response supplies rebuilding/error status and a generation-bound cursor for its oldest event.
An older page scans backwards on demand, at most 2 MiB per event-loop turn, and returns up to 500 older events in
forward order. Cursors include an event index within a JSONL record so a page boundary cannot lose a turn marker,
usage event or message from that record. The server validates cursors against the chat's own files and current
generation. A change rejects the cursor and clears old displayed pages instead of mixing stale history with new.
A page also owns Shepherdr's own posts (update cards, question cards, artifacts, secrets) older than its newest
transcript event, so a card keeps its place among messages that are older than it; the page says which of its
messages came from the transcript, and the browser keeps the recent copy for those (the window can grow) and the
page copy for posts (an older page is where a post's place among old messages is known). A reaction read in a newer
window or page is reapplied to the page that has the message it targets, since a reaction is usually newer than
what it reacts to.
The browser requests a page near the top or on an explicit Load older history button, shows Loading older history,
deduplicates overlapping recent messages, and preserves a visible message anchor when prepending. Older pages
belong to the open browser view, not the server's retained recent window.

## Verification

Regression seams: Pi parser checkpoint continuity; file cache/pagination through real temporary JSONL files;
Chats startup with multiple agents and independent caches; UI pagination and status through the chat screen.
Include 54 MiB same-size rewrites, prefix-only rewrite plus append, truncation, inode replacement, partial lines,
UTF-8/CRLF boundaries, long lines crossing budgets, changes during rebuild/page reads, cache corruption/version
misses, failure isolation, append checkpoint continuity, event cap and page order. Tests and performance probes
must not run on the live machine; only `bun run typecheck` runs here. CI supplies executable regression evidence.
