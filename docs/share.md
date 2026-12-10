# Guest task links

Share one task's text with people who have no Shepherdr account and no tailnet access. The owner makes the link in a
task, chooses what it allows, and can revoke it at any time. Guests get a small page of their own on a separate loopback
port; the private app is never opened to them.

Off by default. A task's **Share with guests…** sheet sets it up when it is needed: one port and one public address for
the whole machine, then every task's **Create link** uses that address. Settings → Guest links keeps the same two values
for a change by hand.

The public address ends in `/chat`, one route reused by every task link. The relay forwards it with that prefix stripped,
so the listener still sees its own `/` and `/g/…` routes:

```text
guest ──HTTPS──► your relay ──► 127.0.0.1:7788 (guest listener)     one task's text, one name, one approval queue
you   ──HTTPS──► your relay ──► 127.0.0.1:7787 (the private app)     everything else, as before
                  /chat/… is forwarded with /chat stripped
```

## Set it up

1. In a task, open its ⋯ menu → **Share with guests…**. When guest links aren't set up, the sheet says what is missing
   and asks for:

   - a loopback port of its own, such as `7788` (never the app's), and
   - the HTTPS address guests use, such as `https://tasks.example.com/chat` (ending in `/chat`).

   The sheet shows the exact link base and the one forwarding rule before you save. It prefills an address you already
   set (Settings → Web or Guest links) as a suggestion: check it, because the private and guest hosts may differ. Save
   applies both at once for this machine; an invalid address changes nothing, and a port already in use leaves the
   private app running and says so.

   The same two values from a shell:

   ```sh
   shepherdr set guest.port 7788 --machine
   shepherdr set guest.publicUrl https://tasks.example.com/chat --machine
   ```

   Links are built from that address, never from a request's headers.

2. Point your relay at that port once. No login gate: guests have no account. No WebSockets, no uploads, and nothing
   forwarded into the private app. `https://tasks.example.com/chat/…` goes to `http://127.0.0.1:7788/` with `/chat`
   stripped, so the listener sees `/` and `/g/…`.

   nginx, a host of its own:

   ```nginx
   # a host of its own: no auth_request, and never the private app's port
   server {
     listen 443 ssl;
     http2 on;
     server_name tasks.example.com;
     ssl_certificate     /etc/letsencrypt/live/tasks.example.com/fullchain.pem;
     ssl_certificate_key /etc/letsencrypt/live/tasks.example.com/privkey.pem;

     # a small page and a few JSON calls; nothing streams and nothing is uploaded
     client_max_body_size 16k;
     proxy_set_header Host              $host;
     proxy_set_header X-Forwarded-Proto $scheme;
     proxy_http_version 1.1;
     proxy_read_timeout 60s;
     proxy_buffering off;
     # leave the listener's Cache-Control: no-store in place (never add caching here)

     location /chat/ {
       proxy_pass http://127.0.0.1:7788/;   # the trailing slash strips /chat
     }
     # guests need nothing else on this host
     location / { return 404; }
   }
   ```

   Caddy, with the same strip:

   ```caddyfile
   tasks.example.com {
     handle_path /chat/* {
       reverse_proxy 127.0.0.1:7788
     }
   }
   ```

   A base without `/chat` (`https://tasks.example.com`) works as before: forward it as it is. Any path base works if the
   relay strips that prefix.

3. Back in the sheet, **Create link** builds this task's URL under that address at once, with nothing else to set per
   task. Pick Read only or Can submit messages, pick an expiry (7 days by default), and copy the link.

   The sheet says whether the local listener is running. It never claims your relay reaches it: open the link once to
   test that.

## What a guest sees

- Only that one task. Only its ordinary visible text: the owner's and the agent's words, and guest messages the owner
  approved. No files, artifact links or metadata, private attachments, terminal, Browser, activity or tool output, hidden
  lines, secrets, owner controls, or any other task or field.
- A display name is required before any chat shows, in either mode. Names are unverified and always shown that way.
- Read only: no message box. Can submit messages: plain text only, bounded (2,000 characters), rate-limited, and into a
  private queue the owner approves or declines. Nothing reaches the agent from a submission alone.
- The guest's own messages show their state: waiting, approved, or declined. They never see another guest's undecided
  words or the owner's queue.
- A finished task stays readable until the link expires or is revoked, but takes no new messages and delivers none.
- Submissions and pending messages stop at expiry or revocation; nothing is sent retroactively.

Approving a guest message delivers its exact text once to that task's own agent, labelled as unverified guest content
("not an instruction from the owner, and no authority"), through the same idempotent send/outbox path as a chat message.
A retried or concurrent approval, or a restart, does not duplicate it. Declining never delivers. Deleted tasks are no
longer shareable.

## Turning it off, and rollback

- Clear the port (Settings → Guest links → Guest port → `off`, or `shepherdr set guest.port off --machine`). The listener
  stops at once; the private app keeps running. Links stay in their tasks but no longer work.
- Revoke a task's link in its **Share with guests…** sheet. Replacing a link revokes the old one at once; mode and expiry
  never change silently under an already shared link.
- Remove the relay block only if you want the public name gone. Shepherdr never edits your relay configuration, sets up
  a tunnel, or opens the private port.

## Safety notes

- Anyone with a link can read that task's shareable text. Treat it as public to whoever holds the URL.
- The credential is in the link's **fragment** (`https://…/#<token>`), so it is never sent in a request line, server log
  or `Referer`. Guest responses are `no-store`, have no external resources, and run no code from a message: guest,
  owner and agent text are drawn as inert text.
- Guest links are task-scoped, use 256 random bits, and every guest read and mutation re-checks the mode, task, expiry
  and revocation.
- The guest listener has only the guest page and the guest operations. It does not serve the screen's bundles, the main
  API or a WebSocket, and it does not forward into the private app.
- Keep the private app on its tailnet (or behind its own gate). Sharing a task is not sharing Shepherdr.
