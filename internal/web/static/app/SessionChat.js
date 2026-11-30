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

function makeClientID() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

function sortSends(records) {
  return records.sort((a, b) => a.send_id.localeCompare(b.send_id))
}

function mergeSends(previous, incoming) {
  const records = new Map(previous.filter(send => send.final && send.state !== 'landed').map(send => [send.send_id, send]))
  for (const send of incoming) records.set(send.send_id, send)
  return sortSends([...records.values()])
}

function upsertSend(previous, send) {
  return sortSends([...previous.filter(old => old.send_id !== send.send_id), send])
}

function isFinalState(state) {
  return state === 'landed' || state === 'failed' || state === 'cancelled'
}

function sendLabel(send) {
  const labels = {
    queued: 'Queued', typing: 'Sending', typed: 'Typed, submission not confirmed',
    uncertain: 'Delivery not confirmed', submitted: 'Submitted, waiting for transcript',
    failed: 'Failed', cancelled: 'Cancelled', landed: 'Landed',
  }
  let label = labels[send.state] || send.state
  if (send.error) label += ': ' + send.error
  if (send.settled) label += ' · delivery watch ended'
  return label
}

export function SessionChat({ sessionId, remoteName, active }) {
  const [rows, setRows] = useState([])
  const [notice, setNotice] = useState('')
  const [waiting, setWaiting] = useState(false)
  const [visible, setVisible] = useState(document.visibilityState === 'visible')
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')
  const [sendStatusError, setSendStatusError] = useState('')
  const [sends, setSends] = useState([])
  const list = useRef(null)
  const scrollAfterRender = useRef(null)
  const fillPane = useRef(null)
  const cursors = useRef({ through: '', before: '' })
  const sendsRef = useRef([])
  const pendingSend = useRef(null)
  const sendController = useRef(null)
  const sendPoll = useRef(null)
  const mounted = useRef(true)
  const prefix = remoteName ? '/api/remotes/' + encodeURIComponent(remoteName) : '/api'
  const sessionPath = prefix + '/sessions/' + encodeURIComponent(sessionId)
  const path = sessionPath + '/timeline?'
  const canSend = !remoteName && mutationsEnabledSignal.value && !readOnlySignal.value

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      sendController.current?.abort()
    }
  }, [])

  useEffect(() => {
    const changed = () => setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', changed)
    changed()
    return () => document.removeEventListener('visibilitychange', changed)
  }, [])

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

  useEffect(() => {
    if (!active || !visible || remoteName) return
    const controller = new AbortController()
    let timer = null
    let busy = false

    function schedule() {
      clearTimeout(timer)
      if (!controller.signal.aborted && sendsRef.current.some(send => !send.final)) {
        timer = setTimeout(read, POLL_MS)
      }
    }

    async function read() {
      if (busy || controller.signal.aborted) return
      busy = true
      try {
        const res = await fetch(sessionPath + '/send-status', {
          headers: authHeaders(), signal: controller.signal, cache: 'no-store',
        })
        const data = await res.json().catch(() => ({}))
        if (controller.signal.aborted) return
        if (!res.ok) throw new Error(data?.error?.message || 'Unable to read send status')
        const next = mergeSends(sendsRef.current, data.sends || [])
        sendsRef.current = next
        setSends(next)
        setSendStatusError('')
      } catch (error) {
        if (!controller.signal.aborted) setSendStatusError(error.message)
      } finally {
        busy = false
        schedule()
      }
    }

    sendPoll.current = read
    void read()
    return () => {
      sendPoll.current = null
      clearTimeout(timer)
      controller.abort()
    }
  }, [active, visible, remoteName, sessionPath])

  async function send() {
    if (!canSend || !text.trim() || sendController.current) return
    if (pendingSend.current?.text !== text) {
      pendingSend.current = { text, clientID: makeClientID() }
    }
    const controller = new AbortController()
    sendController.current = controller
    setSending(true)
    setSendError('')
    const timeout = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS)
    try {
      const res = await fetch(sessionPath + '/send', {
        method: 'POST', headers: authHeaders(), signal: controller.signal,
        body: JSON.stringify({ text, client_id: pendingSend.current.clientID }),
      })
      const result = await res.json().catch(() => ({}))
      if (res.status !== 202) throw new Error(result?.error?.message || 'Unable to send message')
      pendingSend.current = null
      if (mounted.current) {
        const record = {
          message: text, created_at: new Date().toISOString(), ...result,
          final: result.final ?? isFinalState(result.state),
        }
        const next = upsertSend(sendsRef.current, record)
        sendsRef.current = next
        setSends(next)
        setText('')
        setSendError(result.warning || '')
        sendPoll.current?.()
      }
    } catch (error) {
      if (mounted.current) {
        setSendError(controller.signal.aborted ? 'Send timed out. Retry uses the same message id.' : error.message)
      }
    } finally {
      clearTimeout(timeout)
      if (sendController.current === controller) sendController.current = null
      if (mounted.current) setSending(false)
    }
  }

  const visibleSends = sends.filter(send => !send.final || send.state !== 'landed')

  return html`<div class="session-chat-shell">
    <section ref=${list} class="session-chat" aria-label="Chat history">
      ${notice && html`<p role="status">${notice}</p>`}
      ${!notice && waiting && !rows.length && html`<p role="status">No messages yet.</p>`}
      ${chatRows(rows).map(row => html`<${Bubble} key=${row.id} row=${row}/>`)}
      ${visibleSends.map(send => html`<div class=${'chat-send ' + send.state} key=${send.send_id} data-send-id=${send.send_id}>
        <div class="chat-user">${send.message}</div>
        <p class="chat-send-status" role="status">${sendLabel(send)}</p>
      </div>`)}
    </section>
    ${canSend && html`<div class="session-chat-composer">
      <textarea aria-label="Message" rows="3" placeholder="Message this session" value=${text} disabled=${sending}
        onInput=${event => { setText(event.target.value); setSendError('') }}
        onKeyDown=${event => {
          const touch = navigator.maxTouchPoints > 0 || window.matchMedia?.('(pointer: coarse)')?.matches
          if (event.key === 'Enter' && !event.shiftKey && !touch && !event.isComposing) {
            event.preventDefault()
            void send()
          }
        }}/>
      <div class="session-chat-actions">
        ${(sendError || sendStatusError) && html`<span role="alert">${sendError || sendStatusError}</span>`}
        <button type="button" aria-label="Send" disabled=${!text.trim() || sending} onClick=${send}>${sending ? 'Sending…' : 'Send'}</button>
      </div>
    </div>`}
  </div>`
}
