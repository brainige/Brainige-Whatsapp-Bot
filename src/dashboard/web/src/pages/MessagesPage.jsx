import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ConversationList from '../components/ConversationList.jsx'
import DataStatePanel from '../components/DemoDataState.jsx'
import Icon from '../components/Icons.jsx'
import MessageThread from '../components/MessageThread.jsx'
import { useDashboard } from '../components/DashboardContext.jsx'
import { filterConversations, resolveSelectedConversation, syncSelectedConversationId } from '../data/demoLogic.mjs'
import { capConversationRows, createArrivalTracker, createHistoryArrivalTracker, mergeChatEvent, reconcileConversationHistory } from '../data/liveLogic.mjs'

const CONVERSATION_FILTERS = [{ id: 'all', label: 'All' }, { id: 'dm', label: 'DMs' }, { id: 'group', label: 'Groups' }]

export default function MessagesPage() {
  const { api, subscribe, connection } = useDashboard()
  const [conversations, setConversations] = useState([])
  const [kind, setKind] = useState('all')
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState(null)
  const [isThreadOpen, setIsThreadOpen] = useState(false)
  const [live, setLive] = useState(true)
  const [held, setHeld] = useState(false)
  const [lastMessageId, setLastMessageId] = useState(null)
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [historyLoadingId, setHistoryLoadingId] = useState(null)
  const [historyError, setHistoryError] = useState(null)
  const [announcement, setAnnouncement] = useState('')
  const liveRef = useRef(live)
  const heldRef = useRef(false)
  const selectedIdRef = useRef(null)
  const listRequestRef = useRef(0)
  const listArrivalsRef = useRef(createArrivalTracker())
  const historyRequestsRef = useRef(new Map())
  const historyRequestSequenceRef = useRef(0)
  const historyArrivalsRef = useRef(new Map())
  const liveHistoryArrivalsRef = useRef(new Map())
  const workspaceRef = useRef(null)
  const threadFocusRequestedRef = useRef(false)
  const restoreConversationFocusRef = useRef(null)
  liveRef.current = live

  const visibleConversations = useMemo(() => filterConversations(conversations, { kind, query }), [conversations, kind, query])
  const selected = resolveSelectedConversation(visibleConversations, selectedId)
  const resolvedSelectedId = selected?.id || null
  selectedIdRef.current = resolvedSelectedId

  const pruneConversationState = useCallback((evictedIds) => {
    for (const id of evictedIds) {
      historyRequestsRef.current.delete(id)
      historyArrivalsRef.current.get(id)?.cancel()
      historyArrivalsRef.current.delete(id)
      liveHistoryArrivalsRef.current.delete(id)
    }
    if (evictedIds.length) {
      setHistoryLoadingId((current) => evictedIds.includes(current) ? null : current)
      setHistoryError((current) => current && evictedIds.includes(current.id) ? null : current)
      setLastMessageId(null)
    }
  }, [])

  const loadHistory = useCallback(async (conversationId) => {
    if (!conversationId) return
    const requestId = ++historyRequestSequenceRef.current
    const journal = liveHistoryArrivalsRef.current.get(conversationId)
    const tracker = createHistoryArrivalTracker(journal ? [...journal.values()] : [])
    historyRequestsRef.current.set(conversationId, requestId)
    historyArrivalsRef.current.set(conversationId, tracker)
    setHistoryLoadingId(conversationId)
    setHistoryError(null)
    try {
      const payload = await api.chatHistory(conversationId, 200)
      if (historyRequestsRef.current.get(conversationId) !== requestId || !payload.conversation) return
      const arrivals = tracker.finish()
      setConversations((current) => current.map((row) => {
        if (row.id !== conversationId) return row
        const reconciled = reconcileConversationHistory(payload.conversation, arrivals, { limit: 200, currentMessageCount: row.messageCount })
        return { ...row, ...reconciled, historyLoaded: true }
      }))
      historyArrivalsRef.current.delete(conversationId)
      liveHistoryArrivalsRef.current.delete(conversationId)
      setHistoryError((current) => current?.id === conversationId ? null : current)
    } catch (error) {
      if (historyRequestsRef.current.get(conversationId) !== requestId) return
      tracker.cancel()
      historyArrivalsRef.current.delete(conversationId)
      if (error?.name !== 'AbortError') setHistoryError({ id: conversationId, message: error?.message || 'Conversation history could not be loaded.' })
    } finally {
      if (historyRequestsRef.current.get(conversationId) === requestId) setHistoryLoadingId(null)
    }
  }, [api])

  const loadList = useCallback(async () => {
    const requestId = ++listRequestRef.current
    listArrivalsRef.current.begin()
    setListLoading(true)
    try {
      const payload = await api.chats(100)
      if (requestId !== listRequestRef.current) return []
      const freshRows = Array.isArray(payload.rows) ? payload.rows : []
      const arrivals = listArrivalsRef.current.finish([])
      setConversations((current) => {
        const clearChatIds = new Set(freshRows.filter((row) => {
          const previous = current.find((candidate) => candidate.id === row.id)
          return previous && Number(row.messageCount || 0) === 0 && Number(row.timestamp || 0) >= Number(previous.timestamp || 0)
        }).map((row) => row.id))
        const base = freshRows.map((row) => {
          const previous = current.find((candidate) => candidate.id === row.id)
          const cleared = clearChatIds.has(row.id)
          return {
            ...row,
            messages: cleared ? [] : previous?.messages || [],
            historyLoaded: cleared ? false : Boolean(previous?.historyLoaded && Number(row.timestamp || 0) <= Number(previous.timestamp || 0)),
          }
        })
        const arrivalChatIds = new Set(arrivals.map((event) => event.conversationId || event.id))
        const freshById = new Map(freshRows.map((row) => [row.id, row]))
        let merged = arrivals.reduce((rows, event) => clearChatIds.has(event.conversationId || event.id)
          ? rows
          : mergeChatEvent(rows, event, { selectedId: selectedIdRef.current }), base)
        merged = merged.map((row) => {
          if (clearChatIds.has(row.id)) return { ...row, messageCount: 0 }
          const previous = current.find((candidate) => candidate.id === row.id)
          if (!previous) return row
          const freshCount = Number(freshById.get(row.id)?.messageCount || 0)
          const snapshotIsOlder = Number(freshById.get(row.id)?.timestamp || 0) < Number(previous.timestamp || 0)
          if (!arrivalChatIds.has(row.id) && !snapshotIsOlder) return row
          // A list response can predate arrivals already counted in the live
          // row. Keep that total during an arrival race or any older snapshot;
          // the clear case above has already handled an authoritative zero.
          return { ...row, messageCount: Math.max(freshCount, Number(previous.messageCount || 0)) }
        })
        const capped = capConversationRows(merged.sort((left, right) => Number(right.timestamp || 0) - Number(left.timestamp || 0)), { selectedId: selectedIdRef.current })
        const retained = new Set(capped.rows.map((row) => row.id))
        const evicted = current.filter((row) => !retained.has(row.id)).map((row) => row.id)
        const resetIds = [...new Set([...evicted, ...clearChatIds])]
        if (resetIds.length) window.queueMicrotask(() => pruneConversationState(resetIds))
        return capped.rows
      })
      setListError('')
      return freshRows
    } catch (error) {
      if (requestId === listRequestRef.current) listArrivalsRef.current.cancel()
      if (error?.name !== 'AbortError') setListError(error?.message || 'Conversations could not be loaded.')
      return []
    } finally {
      if (requestId === listRequestRef.current) setListLoading(false)
    }
  }, [api, pruneConversationState])

  const refreshAll = useCallback(async () => {
    const freshRows = await loadList()
    const targetId = freshRows.some((row) => row.id === selectedIdRef.current) ? selectedIdRef.current : freshRows[0]?.id
    if (targetId) await loadHistory(targetId)
  }, [loadHistory, loadList])

  useEffect(() => { void loadList() }, [loadList])

  useEffect(() => {
    const nextSelectedId = syncSelectedConversationId(selectedId, resolvedSelectedId)
    if (nextSelectedId !== selectedId) {
      setSelectedId(nextSelectedId)
      setLastMessageId(null)
    }
  }, [resolvedSelectedId, selectedId])

  useEffect(() => {
    if (selected && !selected.historyLoaded && historyLoadingId !== selected.id && historyError?.id !== selected.id) void loadHistory(selected.id)
  }, [selected, historyLoadingId, historyError, loadHistory])

  useEffect(() => subscribe((type, data) => {
    const markHeld = () => {
      if (!heldRef.current) setAnnouncement('New message data is waiting. Resume to refetch every held arrival.')
      heldRef.current = true
      setHeld(true)
    }
    if (type === 'resync') {
      if (liveRef.current) void refreshAll()
      else markHeld()
      return
    }
    if (type !== 'chat') return
    if (!liveRef.current) {
      markHeld()
      return
    }
    const conversationId = data.conversationId || data.id
    listArrivalsRef.current.add(data)
    const arrival = {
      ...data.message,
      name: data.name,
      preview: data.preview,
      timestamp: data.timestamp,
    }
    historyArrivalsRef.current.get(conversationId)?.add(arrival)
    if (arrival.id) {
      const journal = liveHistoryArrivalsRef.current.get(conversationId) || new Map()
      if (!journal.has(arrival.id) && journal.size >= 200) journal.delete(journal.keys().next().value)
      journal.set(arrival.id, arrival)
      liveHistoryArrivalsRef.current.set(conversationId, journal)
    }
    setConversations((current) => {
      const next = mergeChatEvent(current, data, { selectedId: selectedIdRef.current })
      const retained = new Set(next.map((row) => row.id))
      const evicted = current.filter((row) => !retained.has(row.id)).map((row) => row.id)
      if (evicted.length) window.queueMicrotask(() => pruneConversationState(evicted))
      return next
    })
    if (conversationId === selectedIdRef.current) setLastMessageId(data.message?.id || null)
  }), [pruneConversationState, refreshAll, subscribe])

  useEffect(() => {
    if (!isThreadOpen || !threadFocusRequestedRef.current) return
    threadFocusRequestedRef.current = false
    const workspace = workspaceRef.current
    const backButton = workspace?.querySelector('.message-back')
    if (!workspace || !backButton || backButton.getClientRects().length === 0) return
    if (window.getComputedStyle(backButton).visibility === 'hidden') return
    workspace.querySelector('.message-detail')?.focus()
  }, [isThreadOpen, resolvedSelectedId])

  useEffect(() => {
    if (isThreadOpen || restoreConversationFocusRef.current === null) return
    const conversationId = restoreConversationFocusRef.current
    restoreConversationFocusRef.current = null
    const buttons = workspaceRef.current?.querySelectorAll('[data-conversation-id]') ?? []
    Array.from(buttons).find((button) => button.dataset.conversationId === conversationId)?.focus()
  }, [isThreadOpen, resolvedSelectedId])

  // The mobile thread flag shares the exact 56.25rem breakpoint with messages.css.
  useEffect(() => {
    const mobileQuery = window.matchMedia('(max-width: 56.25rem)')
    const handleBreakpointChange = (event) => { if (!event.matches) setIsThreadOpen(false) }
    mobileQuery.addEventListener('change', handleBreakpointChange)
    return () => mobileQuery.removeEventListener('change', handleBreakpointChange)
  }, [])

  useEffect(() => {
    if (lastMessageId === null) return undefined
    const timer = window.setTimeout(() => setLastMessageId(null), 1000)
    return () => window.clearTimeout(timer)
  }, [lastMessageId])

  const selectConversation = (conversationId) => {
    threadFocusRequestedRef.current = true
    setSelectedId(conversationId)
    setLastMessageId(null)
    setIsThreadOpen(true)
  }

  const closeThread = () => {
    restoreConversationFocusRef.current = resolvedSelectedId
    setIsThreadOpen(false)
  }

  const toggleLive = () => {
    const next = !live
    setLive(next)
    if (next) {
      setAnnouncement('Live messages resumed. Refetching the list and selected history.')
      heldRef.current = false
      setHeld(false)
      void refreshAll()
    } else setAnnouncement('Live message updates paused. Resume to refetch every held arrival.')
  }

  const clearFilters = () => {
    setKind('all')
    setQuery('')
    window.requestAnimationFrame(() => document.getElementById('conversation-search')?.focus())
  }

  let content
  if (listLoading && conversations.length === 0) {
    content = <DataStatePanel state="loading" title="Loading conversations" description="Reading the current DM and group list." skeletonRows={5} />
  } else if (listError && conversations.length === 0) {
    content = <DataStatePanel state="error" title="Messages unavailable" description={listError} actionLabel="Retry conversations" onAction={() => void refreshAll()} />
  } else if (conversations.length === 0) {
    content = <DataStatePanel state="empty" title="No conversations yet" description="DM and group history will appear here after the bot records messages." actionLabel="Refresh conversations" onAction={() => void refreshAll()} />
  } else if (visibleConversations.length === 0) {
    content = <DataStatePanel state="empty" title="No conversations match" description="No name, preview, or loaded message body matches the current filters." actionLabel="Clear conversation filters" onAction={clearFilters} />
  } else {
    content = (
      <div ref={workspaceRef} className={isThreadOpen ? 'messages-workspace is-thread-open' : 'messages-workspace'}>
        <ConversationList conversations={visibleConversations} selectedId={resolvedSelectedId} onSelect={selectConversation} />
        {selected && <MessageThread conversation={selected} loading={historyLoadingId === selected.id && !selected.historyLoaded} error={historyError?.id === selected.id ? historyError.message : ''} onRetry={() => void loadHistory(selected.id)} lastMessageId={lastMessageId} onAnimationComplete={() => setLastMessageId(null)} onBack={closeThread} />}
      </div>
    )
  }

  return (
    <section className="demo-page messages-page container" aria-labelledby="messages-title">
      <header className="demo-page-header">
        <div><h1 id="messages-title">Incoming messages</h1><p className="lead">Browse current DM and group histories with all three message directions.</p></div>
        <p className="demo-disclosure"><strong>{connection === 'live' ? 'Live local messages.' : 'Reconnecting local messages.'}</strong> Media remains a text note; this dashboard never renders or downloads attachments.</p>
      </header>
      <section className="messages-controls" aria-label="Conversation controls">
        <div className="demo-toolbar">
          <div className="control-field"><span className="control-label" id="conversation-filter-label">Conversation type</span><div className="filter-group" role="group" aria-labelledby="conversation-filter-label">{CONVERSATION_FILTERS.map((filter) => <button key={filter.id} type="button" className="filter-chip" aria-pressed={kind === filter.id} onClick={() => setKind(filter.id)}>{filter.label}</button>)}</div></div>
          <div className="control-field search-field"><label htmlFor="conversation-search">Search conversations</label><input id="conversation-search" className="control-input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search names, previews and loaded messages" /></div>
        </div>
        <div className="incoming-controls">
          <div className="incoming-actions"><button className="button button--quiet" type="button" onClick={toggleLive}><Icon name={live ? 'pause' : 'play'} size={16} />{live ? 'Pause live messages' : 'Resume and refetch'}</button><button className="button button--quiet" type="button" onClick={() => void refreshAll()} disabled={listLoading || Boolean(historyLoadingId)}>Refresh messages</button></div>
          <p className="incoming-status" role="status">{listLoading || historyLoadingId ? 'Refreshing current data' : live ? 'Live arrivals update the open thread' : `Arrivals held${held ? ' · new data waiting' : ''}`}</p>
        </div>
      </section>
      {listError && conversations.length > 0 && <p className="inline-error" role="alert">{listError} Showing the last loaded list.</p>}
      <div className="messages-content">{content}</div>
      <p className="visually-hidden" aria-live="polite" aria-atomic="true">{announcement}</p>
    </section>
  )
}
