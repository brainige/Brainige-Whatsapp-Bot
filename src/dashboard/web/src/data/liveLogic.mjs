export function capConversationRows(rows, { limit = 100, selectedId = null } = {}) {
  const source = Array.isArray(rows) ? rows : []
  const cap = Math.max(1, Number(limit) || 100)
  if (source.length <= cap) return { rows: source, evictedIds: [] }
  const kept = source.slice(0, cap)
  if (selectedId && !kept.some((row) => row.id === selectedId)) {
    const selected = source.find((row) => row.id === selectedId)
    if (selected) kept.push(selected)
  }
  while (kept.length > cap) {
    const removeIndex = kept.findLastIndex((row) => row.id !== selectedId)
    if (removeIndex < 0) break
    kept.splice(removeIndex, 1)
  }
  const keptIds = new Set(kept.map((row) => row.id))
  return { rows: kept, evictedIds: source.filter((row) => !keptIds.has(row.id)).map((row) => row.id) }
}

export function mergeChatEvent(conversations, event, { limit = 200, conversationLimit = 100, selectedId = null } = {}) {
  const rows = Array.isArray(conversations) ? conversations : []
  const id = String(event?.conversationId || event?.id || '')
  const message = event?.message && typeof event.message === 'object' ? event.message : null
  if (!id || !message?.id) return rows
  const existing = rows.find((row) => row.id === id)
  if (!existing) {
    return capConversationRows([{
      id, kind: event.kind === 'group' ? 'group' : 'dm', name: String(event.name || 'Conversation'),
      preview: String(event.preview ?? message.body ?? ''), time: message.time || '', timestamp: Number(event.timestamp) || 0,
      direction: message.direction || 'them', messageCount: 1, messages: [message], historyLoaded: false,
    }, ...rows], { limit: conversationLimit, selectedId }).rows
  }
  const duplicate = existing.messages?.some((row) => row.id === message.id)
  const messages = !duplicate
    ? [...(existing.messages || []), message].slice(-Math.max(1, Number(limit) || 200))
    : (existing.messages || [])
  const changed = {
    ...existing,
    kind: event.kind === 'group' ? 'group' : existing.kind,
    name: event.name || existing.name,
    preview: String(event.preview ?? message.body ?? existing.preview ?? ''),
    time: message.time || existing.time,
    timestamp: Number(event.timestamp) || existing.timestamp,
    direction: message.direction || existing.direction,
    messageCount: duplicate ? existing.messageCount : Number(existing.messageCount || 0) + 1,
    messages,
  }
  return capConversationRows([changed, ...rows.filter((row) => row.id !== id)], { limit: conversationLimit, selectedId }).rows
}

export function sortVtRows(rows) {
  const rank = { malicious: 0, safe: 1, not_checked: 2 }
  return (Array.isArray(rows) ? rows : []).map((row, index) => ({ row, index })).sort((left, right) => {
    const verdictDifference = (rank[left.row.verdict] ?? 3) - (rank[right.row.verdict] ?? 3)
    if (verdictDifference) return verdictDifference
    const timestamp = (row) => {
      const numeric = Number(row.ts)
      if (Number.isFinite(numeric)) return numeric
      const parsed = Date.parse(row.ts || '')
      return Number.isNaN(parsed) ? 0 : parsed
    }
    const timeDifference = timestamp(right.row) - timestamp(left.row)
    return timeDifference || left.index - right.index
  }).map(({ row }) => row)
}

export function filterVtRows(rows, { verdict = 'all', chat = 'all' } = {}) {
  return sortVtRows(rows).filter((row) => {
    if (verdict !== 'all' && row.verdict !== verdict) return false
    if (chat !== 'all' && (row.chat === 'group' ? 'group' : 'dm') !== chat) return false
    return true
  })
}

export function mergeStableRows(snapshot, current, { limit = 500, oldestFirst = false } = {}) {
  const diskRows = Array.isArray(snapshot) ? snapshot : []
  const liveRows = Array.isArray(current) ? current : []
  const snapshotIds = new Set(diskRows.map((row) => row?.id).filter(Boolean))
  const arrivals = liveRows.filter((row) => row?.id && !snapshotIds.has(row.id))
  const merged = oldestFirst ? [...diskRows, ...arrivals] : [...arrivals, ...diskRows]
  const cap = Math.max(1, Number(limit) || 500)
  return oldestFirst ? merged.slice(-cap) : merged.slice(0, cap)
}

export function observeHealth(health, observedAtMs) {
  return { ...health, observed_at_ms: Number(observedAtMs) }
}

export function getDisplayedUptimeSeconds(health, nowMs) {
  const base = Math.max(0, Number(health?.uptime_s) || 0)
  const observedAt = Number(health?.observed_at_ms)
  const now = Number(nowMs)
  if (!Number.isFinite(observedAt) || !Number.isFinite(now)) return Math.floor(base)
  return Math.floor(base + Math.max(0, now - observedAt) / 1000)
}

export function createArrivalTracker() {
  let active = false
  let pending = new Map()
  return {
    begin() {
      pending = new Map()
      active = true
    },
    add(row) {
      if (active && row?.id) pending.set(row.id, row)
    },
    finish(snapshot, options = {}) {
      const arrivals = active ? [...pending.values()] : []
      active = false
      pending.clear()
      return mergeStableRows(snapshot, arrivals, options)
    },
    cancel() {
      active = false
      pending.clear()
    },
  }
}

export function createHistoryArrivalTracker(seed = []) {
  const tracker = createArrivalTracker()
  tracker.begin()
  for (const row of seed) tracker.add(row)
  return {
    add: tracker.add,
    cancel: tracker.cancel,
    // Apply only the final history-tail cap. An intermediate merge cap can
    // discard the newest arrival or reorder the pre-request journal.
    finish: () => tracker.finish([], { limit: Number.MAX_SAFE_INTEGER, oldestFirst: true }),
  }
}

export function reconcileConversationHistory(snapshot, arrivals = [], { limit = 200, currentMessageCount = null } = {}) {
  const diskMessages = Array.isArray(snapshot?.messages) ? snapshot.messages : []
  const seenIds = new Set(diskMessages.map((row) => row.id))
  const newArrivals = []
  for (const row of arrivals) {
    if (!row?.id || seenIds.has(row.id)) continue
    seenIds.add(row.id)
    newArrivals.push(row)
  }
  const latest = newArrivals.at(-1)
  const shell = latest && Number(latest.timestamp || 0) >= Number(snapshot?.timestamp || 0)
    ? {
      ...snapshot,
      name: latest.name || snapshot.name,
      preview: String(latest.preview ?? latest.body ?? snapshot.preview ?? ''),
      time: latest.time || snapshot.time,
      timestamp: Number(latest.timestamp) || snapshot.timestamp,
      direction: latest.direction || snapshot.direction,
    }
    : snapshot
  const snapshotCount = Math.max(0, Number(snapshot?.messageCount ?? diskMessages.length) || 0)
  // The live row has already counted its journal arrivals. Its count and the
  // database total can both be newer than the bounded message tail.
  const messageCount = Number.isFinite(currentMessageCount)
    ? Math.max(snapshotCount, Math.max(0, currentMessageCount))
    : snapshotCount + newArrivals.length
  return {
    ...shell,
    messageCount,
    messages: mergeStableRows(diskMessages, newArrivals, { limit, oldestFirst: true }),
  }
}

export function createTrailingRunner(task) {
  let running = false
  let dirty = false
  async function run() {
    if (running) {
      dirty = true
      return
    }
    running = true
    try {
      do {
        dirty = false
        await task()
      } while (dirty)
    } finally {
      running = false
    }
  }
  return { run }
}

export function capReviewSelection(candidateIds, limit = 100) {
  const unique = [...new Set(candidateIds)]
  return { ids: unique.slice(0, limit), limited: unique.length > limit }
}

export function isPartialCommitError(error) {
  return Boolean(error?.committed || error?.payload?.committed)
}

export function classifyReviewResults(payload) {
  const results = Array.isArray(payload?.results) ? payload.results : []
  return {
    successful: results.filter((row) => row.ok).map((row) => row.id),
    partial: results.filter((row) => !row.ok && row.committed).map((row) => row.id),
    failed: results.filter((row) => !row.ok && !row.committed).map((row) => row.id),
  }
}

export function formatReviewRemaining(payload) {
  return payload?.remaining_error ? 'review count unavailable' : `${Number(payload?.remaining || 0)} remaining`
}

export function formatReviewResults(payload, action) {
  const results = Array.isArray(payload?.results) ? payload.results : []
  const { successful, partial } = classifyReviewResults(payload)
  const committed = Number(payload?.committed ?? (successful.length + partial.length))
  const remaining = formatReviewRemaining(payload)
  const summary = partial.length
    ? `${committed} committed (${successful.length} fully ${action === 'approve' ? 'approved' : 'rejected'}, ${partial.length} PARTIAL) · ${remaining}`
    : `${successful.length} of ${results.length} succeeded · ${remaining}`
  const lines = results.map((row) => {
    if (row.ok) return `#${row.id} ${action === 'approve' ? 'approved' : 'rejected'}`
    if (row.committed) return `#${row.id} PARTIAL COMMIT: committed; queue deletion failed (${String(row.reason || 'committed_delete_failed')}). Do not approve again.`
    return `#${row.id} failed: ${String(row.reason || 'not_changed')}`
  })
  return [summary, ...lines].join('\n')
}
