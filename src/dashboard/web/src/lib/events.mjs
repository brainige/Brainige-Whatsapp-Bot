const EVENT_TYPES = [
  'chat', 'vt', 'review', 'stats_tick', 'resync',
  'log:errors', 'log:admin', 'log:human-needed', 'log:misses',
]

export function connectDashboardEvents({
  api,
  EventSourceImpl = window.EventSource,
  onEvent = () => {},
  onStatus = () => {},
  setTimeoutImpl = window.setTimeout.bind(window),
  clearTimeoutImpl = window.clearTimeout.bind(window),
  retryDelayImpl = (attempt) => Math.min(5000, 500 * (2 ** Math.min(attempt, 4))),
} = {}) {
  let closed = false
  let source = null
  let retryTimer = null
  let generation = 0
  let attempts = 0

  const clearRetry = () => {
    if (retryTimer !== null) clearTimeoutImpl(retryTimer)
    retryTimer = null
  }
  const closeSource = () => {
    if (!source) return
    source.close()
    source = null
  }
  const scheduleRetry = (reason) => {
    if (closed || retryTimer !== null) return
    closeSource()
    attempts += 1
    onStatus('reconnecting')
    const delay = Math.min(5000, Math.max(0, Number(retryDelayImpl(attempts)) || 0))
    retryTimer = setTimeoutImpl(() => {
      retryTimer = null
      void open()
    }, delay)
  }

  async function open() {
    if (closed) return
    const ownGeneration = ++generation
    onStatus(attempts ? 'reconnecting' : 'connecting')
    try {
      const payload = await api.eventsTicket()
      if (closed || ownGeneration !== generation) return
      const ticket = String(payload?.ticket || '')
      if (!ticket) throw new Error('missing_ticket')
      const nextSource = new EventSourceImpl(`/events?ticket=${encodeURIComponent(ticket)}`)
      source = nextSource
      nextSource.addEventListener('open', () => {
        if (closed || source !== nextSource) return
        const reason = attempts > 0 ? 'reconnected' : 'initial'
        attempts = 0
        onStatus('live')
        // Every open closes a snapshot/stream interleaving gap, including the
        // first open after the initial HTTP requests.
        onEvent('resync', { reason })
      })
      for (const type of EVENT_TYPES) {
        nextSource.addEventListener(type, (event) => {
          if (closed || source !== nextSource) return
          let data = {}
          try { data = event.data ? JSON.parse(event.data) : {} } catch { data = {} }
          onEvent(type, data)
        })
      }
      nextSource.addEventListener('error', () => {
        if (closed || source !== nextSource) return
        scheduleRetry('stream_error')
      })
    } catch {
      if (!closed && ownGeneration === generation) scheduleRetry('ticket_error')
    }
  }

  void open()

  return {
    close() {
      if (closed) return
      closed = true
      generation += 1
      clearRetry()
      closeSource()
      onStatus('closed')
    },
  }
}
