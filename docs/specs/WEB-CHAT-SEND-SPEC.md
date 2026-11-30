# Web UI: send from Chat

**Date:** 2026-11-30
**Status:** Draft
**Scope:** `internal/web`, `internal/web/static/app`, `tests/web`
**Discussion:** #3124 (step 3 of 3)

## Problem

The Chat tab can read a session but cannot answer it. Sending must use the same
guarded delivery path as `agent-deck session send --queue`, including its
transcript confirmation and durable failure states.

## Safety rules

- Use the existing send queue and worker. The web handler never types into a
  pane or presses Enter itself.
- Require the normal web token and CSRF checks. Refuse sends under
  `--read-only` and `[web] mutations_enabled = false`.
- Give each message a client id. A retried request keeps that id and returns
  the original queue record instead of sending twice.
- Keep composer text until the server accepts the send. A lost or failed
  response leaves it unchanged. A manual retry reuses the client id.
- Never retype, clear, press Enter again or resend after an unconfirmed send.
  A queue record whose outcome is unconfirmed is never typed again by the
  worker.

## Routes

`POST /api/sessions/{id}/send` accepts `{"text":"...","client_id":"..."}`.
The client id is required and contains 8 to 64 letters, digits, `_` or `-`.
Text is limited to 64 KiB to bound queue records and tmux delivery size. The
queue key is `web-send:{session_id}:{client_id}`. A new or repeated request
returns 202 with `send_id` and `state`. Invalid input returns 400, an unknown
session 404, a stopped session 409, disabled mutations or read-only mode 403,
a missing token 401, and a failed CSRF check 403. The normal mutation rate
limit returns 429.

`GET /api/sessions/{id}/send-status` returns up to 20 records for this session,
newest last. Unfinished records are prioritized, then recent finished records
fill the remaining space. Each record includes its id, client id when present,
state, final flag, message, error text and queue timestamps. It returns 200,
or 404 for an unknown session. Responses are not cached.

Only local sessions are in scope for these routes.

## PRs

| # | PR | Contents |
|---|---|---|
| 1 | Send from Chat, local | Queue routes, idempotent composer, send status rows |
| 2 | Codex approval card | Existing `session approve` path and Codex prompt parser in `internal/send` |
| 3 | Claude approval and survey card | Installed hooks, with the pane checked before any key is sent |
| 4 | Remote send | Queued send over the existing SSH runner |

Drafts, desktop composer take-over, dismissing failed sends and attachments
are separate work.
