import { html } from 'htm/preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { authHeaders } from './api.js'
import { chatRows } from './chatRows.js'
import { renderMarkdown } from './miniMarkdown.js'
import { mutationsEnabledSignal, readOnlySignal } from './state.js'

function appendChanges(previous, data) {
  const byId = new Map(previous.map(row => [row.id, row]))
  for (const row of data.turns || []) byId.set(row.id, row)
  for (const patch of data.updates || []) {
    const row = byId.get(patch.id)
    if (!row) continue
    if (patch.queued === false && patch.ts) byId.delete(row.id)
    byId.set(row.id, { ...row, ...patch, meta: { ...row.meta, ...patch.meta } })
  }
  for (const id of data.removed || []) byId.delete(id)
  return [...byId.values()]
}

function Bubble({ row }) {
  if (row.type === 'assistant') return html`<div class="cc-md">${renderMarkdown(row.body || '')}</div>`
  if (row.type === 'user') return html`<div class="chat-user">${row.body}</div>`
  if (row.type === 'tool') {
    const summary = [row.title || row.kind, row.summary].filter(Boolean).join(' · ')
    if (!row.body) return html`<div class="chat-tool">${summary}</div>`
    return html`
      <details class="chat-tool">
        <summary>${summary}</summary>
        <pre>${row.body}</pre>
      </details>`
  }
  const line = (row.title || row.body || row.kind || '').split('\n')[0]
  return html`<div class="chat-note">${line}</div>`
}

const POLL_MS = 2000
const MAX_POLL_MS = 30000
const SEND_TIMEOUT_MS = 15000

function newClientId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
}

// Keep a send this page saw unfinished, so it stays shown once it fails.
// One already final on its first read belongs to an earlier page.
function mergeSends(previous, incoming) {
  const byId = new Map(previous.map(s => [s.send_id, s]))
  for (const s of incoming) {
    const old = byId.get(s.send_id)
    if (old || (!s.final && s.sender === 'web')) byId.set(s.send_id, { ...old, ...s })
  }
  return [...byId.values()]
}

const delivered = s => s.state === 'landed' || (s.final && s.state === 'submitted')

function inTimeline(send, rows) {
  const since = Date.parse(send.created_at) - 2000
  return rows.some(row => row.kind === 'user' && ((send.landed_row_id && row.id === send.landed_row_id) ||
    (row.ts && Date.parse(row.ts) >= since && (row.body || '').trim() === (send.message || '').trim())))
}

function sendLabel(s) {
  if (s.state === 'failed') return 'Not sent' + (s.reason ? ': ' + s.reason : '')
  if (s.state === 'cancelled') return 'Cancelled'
  if (s.final) return 'Typed, but not confirmed. Check Terminal before sending it again.'
  if (s.state === 'queued') return 'Queued until the session is ready'
  if (s.state === 'typing') return 'Sending…'
  return 'Typed, waiting for the session'
}

// useSendStatus reads the session's sends once when enabled, then polls
// while one this page shows is unfinished. The effect cleanup stops it.
function useSendStatus(path, enabled) {
  const [sends, setSends] = useState([])
  const [checked, setChecked] = useState(false)
  const [statusOff, setStatusOff] = useState(false)
  const checkedOnce = useRef(false)
  const polling = enabled && !statusOff && (!checked || sends.some(s => !s.final))

  useEffect(() => {
    if (!polling) return
    const controller = new AbortController()
    let delay = POLL_MS
    let timer = null
    async function read() {
      try {
        const res = await fetch(path + '/send-status', { headers: authHeaders(), signal: controller.signal, cache: 'no-store' })
        if (res.status >= 400 && res.status < 500) {
          if (!controller.signal.aborted) setStatusOff(true)
          return
        }
        const data = res.ok ? await res.json() : null
        if (controller.signal.aborted) return
        delay = data ? POLL_MS : Math.min(delay * 2, MAX_POLL_MS)
        if (data) setSends(previous => mergeSends(previous, data.sends || []))
      } catch {
        delay = Math.min(delay * 2, MAX_POLL_MS)
      }
      if (controller.signal.aborted) return
      checkedOnce.current = true
      setChecked(true)
      timer = setTimeout(read, delay)
    }
    if (checkedOnce.current) timer = setTimeout(read, POLL_MS)
    else void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [polling, path])

  const accepted = send => setSends(previous => mergeSends(previous.filter(s => s.send_id !== send.send_id), [send]))
  return [sends, accepted]
}

function ChatComposer({ path, onAccepted }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(null)
  const request = useRef(null)

  useEffect(() => () => {
    const controller = request.current
    request.current = null
    controller?.abort()
  }, [])

  async function send() {
    const body = text
    if (!body.trim() || request.current) return
    // A retry of the same text reuses its client_id, so the server queues it at most once.
    if (pending.current?.text !== body) pending.current = { text: body, id: newClientId() }
    const controller = new AbortController()
    request.current = controller
    // Cleared in finally, which also runs when unmount aborts the request.
    const timeout = setTimeout(() => controller.abort('timeout'), SEND_TIMEOUT_MS)
    setSending(true)
    setError('')
    try {
      const res = await fetch(path + '/send', {
        method: 'POST', headers: authHeaders(), signal: controller.signal,
        body: JSON.stringify({ text: body, client_id: pending.current.id }),
      })
      const data = await res.json().catch(() => null)
      if (res.status !== 202 || !data?.send_id) throw new Error(data?.error?.message || 'the server answered ' + res.status)
      pending.current = null
      onAccepted({ sender: 'web', message: body, created_at: new Date().toISOString(), ...data })
      setText('')
      if (data.warning) setError(data.warning)
    } catch (e) {
      if (request.current === controller) {
        setError(controller.signal.aborted
          ? 'No answer from the server. Press Send to try again. It will not be sent twice.'
          : 'Not sent: ' + (e.message || 'network error') + '. Press Send to try again.')
      }
    } finally {
      clearTimeout(timeout)
      if (request.current === controller) {
        request.current = null
        setSending(false)
      }
    }
  }

  function onKeyDown(e) {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return
    if (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) return
    e.preventDefault()
    void send()
  }

  return html`<form class="chat-composer" onSubmit=${e => { e.preventDefault(); void send() }}>
    ${error && html`<p class="chat-composer-error" role="alert">${error}</p>`}
    <div class="chat-composer-row">
      <textarea aria-label="Message" rows="2" placeholder="Message this session" value=${text} readOnly=${sending}
        onInput=${e => setText(e.currentTarget.value)} onKeyDown=${onKeyDown}/>
      <button type="submit" class="chat-send-button" disabled=${sending || !text.trim()}>${sending ? 'Sending…' : 'Send'}</button>
    </div>
  </form>`
}

export function SessionChat({ sessionId, remoteName, active }) {
  const [rows, setRows] = useState([])
  const [notice, setNotice] = useState('')
  const [waiting, setWaiting] = useState(false)
  const [visible, setVisible] = useState(document.visibilityState === 'visible')
  const list = useRef(null)
  const scrollAfterRender = useRef(null)
  const fillPane = useRef(null)
  const cursors = useRef({ through: '', before: '' })
  const prefix = remoteName ? '/api/remotes/' + encodeURIComponent(remoteName) : '/api'
  const base = prefix + '/sessions/' + encodeURIComponent(sessionId)
  const path = base + '/timeline?'
  // Remote send is not built yet, so a remote session stays read-only.
  const canSend = !remoteName && mutationsEnabledSignal.value && !readOnlySignal.value
  const [sends, accepted] = useSendStatus(base, canSend && !!active && visible)
  const shown = sends.filter(s => !delivered(s) && !inTimeline(s, rows))

  useEffect(() => {
    const changed = () => setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', changed)
    changed()
    return () => document.removeEventListener('visibilitychange', changed)
  }, [])

  const sendCount = sends.length
  useLayoutEffect(() => {
    if (sendCount && list.current) list.current.scrollTop = list.current.scrollHeight
  }, [sendCount])

  useLayoutEffect(() => {
    const restore = scrollAfterRender.current
    if (restore) restore()
    scrollAfterRender.current = null
    fillPane.current?.()
  }, [rows])

  useEffect(() => {
    if (!active || !visible || notice) return
    const controller = new AbortController()
    const el = list.current
    const cursor = cursors.current
    let busy = false
    let older = false
    // Failed polls back off from 2 s to 30 s. A good read resets the delay.
    let delay = POLL_MS
    let timer = null
    let stopped = false

    async function read() {
      if (stopped || busy || controller.signal.aborted || document.visibilityState !== 'visible') return
      busy = true
      const paging = older && !!cursor.before
      const tail = !paging && !cursor.through
      const query = paging ? { before: cursor.before, limit: 60 } : tail ? { tail: 60 } : { since: cursor.through }
      let resync = false
      let failed = true
      try {
        const res = await fetch(path + new URLSearchParams(query), {
          headers: authHeaders(), signal: controller.signal, cache: 'no-store',
        })
        if (res.status === 401 || res.status === 403) {
          stopped = true
          if (!controller.signal.aborted) setNotice('Not authorized to read chat. Sign in again, then reopen Chat.')
          return
        }
        const data = await res.json()
        if (controller.signal.aborted) return
        // A new session has no transcript yet. Keep the regular pace until it does.
        if (res.status === 404 && tail) {
          failed = false
          setWaiting(true)
          return
        }
        if (!res.ok) {
          if (res.status === 409 && data.error?.code === 'RESYNC_REQUIRED' && !tail) {
            cursor.through = cursor.before = ''
            older = false
            resync = true
          } else if (res.status === 503 && data.error?.code === 'RECALL_DISABLED') {
            setNotice('To read chat, set [recall] enabled = true in config.toml.')
          } else if ((tail && res.status === 400) || res.status === 501) {
            setNotice('No chat for this session. Use Terminal.')
          }
          return
        }
        failed = false
        setWaiting(false)
        if (tail || paging) cursor.before = data.before_cursor || ''
        if (!paging) cursor.through = data.through_cursor
        const turns = data.turns || []
        if (paging) {
          older = false
          if (!turns.length) return
          const height = el.scrollHeight
          scrollAfterRender.current = () => { el.scrollTop += el.scrollHeight - height }
          setRows(previous => [...turns, ...previous])
        } else if (tail || turns.length || data.updates?.length || data.removed?.length) {
          if (el.scrollHeight - el.scrollTop - el.clientHeight <= 64) {
            scrollAfterRender.current = () => { el.scrollTop = el.scrollHeight }
          }
          setRows(previous => tail ? turns : appendChanges(previous, data))
        }
      } catch {
        // Keep the current page and cursor. The next poll retries this read.
      } finally {
        busy = false
        // A page of older rows leaves the poll delay alone. A failed one must not hold back the since polls.
        if (!paging) delay = failed && !resync ? Math.min(delay * 2, MAX_POLL_MS) : POLL_MS
        else if (failed) older = false
        if (resync) void read()
      }
    }

    async function poll() {
      await read()
      if (!stopped && !controller.signal.aborted) timer = setTimeout(poll, delay)
    }

    function onScroll() {
      if (el.scrollTop > 0 || !cursor.before) return
      older = true
      void read()
    }

    // A first page shorter than the pane has no scroll to reach the top.
    fillPane.current = () => {
      if (!controller.signal.aborted && cursor.before && el.clientHeight > 0 && el.scrollHeight <= el.clientHeight) {
        older = true
        void read()
      }
    }
    void poll()
    el.addEventListener('scroll', onScroll)
    return () => {
      fillPane.current = null
      clearTimeout(timer)
      controller.abort()
      el.removeEventListener('scroll', onScroll)
    }
  }, [active, visible, path, notice])

  return html`<section ref=${list} class="session-chat" aria-label="Chat history">
    ${notice && html`<p role="status">${notice}</p>`}
    ${!notice && waiting && !rows.length && !shown.length && html`<p role="status">No messages yet.</p>`}
    ${chatRows(rows).map(row => html`<${Bubble} key=${row.id} row=${row}/>`)}
    ${shown.map(s => html`<div key=${'send:' + s.send_id} class="chat-send" data-send-id=${s.send_id}
      data-problem=${s.final ? '' : undefined}>
      <div class="chat-user">${s.message}</div>
      <p class="chat-send-state">${sendLabel(s)}</p>
    </div>`)}
  </section>
  ${canSend && html`<${ChatComposer} path=${base} onAccepted=${accepted}/>`}`
}
