import { useEffect, useMemo, useRef, useState } from 'react'
import DataStatePanel, { PreviewStateControl } from '../components/DemoDataState.jsx'
import DemoConfirmDialog from '../components/DemoConfirmDialog.jsx'
import ReviewEntry from '../components/ReviewEntry.jsx'
import { DEMO_REVIEW_ENTRIES } from '../data/reviewData.mjs'
import { filterReviewEntries, getReviewFlags, recoverPreviewState, resolvePreviewState, resolveReviewBatch, setVisibleSelection, toggleSelection } from '../data/demoLogic.mjs'

function SelectVisibleControl({ visibleEntries, selectedIds, viewState, onChange }) {
  const ref = useRef(null)
  const visibleIds = visibleEntries.map((entry) => entry.id)
  const selectedVisible = visibleIds.filter((id) => selectedIds.includes(id)).length
  const allSelected = visibleEntries.length > 0 && selectedVisible === visibleEntries.length
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = selectedVisible > 0 && !allSelected
  }, [selectedVisible, allSelected])
  return (
    <label className="review-select-all">
      <input
        ref={ref}
        type="checkbox"
        checked={allSelected}
        disabled={viewState !== 'ready' || visibleEntries.length === 0}
        onChange={(event) => onChange(setVisibleSelection(selectedIds, visibleEntries, event.target.checked))}
      />
      <span>Select visible</span>
    </label>
  )
}

export default function ReviewPage() {
  const [rows, setRows] = useState(DEMO_REVIEW_ENTRIES)
  const [query, setQuery] = useState('')
  const [flag, setFlag] = useState('all')
  const [previewState, setPreviewState] = useState('ready')
  const [selectedIds, setSelectedIds] = useState([])
  const [expandedIds, setExpandedIds] = useState([DEMO_REVIEW_ENTRIES[0].id])
  const [pendingAction, setPendingAction] = useState(null)
  const [lastResult, setLastResult] = useState('No batch preview yet. Your bot and knowledge base are unchanged.')

  const visibleRows = useMemo(() => filterReviewEntries(rows, { query, flag }), [rows, query, flag])
  const selectedRows = rows.filter((entry) => selectedIds.includes(entry.id))
  const attentionCount = rows.filter((entry) => getReviewFlags(entry).length > 0).length
  const viewState = resolvePreviewState(previewState, rows.length)

  const toggleExpanded = (id) => {
    setExpandedIds((current) => current.includes(id) ? current.filter((entryId) => entryId !== id) : [...current, id])
  }

  const requestBatch = (action) => {
    if (selectedRows.length > 0) setPendingAction(action)
  }

  const confirmBatch = () => {
    if (!pendingAction) return
    const action = pendingAction
    const result = resolveReviewBatch(rows, selectedIds, action)
    setRows(result.rows)
    setSelectedIds([])
    setExpandedIds((current) => current.filter((id) => result.rows.some((entry) => entry.id === id)))
    setLastResult(`Demo ${action} preview removed ${result.affected.length} sample ${result.affected.length === 1 ? 'entry' : 'entries'} from this local queue view. No knowledge entry or bot state changed.`)
    setPendingAction(null)
  }

  const resetSamples = () => {
    setRows(DEMO_REVIEW_ENTRIES)
    setSelectedIds([])
    setExpandedIds([DEMO_REVIEW_ENTRIES[0].id])
    setPreviewState('ready')
    setLastResult('The six synthetic entries were restored locally. No bot data was read or changed.')
  }

  let content
  if (viewState === 'loading') {
    content = <DataStatePanel state="loading" title="Loading sample review entries" description="Preparing six synthetic questions and answers locally." skeletonRows={6} />
  } else if (viewState === 'error') {
    content = <DataStatePanel state="error" title="Sample review queue unavailable" description="This simulated local error did not change the sample queue or your bot." actionLabel="Retry sample load" onAction={() => setPreviewState(recoverPreviewState())} />
  } else if (viewState === 'empty') {
    content = <DataStatePanel state="empty" title="No sample entries pending" description={previewState === 'empty' ? 'The empty preview is active. Choose Ready or restore the six samples.' : 'Every synthetic entry has left this local queue view.'} actionLabel="Restore six samples" onAction={resetSamples} />
  } else if (visibleRows.length === 0) {
    content = <DataStatePanel state="empty" title="No entries match" description="Try another search or warning filter. Your selected entries remain selected across filters." actionLabel="Clear review filters" onAction={() => { setQuery(''); setFlag('all') }} />
  } else {
    content = (
      <ol className="review-list" aria-label="Synthetic pending review entries">
        {visibleRows.map((entry) => (
          <ReviewEntry
            key={entry.id}
            entry={entry}
            flags={getReviewFlags(entry)}
            selected={selectedIds.includes(entry.id)}
            expanded={expandedIds.includes(entry.id)}
            onToggleSelected={(id) => setSelectedIds((current) => toggleSelection(current, id))}
            onToggleExpanded={toggleExpanded}
          />
        ))}
      </ol>
    )
  }

  return (
    <section className="demo-page review-page container" aria-labelledby="review-title">
      <header className="demo-page-header">
        <div>
          <h1 id="review-title">Review queue</h1>
          <p className="lead">Read the full answer before choosing a demo batch action.</p>
        </div>
        <p className="demo-disclosure"><strong>Synthetic review queue.</strong> Six local samples include warning cases. Approving or rejecting changes only this page’s sample view.</p>
      </header>

      <section className="workspace-panel review-workspace" aria-label="Sample review queue">
        <div className="demo-toolbar review-toolbar">
          <div className="control-field search-field">
            <label htmlFor="review-search">Search full entries</label>
            <input id="review-search" className="control-input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search questions, answers or context" autoComplete="off" />
          </div>
          <div className="control-field">
            <label htmlFor="review-flag">Warning filter</label>
            <select id="review-flag" className="control-input" value={flag} onChange={(event) => setFlag(event.target.value)}>
              <option value="all">All entries</option>
              <option value="attention">Needs attention</option>
              <option value="clear">No warnings</option>
            </select>
          </div>
          <PreviewStateControl value={previewState} onChange={setPreviewState} />
        </div>

        <div className="review-summary">
          <div>
            <strong>{rows.length} pending samples</strong>
            <span>{attentionCount} with warnings</span>
          </div>
          <span>{visibleRows.length} visible</span>
        </div>

        <div className="review-batchbar">
          <SelectVisibleControl visibleEntries={visibleRows} selectedIds={selectedIds} viewState={viewState} onChange={setSelectedIds} />
          <p>{selectedRows.length} selected across all filters</p>
          <div className="review-batch-actions">
            <button className="button button--quiet" type="button" disabled={selectedRows.length === 0 || previewState !== 'ready'} onClick={() => requestBatch('reject')}>Preview reject</button>
            <button className="button button--primary" type="button" disabled={selectedRows.length === 0 || previewState !== 'ready'} onClick={() => requestBatch('approve')}>Preview approve</button>
          </div>
        </div>

        <div className="review-content">{content}</div>
        <div className="review-result" role="status" aria-atomic="true">
          <p>{lastResult}</p>
          <button className="text-link" type="button" onClick={resetSamples}>Restore six samples</button>
        </div>
      </section>

      <DemoConfirmDialog
        pending={pendingAction ? {
          title: `Preview ${pendingAction} for ${selectedRows.length} ${selectedRows.length === 1 ? 'entry' : 'entries'}?`,
          description: `This removes the selected sample ${selectedRows.length === 1 ? 'entry' : 'entries'} from the local queue view. It does not ${pendingAction === 'approve' ? 'write knowledge or send an answer' : 'delete any real review row'}.`,
          command: `Sample IDs: ${selectedRows.map((entry) => entry.id).join(', ')}`,
          confirmLabel: `Preview ${pendingAction}`,
          tone: pendingAction === 'reject' ? 'danger' : 'primary',
        } : null}
        onCancel={() => setPendingAction(null)}
        onConfirm={confirmBatch}
      />
    </section>
  )
}
