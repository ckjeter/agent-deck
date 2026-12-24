// PhoneShell.js -- the opt-in phone layout: a session list, then one session
// as Chat or Terminal. Loaded on demand by App.js, never on first paint.
import { html } from 'htm/preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { sessionsLoadedSignal, selectedIdSignal, selectedGroupSignal, selectSession,
  mutationsEnabledSignal, createSessionDialogSignal, fileLinkHostSignal } from './state.js'
import { menuModelSignal, toggleGroupOpen, isGroupOpen, isGroupVisible, parentGroupPath,
  openCreateSessionForGroup } from './dataModel.js'
import { groupExpandedSignal } from './uiState.js'
import { authHeaders, apiFetch } from './api.js'
import { addToast } from './toasts.js'
import { noteSessionStarted } from './terminalReconnect.js'
import { useDesktopLayout } from './phoneLayout.js'
import { useLazyComponent } from './lazyModule.js'
import { installViewportInsets } from './viewportInsets.js'
import { ToastContainer } from './Toast.js'
import { ATTENTION_LABELS, attentionCount, sessionAttention } from './sessionAttention.js'
import { PHONE_FILTERS, filterLabel, statusMatches, searchMatches, remoteSessionKey, parseRemoteSessionKey,
  TIME_FILTERS, timeFilterLabel, nextTimeFilter, timeMatches } from './phoneList.js'

export const REMOTE_POLL_MS = 15000

function statusLabel(session) {
  const attention = sessionAttention(session)
  return attention ? ATTENTION_LABELS[attention] : session?.status || 'unknown'
}

function StatusMarker({ session }) {
  return html`<span class="phone-status" data-state=${session.status}
    data-attention=${sessionAttention(session) || undefined}>${statusLabel(session)}</span>`
}

function SessionRow({ session, depth, nested, meta, onOpen }) {
  return html`<button type="button" class="phone-session" data-session-id=${session.id}
    data-nested=${nested} style=${{ '--session-depth': depth }} onClick=${() => onOpen(session)}>
    <span class="phone-session-top"><strong>${session.title || session.id}</strong><${StatusMarker} session=${session}/></span>
    <span class="phone-session-meta">${meta || session.tool}</span>
  </button>`
}

// Polls GET /api/remotes while active. Turning inactive or unmounting aborts
// the request in flight and clears the next timer.
function useRemotes(active) {
  const [state, setState] = useState({ remotes: [], error: '' })
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    let timer = null
    const poll = async () => {
      if (!document.hidden) {
        try {
          const res = await fetch('/api/remotes', { headers: authHeaders(), signal: controller.signal, cache: 'no-store' })
          // A bad body on a 200 throws, so the last good list stays.
          const data = res.ok ? await res.json() : await res.json().catch(() => null)
          if (controller.signal.aborted) return
          if (!res.ok) throw new Error(data?.error?.message || 'Could not read remotes')
          setState({ remotes: Array.isArray(data?.remotes) ? data.remotes : [], error: '' })
        } catch (e) {
          if (controller.signal.aborted) return
          setState(s => ({ ...s, error: e.message || 'Could not read remotes' }))
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, REMOTE_POLL_MS)
    }
    poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [active])
  return state
}

function FilterMenu({ filter, onChange }) {
  const [open, setOpen] = useState(false)
  const button = useRef(null)
  const menu = useRef(null)
  const close = () => { setOpen(false); button.current?.focus() }
  useLayoutEffect(() => {
    if (!open) return
    menu.current?.querySelector('[aria-checked="true"]')?.focus()
    const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); close() } }
    const onDown = e => {
      if (!menu.current?.contains(e.target) && !button.current?.contains(e.target)) setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onDown)
    }
  }, [open])
  const label = filterLabel(filter)
  return html`<div class="phone-filter">
    <button type="button" ref=${button} class="phone-filter-button" aria-haspopup="menu" aria-expanded=${open}
      aria-label=${'Filter: ' + label} data-active=${filter !== 'all'} onClick=${() => setOpen(!open)}>${label}</button>
    ${open && html`<div ref=${menu} class="phone-filter-menu" role="menu" aria-label="Status filter">
      ${PHONE_FILTERS.map(([key, name]) => html`<button key=${key} type="button" role="menuitemradio"
        aria-checked=${filter === key} onClick=${() => { onChange(key); close() }}>${name}</button>`)}
    </div>`}
  </div>`
}

// Rows of one remote by group, in the order the remote listed them.
function remoteGroups(sessions) {
  const groups = new Map()
  for (const s of sessions) {
    const key = s.group || ''
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(s)
  }
  return [...groups]
}

const TIME_FILTER_KEY = 'agentdeck.phone.timeFilter'
function savedTimeFilter() {
  try {
    const v = localStorage.getItem(TIME_FILTER_KEY)
    return TIME_FILTERS.some(([k]) => k === v) ? v : 'all'
  } catch { return 'all' }
}

function RemoteSection({ remote, open, onToggle, filtering, matches, onOpen }) {
  const unavailable = !remote.online || remote.stale
  const sessions = (remote.sessions || []).filter(s => !s.archived)
  const shown = unavailable ? [] : sessions.filter(matches)
  if (filtering && !shown.length) return null
  const expanded = filtering || open
  const needs = unavailable ? 0 : sessions.filter(s => sessionAttention(s)).length
  const state = !remote.online ? 'Offline' : remote.stale ? 'Stale' : ''
  return html`<section class="phone-group phone-remote phone-machine" data-remote=${remote.name} aria-label=${'Remote ' + remote.name}>
    <button type="button" class="phone-group-heading" aria-expanded=${expanded} disabled=${filtering} onClick=${onToggle}>
      <span class="phone-group-name"><span aria-hidden="true">${expanded ? '▾' : '▸'}</span> ${remote.name}</span>
      <span class="phone-group-counts">
        ${state ? html`<span class="phone-remote-state" data-state=${state.toLowerCase()}>${state}</span>` : html`<span>${sessions.length}</span>`}
        ${needs > 0 && html`<span class="phone-group-attention">${needs} need you</span>`}
      </span>
    </button>
    ${expanded && unavailable && html`<p class="phone-remote-note">${state === 'Offline' ? 'Remote offline' : 'Remote status is stale'}${remote.issue ? ': ' + remote.issue : ''}. Sessions hidden.</p>`}
    ${expanded && !unavailable && !shown.length && html`<p class="phone-remote-note">No sessions.</p>`}
    ${expanded && remoteGroups(shown).map(([group, rows]) => html`
      ${group && html`<p key=${'g:' + group} class="phone-remote-group">${group}</p>`}
      ${rows.map(s => html`<${SessionRow} key=${s.id} session=${s} depth=${0} nested=${false}
        meta=${s.tool} onOpen=${() => onOpen(remoteSessionKey(remote.name, s.id))}/>`)}`)}
  </section>`
}

function SessionList({ onOpen, remotes, remoteError }) {
  const { groups, sessions, byGroup } = menuModelSignal.value
  const expanded = groupExpandedSignal.value
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('all')
  const [time, setTimeState] = useState(savedTimeFilter)
  const [localClosed, setLocalClosed] = useState(false)
  const [remoteClosed, setRemoteClosed] = useState({})
  const setTime = next => {
    setTimeState(next)
    try { localStorage.setItem(TIME_FILTER_KEY, next) } catch {}
  }
  const needle = search.trim().toLowerCase()
  const filtering = !!needle || filter !== 'all' || time !== 'all'
  const host = fileLinkHostSignal.value || 'This machine'
  const now = Date.now()
  const matches = s => statusMatches(s, filter) && timeMatches(s, time, now) && searchMatches(s, needle, host)
  const matching = filtering ? sessions.filter(matches) : sessions
  const shownGroups = filtering
    ? groups.filter(g => matching.some(s => s.group === g.path || s.group?.startsWith(g.path + '/')))
    : groups.filter(g => isGroupVisible(expanded, g.path))
  const remoteMatches = remote => s => statusMatches(s, filter) && timeMatches(s, time, now) && searchMatches(s, needle, remote.name)
  const remoteHits = remotes.some(r => r.online && !r.stale && (r.sessions || []).some(s => !s.archived && remoteMatches(r)(s)))
  const clear = () => { setSearch(''); setFilter('all'); setTime('all') }
  const localOpen = filtering || !localClosed
  const localNeeds = sessions.filter(s => sessionAttention(s)).length
  return html`<main class="phone-sessions">
    <header class="phone-header phone-list-header">
      <h1>Sessions</h1>
      ${mutationsEnabledSignal.value && html`<button type="button" class="phone-new" aria-label="New session"
        onClick=${() => openCreateSessionForGroup(selectedGroupSignal.value || '')}>+ New</button>`}
      <button type="button" onClick=${() => useDesktopLayout(true)}>Use desktop layout</button>
      <div class="phone-toolbar">
        <input type="search" class="phone-search" aria-label="Search sessions" placeholder="Search sessions"
          value=${search} enterkeyhint="search" autocomplete="off" onInput=${e => setSearch(e.target.value)}
          onKeyDown=${e => { if (e.key === 'Escape' && search) { e.preventDefault(); setSearch('') } }}/>
        <button type="button" class="phone-filter-button phone-time-filter" data-active=${time !== 'all'}
          aria-label=${'Active: ' + timeFilterLabel(time) + '. Tap to change'}
          onClick=${() => setTime(nextTimeFilter(time))}>${'＊ ' + timeFilterLabel(time)}</button>
        <${FilterMenu} filter=${filter} onChange=${setFilter}/>
      </div>
    </header>
    <div class="phone-list">
      ${!sessionsLoadedSignal.value && html`<p role="status">Loading sessions…</p>`}
      ${sessionsLoadedSignal.value && !sessions.length && !filtering && html`<p>No sessions yet.</p>`}
      ${filtering && !matching.length && !remoteHits && html`<p role="status">No matching sessions.
        <button type="button" class="phone-clear" onClick=${clear}>Clear search and filters</button></p>`}
      ${(!filtering || matching.length > 0) && sessions.length > 0 && html`<section class="phone-machine phone-local" data-machine="local" aria-label=${'Machine ' + host}>
        <button type="button" class="phone-group-heading phone-machine-heading" aria-expanded=${localOpen} disabled=${filtering}
          onClick=${() => setLocalClosed(c => !c)}>
          <span class="phone-group-name"><span aria-hidden="true">${localOpen ? '▾' : '▸'}</span> ${host}</span>
          <span class="phone-group-counts">
            <span>${filtering ? matching.length : sessions.length}</span>
            ${localNeeds > 0 && html`<span class="phone-group-attention">${localNeeds} need you</span>`}
          </span>
        </button>
        ${localOpen && shownGroups.map(g => {
          const open = filtering || isGroupOpen(expanded, g.path)
          const needs = attentionCount(sessions, g.path)
          const base = g.depth + 1
          const rows = (byGroup[g.path] || []).filter(s => !filtering || matches(s))
          return html`<section key=${g.path} class="phone-group" data-group-path=${g.path} style=${{ '--group-depth': g.depth }}>
            <button type="button" class="phone-group-heading" aria-expanded=${open} disabled=${filtering} onClick=${() => toggleGroupOpen(g.path)}>
              <span class="phone-group-name"><span aria-hidden="true">${open ? '▾' : '▸'}</span> ${g.name}</span>
              <span class="phone-group-counts">
                <span>${g.sessionCount}</span>
                ${needs > 0 && html`<span class="phone-group-attention">${needs} need you</span>`}
              </span>
            </button>
            ${open && rows.map(s => {
              const depth = !filtering && Number.isInteger(s.level) && s.level >= base ? s.level - base : 0
              return html`<${SessionRow} key=${s.id} session=${s} depth=${depth} nested=${depth > 0} onOpen=${() => onOpen(s.id)}/>`
            })}
          </section>`
        })}
      </section>`}
      ${remoteError && html`<p class="phone-remote-error" role="alert">Remote sessions: ${remoteError}</p>`}
      ${remotes.map(remote => html`<${RemoteSection} key=${'remote:' + remote.name} remote=${remote}
        open=${!remoteClosed[remote.name]} filtering=${filtering} matches=${remoteMatches(remote)} onOpen=${onOpen}
        onToggle=${() => setRemoteClosed(c => ({ ...c, [remote.name]: !c[remote.name] }))}/>`)}
    </div>
  </main>`
}

export function isDeadSession(session) {
  return session?.status === 'stopped' || session?.status === 'error'
}

export function restartPath(id, remote) {
  return remote
    ? `/api/remotes/${encodeURIComponent(remote.remoteName)}/sessions/${encodeURIComponent(remote.sessionId)}/restart`
    : `/api/sessions/${encodeURIComponent(id)}/restart`
}

// RestartBar is Enter on a dead row in the TUI: a stopped or errored session,
// local or on a remote, restarts from here. A remote's status only refreshes
// on the list's next poll, so a done restart hides the bar until then.
function RestartBar({ id, remote, session }) {
  const [state, setState] = useState('')
  if (!mutationsEnabledSignal.value || !isDeadSession(session) || state === 'done') return null
  const restart = async () => {
    setState('busy')
    try {
      await apiFetch('POST', restartPath(id, remote))
      if (!remote) noteSessionStarted(id)
      addToast(`Restarted ${session.title || 'session'}`, 'info')
      setState('done')
    } catch {
      setState('')
    }
  }
  return html`<div class="phone-restart" role="status">
    <span>${session.status === 'error' ? 'This session hit an error.' : 'This session is stopped.'}</span>
    <button type="button" disabled=${state === 'busy'} onClick=${restart}>${state === 'busy' ? 'Restarting…' : 'Restart'}</button>
  </div>`
}

function SessionScreen({ id, remotes, onBack }) {
  const local = menuModelSignal.value.sessions.find(s => s.id === id)
  const remote = local ? null : parseRemoteSessionKey(id)
  const session = local || (remote && remotes.find(r => r.name === remote.remoteName)?.sessions?.find(s => s.id === remote.sessionId))
  // On a cold /s/{id} load the tool is unknown until the first session list
  // arrives, so wait for it instead of opening Chat for what may be a shell.
  const pending = !remote && !session && !sessionsLoadedSignal.value
  // A shell has no chat, so it opens straight in Terminal. A remote session
  // has Chat only.
  const shell = !remote && session?.tool === 'shell'
  const tabs = !pending && !shell && !remote
  const [tab, setTab] = useState('chat')
  const [terminalUsed, setTerminalUsed] = useState(false)
  const terminalShown = shell || (!remote && tab === 'terminal')
  // Mounted on first use, then kept: unmounting would close the WebSocket.
  const Terminal = useLazyComponent(!pending && !remote && (shell || terminalUsed), () => import('./TerminalPanel.js'), 'phoneTerminal', m => m.TerminalPanel)
  const Chat = useLazyComponent(!pending && !shell, () => import('./SessionChat.js'), 'sessionChat', m => m.SessionChat)
  const choose = next => {
    setTab(next)
    if (next === 'terminal') setTerminalUsed(true)
  }
  return html`<main class="phone-conversation">
    <header class="phone-header">
      <button type="button" class="phone-back" aria-label="Back to sessions" onClick=${onBack}>‹</button>
      <h1>${session?.title || remote?.sessionId || 'Session'}</h1>
      ${session && html`<${StatusMarker} session=${session}/>`}
    </header>
    ${remote && html`<p class="phone-remote-label">Remote ${remote.remoteName}</p>`}
    ${session && html`<${RestartBar} key=${id + ':' + session.status} id=${id} remote=${remote} session=${session}/>`}
    ${pending && html`<p class="phone-pending" role="status">Loading…</p>`}
    ${tabs && html`<div class="phone-tabs" role="group" aria-label="Session view">
      ${['chat', 'terminal'].map(mode => html`
        <button key=${mode} type="button" aria-pressed=${tab === mode} onClick=${() => choose(mode)}>
          ${mode === 'chat' ? 'Chat' : 'Terminal'}
        </button>`)}
    </div>`}
    ${!pending && !shell && html`<div class="phone-chat" hidden=${terminalShown}>
      ${Chat ? html`<${Chat} key=${id} sessionId=${remote ? remote.sessionId : id} remoteName=${remote?.remoteName}
        active=${!terminalShown}/>` : html`<p role="status">Loading chat…</p>`}
    </div>`}
    ${Terminal && html`<div class="phone-terminal" hidden=${!terminalShown}><${Terminal}/></div>`}
  </main>`
}

export function PhoneShell() {
  const id = selectedIdSignal.value
  const openedHere = useRef(false)
  // Remotes refresh only while the list is on screen.
  const { remotes, error: remoteError } = useRemotes(!id)

  useEffect(() => {
    const controller = new AbortController()
    installViewportInsets(window, document.documentElement, controller.signal)
    return () => controller.abort()
  }, [])

  const open = sessionId => {
    openedHere.current = true
    selectSession(sessionId)
  }
  // Open a session made here and unfold its group, so Back lands next to it.
  const openCreated = (sessionId, group) => {
    for (let path = group; path; path = parentGroupPath(path)) {
      if (!isGroupOpen(groupExpandedSignal.value, path)) toggleGroupOpen(path)
    }
    open(sessionId)
  }
  const Create = useLazyComponent(!!createSessionDialogSignal.value, () => import('./CreateSessionDialog.js'), 'createDialog', m => m.CreateSessionDialog)
  // A session opened from the list pushed /s/{id}, so Back pops it. A cold
  // load of /s/{id} has nothing to pop, so it replaces the entry instead.
  const back = () => {
    if (openedHere.current) {
      openedHere.current = false
      window.history.back()
    } else {
      window.history.replaceState(null, '', '/')
      selectSession(null)
    }
  }

  return html`<div class="phone-shell" data-testid="phone-shell">
    <div hidden=${!!id} class="phone-screen"><${SessionList} onOpen=${open} remotes=${remotes} remoteError=${remoteError}/></div>
    ${id && html`<div class="phone-screen"><${SessionScreen} key=${id} id=${id} remotes=${remotes} onBack=${back}/></div>`}
    ${createSessionDialogSignal.value && Create && html`<${Create} groupPicker=${true} onCreated=${openCreated}/>`}
    <${ToastContainer}/>
  </div>`
}
