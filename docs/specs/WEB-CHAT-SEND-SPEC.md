# Web UI: send from Chat

**Date:** 2026-11-30
**Status:** Draft
**Scope:** `internal/web` (two routes), `internal/web/static/app` (composer), `tests/web`
**Discussion:** #3124 (step 3 of 3)

## Problem

Step 2 ([WEB-PHONE-VIEW-SPEC.md](WEB-PHONE-VIEW-SPEC.md)) made the Chat tab
show what an agent said, on the desktop and on a phone. To answer, the user
still has to open Terminal and type into the pane. On a phone that means the
soft keyboard on a narrow xterm. Step 3 lets the user answer from Chat.

## Safety rules

- Every send goes through the existing send queue (`internal/sendqueue`), the
  same path as `agent-deck session send --queue`. The web server never types
  into a pane itself and never runs a shell command.
- A send is idempotent per message. The browser makes a `client_id` for each
  message, and the queue key is the session and that id. A retried POST gets
  the record the first one made and never queues the message twice.
- After a send the browser does not confirm, it never retypes the text, never
  clears the agent's composer, never presses Enter again and never resends on
  its own. It keeps the text and shows the error. Only the user retries, with
  the same `client_id`.
- The worker types only while an input prompt shows (`RequireInputPrompt`),
  because the user may not see the pane.
- The routes need the token and pass the CSRF check like every other route.
  `--read-only` and `[web] mutations_enabled = false` refuse a send. Tests
  cover each of these.

## Routes

`POST /api/sessions/{id}/send` with `{"text": "...", "client_id": "..."}`.

| Status | When |
|---|---|
| 202 | Queued, or already queued under this `client_id`. Body: `send_id`, `client_id`, `state`, `final`, `created`, and `warning` when the worker did not start |
| 400 | Bad JSON, empty text, text over 64 KiB, `client_id` not 8 to 64 of `A-Z a-z 0-9 _ -` |
| 401 | Token missing or wrong |
| 403 | `--read-only`, mutations off, or the CSRF check failed |
| 404 | No local session with this id |
| 405 | Not POST |
| 409 | Session not running, its tool takes no typed prompt, or the `client_id` was used for other text |
| 429 | Mutation rate limit |

64 KiB is far above a typed or dictated message. It keeps one request from
queueing a huge paste into a pane.

`GET /api/sessions/{id}/send-status` lists the session's 20 newest sends,
oldest first: `send_id`, `client_id` (for a web send), `sender`, `state`,
`final`, `settled`, `reason`, `message`, `landed_row_id`, `created_at`,
`updated_at`. It answers in read-only mode too.

## Composer

Under the chat, only for a local session with mutations on. Enter sends on a
desktop and Shift+Enter is a newline. On a touch screen Enter is a newline and
the button sends. The text stays in the box until the server answers 202.

Below the transcript the chat shows the session's unfinished web sends. It
reads `send-status` once when Chat opens, then every 2 s while one it shows is
unfinished, and stops when none are or Chat leaves the screen. A send leaves
the list once it lands or its text shows in the timeline. A failed one stays
with its reason until the page reloads. A send that was already final when
the page loaded is not shown.

## PRs

| # | PR | Contents |
|---|---|---|
| 1 | Send from Chat, local sessions | the two routes, the composer, pending and failed send rows, this spec |
| 2 | Codex approval card | over the existing `session approve` path and the Codex prompt parser in `internal/send` |
| 3 | Claude approval and survey card | from the installed hooks, confirmed against the pane before any key |
| 4 | Remote send | over the SSH runner |

## Out of scope for PR 1

Drafts, taking over the composer from the desktop, dismissing failed sends,
approval cards, remote send, attachments.
