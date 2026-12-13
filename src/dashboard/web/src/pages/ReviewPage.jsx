import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import DataStatePanel from '../components/DemoDataState.jsx'
import DemoConfirmDialog from '../components/DemoConfirmDialog.jsx'
import ReviewEntry from '../components/ReviewEntry.jsx'
import { useDashboard } from '../components/DashboardContext.jsx'
import { filterReviewEntries, getReviewFlags, setVisibleSelection, toggleSelection } from '../data/demoLogic.mjs'
import { capReviewSelection, classifyReviewResults, formatReviewRemaining, formatReviewResults, isPartialCommitError } from '../data/liveLogic.mjs'

const REVIEW_PAGE_SIZE = 100

function mergeReviewRows(current, incoming) {
  const byId = new Map([...current, ...incoming].map((row) => [row.id, row]))
  return [...byId.values()].sort((left, right) => left.id - right.id)
}

function SelectVisibleControl({ visibleEntries, selectedIds, disabled, onChange }) {
  const ref = useRef(null)
  const visibleIds = visibleEntries.map((entry) => entry.id)
  const selectedVisible = visibleIds.filter((id) => selectedIds.includes(id)).length
  const allSelected = visibleEntries.length > 0 && selectedVisible === visibleEntries.length
  useEffect(() => { if (ref.current) ref.current.indeterminate = selectedVisible > 0 && !allSelected }, [selectedVisible, allSelected])
  return <label className="review-select-all"><input ref={ref} type="checkbox" checked={allSelected} disabled={disabled || visibleEntries.length === 0} onChange={(event) => onChange(setVisibleSelection(selectedIds, visibleEntries, event.target.checked))} /><span>Select visible</span></label>
}

export default function ReviewPage() {
  const { api, subscribe } = useDashboard()
  const [rows, setRows] = useState([])
  const rowsRef = useRef([])
  const deletedReviewIdsRef = useRef(new Set())
  const [totalCount, setTotalCount] = useState(0)
  const [nextCursor, setNextCursor] = useState(null)
  const [hasMore, setHasMore] = useState(false)
  const [query, setQuery] = useState('')
  const [flag, setFlag] = useState('all')
  const [selectedIds, setSelectedIds] = useState([])
  const [blockedApprovalIds, setBlockedApprovalIds] = useState(() => new Set())
  const [expandedIds, setExpandedIds] = useState([])
  const [pendingAction, setPendingAction] = useState(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [lastResult, setLastResult] = useState('')
  const [lastResultError, setLastResultError] = useState(false)
  const inFlightRef = useRef(false)
  const activeLoadRef = useRef(null)
  const pendingLoadsRef = useRef([])
  const loadQueueRef = useRef(null)

  rowsRef.current = rows
  const visibleRows = useMemo(() => filterReviewEntries(rows, { query, flag }), [rows, query, flag])
  const attentionCount = rows.filter((entry) => getReviewFlags(entry).length > 0).length
  const unloadedSelectionCount = selectedIds.filter((id) => !rows.some((row) => row.id === id)).length

  const loadQueue = useCallback(async (initial = false, append = false, requestedCursor = null, options = {}) => {
    const forceReplace = options.forceReplace === true
    if (inFlightRef.current) {
      let resolveQueued
      const completion = new Promise((resolve) => { resolveQueued = resolve })
      const preserveLoaded = !initial && !append && !forceReplace && (
        activeLoadRef.current?.append || pendingLoadsRef.current.some((queued) => queued.append)
      )
      const request = { initial, append, cursor: append ? (requestedCursor ?? nextCursor) : null, preserveLoaded, forceReplace, waiters: [resolveQueued] }
      if (append) {
        const duplicate = pendingLoadsRef.current.find((queued) => queued.append && queued.cursor === request.cursor)
        if (duplicate) duplicate.waiters.push(resolveQueued)
        else pendingLoadsRef.current.push(request)
      } else {
        const refreshIndex = pendingLoadsRef.current.findLastIndex((queued) => !queued.append)
        const appendAfterRefresh = refreshIndex >= 0 && pendingLoadsRef.current.slice(refreshIndex + 1).some((queued) => queued.append)
        if (refreshIndex >= 0 && !appendAfterRefresh) {
          const previous = pendingLoadsRef.current[refreshIndex]
          pendingLoadsRef.current[refreshIndex] = {
            ...previous,
            initial: previous.initial || initial,
            preserveLoaded: previous.preserveLoaded && preserveLoaded,
            forceReplace: previous.forceReplace || forceReplace,
            waiters: [...previous.waiters, resolveQueued],
          }
        } else pendingLoadsRef.current.push(request)
      }
      return completion
    }
    const preserveLoaded = !initial && !append && !forceReplace && options.preserveLoaded === true
    inFlightRef.current = true
    activeLoadRef.current = { append, waiters: Array.isArray(options.waiters) ? options.waiters : [] }
    if (append) setLoadingMore(true)
    if (initial) setLoading(true)
    try {
      const payload = await api.review({ cursor: append ? (requestedCursor ?? nextCursor) : undefined, limit: REVIEW_PAGE_SIZE })
      const incoming = Array.isArray(payload.pending) ? payload.pending : []
      const merging = append || preserveLoaded
      const mergedRows = merging ? mergeReviewRows(rowsRef.current, incoming) : incoming
      const deletedIds = deletedReviewIdsRef.current
      const hasLoadedDeletions = merging && mergedRows.some((row) => deletedIds.has(row.id))
      const nextRows = hasLoadedDeletions ? mergedRows.filter((row) => !deletedIds.has(row.id)) : mergedRows
      deletedReviewIdsRef.current = new Set()
      rowsRef.current = nextRows
      setRows(nextRows)
      const nextTotalCount = Number(payload.count ?? incoming.length)
      setTotalCount(nextTotalCount)
      // A deleted earlier page shifts every later cursor. Restart at page two
      // so the remaining tail cannot be skipped; merges remove duplicates.
      if (!preserveLoaded || hasLoadedDeletions) setNextCursor(payload.next_cursor ?? incoming.at(-1)?.id ?? null)
      setHasMore(preserveLoaded ? nextTotalCount > nextRows.length : Boolean(payload.has_more))
      setExpandedIds((current) => current.length || !incoming.length ? current : [incoming[0].id])
      setError('')
    } catch (requestError) {
      if (requestError?.name !== 'AbortError') setError(requestError?.message || 'The review queue could not be loaded.')
    } finally {
      setLoading(false)
      setLoadingMore(false)
      inFlightRef.current = false
      const waiters = activeLoadRef.current?.waiters || []
      activeLoadRef.current = null
      for (const resolve of waiters) resolve()
      const queued = pendingLoadsRef.current.shift()
      if (queued) window.queueMicrotask(() => {
        void loadQueue(queued.initial, queued.append, queued.cursor, {
          preserveLoaded: queued.preserveLoaded,
          forceReplace: queued.forceReplace,
          waiters: queued.waiters,
        })
      })
    }
  }, [api, nextCursor])

  loadQueueRef.current = loadQueue
  useEffect(() => {
    void loadQueueRef.current(true)
    return subscribe((type, data) => {
      if (type === 'review' && data?.action === 'deleted') {
        const id = Number(data.id)
        if (Number.isSafeInteger(id) && id > 0) deletedReviewIdsRef.current.add(id)
      }
      if (type === 'review' || type === 'resync') void loadQueueRef.current(false)
    })
  }, [subscribe])

  const updateSelection = (candidate) => {
    const allowed = candidate.filter((id) => !blockedApprovalIds.has(id))
    const capped = capReviewSelection(allowed, REVIEW_PAGE_SIZE)
    setSelectedIds(capped.ids)
    if (capped.limited) {
      setLastResult(`Selection capped at ${REVIEW_PAGE_SIZE} IDs. Deselect entries before adding others; each batch is limited to ${REVIEW_PAGE_SIZE}.`)
      setLastResultError(true)
    } else if (lastResultError) {
      setLastResult('')
      setLastResultError(false)
    }
  }

  const blockPartialCommits = (ids) => {
    if (!ids.length) return
    setBlockedApprovalIds((current) => new Set([...current, ...ids]))
    setSelectedIds((current) => current.filter((id) => !ids.includes(id)))
  }

  const requestBatch = (action) => {
    if (!busy && selectedIds.length > 0 && selectedIds.length <= REVIEW_PAGE_SIZE) {
      setPendingAction({ action, ids: [...selectedIds], single: false })
    }
  }

  const requestSingle = (action, id) => {
    if (busy || (action === 'approve' && blockedApprovalIds.has(id))) return
    setPendingAction({ action, ids: [id], single: true })
  }

  const confirmAction = async () => {
    if (!pendingAction || busy) return
    const { action, ids, single } = pendingAction
    setPendingAction(null)
    setBusy(true)
    setLastResult('')
    setLastResultError(false)
    try {
      const payload = single
        ? await api.post(`/review/${action}/${ids[0]}`, {})
        : await api.post(`/review/${action}-batch`, { ids: [...ids].sort((left, right) => left - right) })
      if (single) {
        const partial = action === 'approve' && (payload.delete_failed === true || payload.reason === 'committed_delete_failed' || (Array.isArray(payload.delete_failed) && payload.delete_failed.includes(ids[0])))
        if (partial) {
          blockPartialCommits(ids)
          setLastResult(`PARTIAL COMMIT #${ids[0]}: committed to knowledge, but queue deletion failed. Reapproval is blocked for this session. Reject only to remove the leftover queue row.`)
          setLastResultError(true)
        } else {
          setSelectedIds((current) => current.filter((id) => id !== ids[0]))
          const remaining = formatReviewRemaining(payload)
          setLastResult(action === 'reject'
            ? `#${payload.rejected_id ?? ids[0]} rejected · ${remaining}`
            : `#${ids[0]} approved · ${remaining}`)
          setLastResultError(Boolean(payload.remaining_error))
        }
      } else {
        const classified = classifyReviewResults(payload)
        blockPartialCommits(classified.partial)
        setSelectedIds((current) => current.filter((id) => !classified.successful.includes(id) && !classified.partial.includes(id)))
        setLastResult(formatReviewResults(payload, action))
        setLastResultError(classified.partial.length > 0 || Boolean(payload.remaining_error))
      }
    } catch (requestError) {
      if (single && action === 'approve' && isPartialCommitError(requestError)) {
        blockPartialCommits(ids)
        setLastResult(`PARTIAL COMMIT #${ids[0]}: committed to knowledge, but queue deletion failed. Reapproval is blocked for this session. Reject only to remove the leftover queue row.`)
      } else {
        setLastResult(`${requestError?.message || 'The review action failed.'}\nNo automatic retry was made. The queue has been refetched.`)
      }
      setLastResultError(true)
    } finally {
      await loadQueue(false, false, null, { forceReplace: true })
      setBusy(false)
    }
  }

  let content
  if (loading && rows.length === 0) content = <DataStatePanel state="loading" title="Loading review entries" description="Reading the first bounded page of pending questions and answers." skeletonRows={6} />
  else if (error && rows.length === 0) content = <DataStatePanel state="error" title="Review queue unavailable" description={error} actionLabel="Retry review queue" onAction={() => void loadQueue(true)} />
  else if (totalCount === 0 && rows.length === 0) content = <DataStatePanel state="empty" title="No entries pending" description="The live review queue is empty. New learning candidates will appear here." actionLabel="Refresh queue" onAction={() => void loadQueue(true)} />
  else if (visibleRows.length === 0) content = <DataStatePanel state="empty" title="No loaded entries match" description="Try another search or warning filter, or load the next page. Selections remain intact." actionLabel="Clear review filters" onAction={() => { setQuery(''); setFlag('all') }} />
  else content = (
    <ol className="review-list" aria-label="Loaded pending review entries">
      {visibleRows.map((entry) => <ReviewEntry key={entry.id} entry={entry} flags={getReviewFlags(entry)} selected={selectedIds.includes(entry.id)} expanded={expandedIds.includes(entry.id)} disabled={busy} blockedApproval={blockedApprovalIds.has(entry.id)} onToggleSelected={(id) => updateSelection(toggleSelection(selectedIds, id))} onToggleExpanded={(id) => setExpandedIds((current) => current.includes(id) ? current.filter((entryId) => entryId !== id) : [...current, id])} onApprove={(id) => requestSingle('approve', id)} onReject={(id) => requestSingle('reject', id)} />)}
    </ol>
  )

  return (
    <section className="demo-page review-page container" aria-labelledby="review-title">
      <header className="demo-page-header">
        <div><h1 id="review-title">Review queue</h1><p className="lead">Read loaded entries in full, then approve or reject individually or in batches of up to 100 IDs.</p></div>
        <p className="demo-disclosure"><strong>Live human approval.</strong> Selections persist across loaded pages and filters. Partial commits are loud and cannot be reapproved in this session.</p>
      </header>
      <section className="workspace-panel review-workspace" aria-label="Live paginated review queue">
        <div className="demo-toolbar review-toolbar">
          <div className="control-field search-field"><label htmlFor="review-search">Search loaded entries</label><input id="review-search" className="control-input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search loaded questions, answers or context" autoComplete="off" /></div>
          <div className="control-field"><label htmlFor="review-flag">Warning filter</label><select id="review-flag" className="control-input" value={flag} onChange={(event) => setFlag(event.target.value)}><option value="all">All loaded entries</option><option value="attention">Needs attention</option><option value="clear">No warnings</option></select></div>
        </div>
        <div className="review-summary"><div><strong>{totalCount} pending · {rows.length} loaded</strong><span>{attentionCount} with warnings in loaded rows</span></div><span>{visibleRows.length} visible</span></div>
        <div className="review-batchbar">
          <SelectVisibleControl visibleEntries={visibleRows.filter((entry) => !blockedApprovalIds.has(entry.id))} selectedIds={selectedIds} disabled={busy || loading} onChange={updateSelection} />
          <p>{selectedIds.length} selected across loaded pages{unloadedSelectionCount ? ` · ${unloadedSelectionCount} not currently rendered` : ''}</p>
          <div className="review-batch-actions"><button className="button button--quiet" type="button" disabled={busy || selectedIds.length === 0} onClick={() => requestBatch('reject')}>{busy ? 'Working…' : 'Reject selected'}</button><button className="button button--primary" type="button" disabled={busy || selectedIds.length === 0} onClick={() => requestBatch('approve')}>{busy ? 'Working…' : 'Approve selected'}</button></div>
        </div>
        {error && rows.length > 0 && <p className="inline-error" role="alert">{error} Showing the last loaded rows.</p>}
        <div className="review-content" aria-busy={busy || loadingMore}>{content}</div>
        {hasMore && <div className="review-pagination"><p>More pending entries are available on the server. Loading a page never clears existing selections.</p><button className="button button--quiet" type="button" disabled={busy || loadingMore} onClick={() => void loadQueue(false, true)}>{loadingMore ? 'Loading next page…' : `Load next ${REVIEW_PAGE_SIZE}`}</button></div>}
        <div className="review-result" role={lastResultError ? 'alert' : 'status'} aria-atomic="true">
          <p className={lastResultError ? 'review-result-error' : ''}>{busy ? 'Executing the confirmed review action and refreshing the queue…' : lastResult || 'No review action executed yet. Selections are limited to 100 IDs per batch.'}</p>
          <button className="text-link" type="button" onClick={() => void loadQueue(true)} disabled={busy || loading}>{loading ? 'Refreshing…' : 'Refresh first page'}</button>
        </div>
      </section>
      <DemoConfirmDialog pending={pendingAction ? {
        title: `${pendingAction.action === 'approve' ? 'Approve' : 'Reject'} ${pendingAction.ids.length} ${pendingAction.ids.length === 1 ? 'entry' : 'entries'}?`,
        description: pendingAction.action === 'approve' ? 'Approval attempts to commit each selected answer to the live knowledge base. Per-ID and partial-commit outcomes will be reported.' : 'Rejection permanently discards each selected pending review row.',
        command: `Queue IDs: ${pendingAction.ids.join(', ')}`,
        confirmLabel: `${pendingAction.action === 'approve' ? 'Approve' : 'Reject'} ${pendingAction.ids.length}`,
        tone: pendingAction.action === 'reject' ? 'danger' : 'primary',
        note: 'This executes one live review mutation. It is not retried automatically.',
      } : null} onCancel={() => setPendingAction(null)} onConfirm={() => void confirmAction()} />
    </section>
  )
}
