// Recent view of the phone session list: every session, local and remote, in
// one flat list, newest activity first, split into day sections the way the
// Claude and ChatGPT phone apps list conversations.

const GO_ZERO_MS = -62135596800000
const DAY = 24 * 60 * 60 * 1000

export function activityMillis(...values) {
  for (const value of values) {
    const t = Date.parse(value || '')
    if (Number.isFinite(t) && t > GO_ZERO_MS) return t
  }
  return 0
}

// recentEntries merges local rows ({ session, raw }) and remote rows
// ({ remote, session }) into one list sorted by activity, newest first.
export function recentEntries(local, remote) {
  const entries = [
    ...local.map(({ session, raw }) => ({ kind: 'local', session,
      at: activityMillis(raw?.lastActivityAt, raw?.lastAccessedAt, raw?.createdAt) })),
    ...remote.map(({ remote: r, session }) => ({ kind: 'remote', remote: r, session,
      at: activityMillis(session.last_activity_at, session.lastActivityAt) })),
  ]
  return entries.sort((a, b) => b.at - a.at || String(a.session.title || '').localeCompare(String(b.session.title || '')))
}

export function recentSection(at, now = Date.now()) {
  if (!at) return 'Older'
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const start = today.getTime()
  if (at >= start) return 'Today'
  if (at >= start - DAY) return 'Yesterday'
  if (at >= start - 6 * DAY) return 'Previous 7 days'
  if (at >= start - 29 * DAY) return 'Previous 30 days'
  return 'Older'
}

// recentAge is the short age shown at the end of a row: "now", "5m", "3h",
// "2d", then the date.
export function recentAge(at, now = Date.now()) {
  if (!at) return ''
  const d = now - at
  if (d < 60 * 1000) return 'now'
  if (d < 60 * 60 * 1000) return Math.floor(d / 60000) + 'm'
  if (d < DAY) return Math.floor(d / 3600000) + 'h'
  if (d < 7 * DAY) return Math.floor(d / DAY) + 'd'
  return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function recentSections(entries, now = Date.now()) {
  const sections = []
  for (const entry of entries) {
    const label = recentSection(entry.at, now)
    if (sections[sections.length - 1]?.label !== label) sections.push({ label, entries: [] })
    sections[sections.length - 1].entries.push(entry)
  }
  return sections
}
