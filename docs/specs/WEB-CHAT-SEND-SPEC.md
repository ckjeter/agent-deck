# Web UI: send from Chat

**Status:** Draft
**Discussion:** #3124 (step 3 of 3)

## Problem

Chat can show a session's transcript. To reply, users still have to switch to
Terminal, including on a phone.

## Safety

- Send through the existing queue and worker. Follow the same token, CSRF and
  mutation checks as other web POSTs. Sending is disabled with
  `--read-only` or `[web] mutations_enabled = false`.
- The worker waits for an available input prompt. After an unconfirmed send,
  it must never retype, clear the prompt, press Enter again or resend.
- Retain the text until HTTP 202. A user can retry the same POST with the same
  client ID. The queue returns the original record for that ID while the
  record is retained. Chat status polling only reads the queue.

## Routes

- `POST /api/sessions/{id}/send` accepts `text` and `client_id` for a local
  session. It returns 202 with `send_id` and `state`. The 64 KiB text limit
  accommodates pasted prompts and bounds queue record size.
- `GET /api/sessions/{id}/send-status` returns up to 20 recent records for
  the session, oldest first. Each includes its state, final flag, reason when
  available and timestamps.

## PRs

| # | PR | Contents |
|---|---|---|
| 1 | Send from Chat | Local session composer, queue and status routes |
| 2 | Codex approval card | Existing `session approve` path and Codex prompt parser in `internal/send` |
| 3 | Claude approval and survey card | Read installed hooks and confirm against the pane before sending any key |
| 4 | Remote send | Existing SSH runner |
