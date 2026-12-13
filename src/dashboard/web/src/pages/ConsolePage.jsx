import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import DataStatePanel from '../components/DemoDataState.jsx'
import LogFileTabs from '../components/LogFileTabs.jsx'
import Icon from '../components/Icons.jsx'
import { useDashboard } from '../components/DashboardContext.jsx'
import { LOG_FILES, LOG_ROW_LIMIT } from '../data/demoData.mjs'
import { appendLogLine, filterLogEntries } from '../data/demoLogic.mjs'
import { createArrivalTracker, filterVtRows, sortVtRows } from '../data/liveLogic.mjs'

const LOG_EVENT_FILES = {
  'log:errors': 'errors',
  'log:admin': 'admin',
  'log:human-needed': 'human-needed',
  'log:misses': 'misses',
}
const VERDICT_LABELS = { safe: 'Safe', malicious: 'Malicious', not_checked: 'Not checked' }

function VtTable({ rows, loading, error, onRetry }) {
  if (loading && !rows.length) return <DataStatePanel state="loading" title="Loading link verdicts" description="Reading the bounded VirusTotal ledger." />
  if (error && !rows.length) return <DataStatePanel state="error" title="Link verdicts unavailable" description={error} actionLabel="Retry link ledger" onAction={onRetry} />
  if (!rows.length) return <DataStatePanel state="empty" title="No link verdicts match" description="There are no retained rows for these verdict and chat-type filters." />
  return (
    <div className="vt-table-scroll" data-lenis-prevent tabIndex={0}>
      <table className="vt-table">
        <caption>{rows.length} visible link checks · malicious first, newest within verdict</caption>
        <thead><tr><th scope="col">Time</th><th scope="col">Sender</th><th scope="col">Chat</th><th scope="col">URL</th><th scope="col">Verdict</th></tr></thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className={`vt-row vt-row--${row.verdict}`}>
              <td><time>{row.ts || 'Not recorded'}</time></td>
              <td><strong>{row.name || row.from || 'Unknown sender'}</strong><span>{row.from}</span></td>
              <td><span>{row.chat === 'group' ? 'Group' : 'DM'}</span><small>{row.chatName || 'Unnamed chat'}</small></td>
              <td><code>{row.url}</code></td>
              <td><span className={`verdict verdict--${row.verdict}`}>{VERDICT_LABELS[row.verdict] || row.verdict}</span></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export default function ConsolePage() {
  const { api, subscribe, connection } = useDashboard()
  const [rows, setRows] = useState([])
  const [fileId, setFileId] = useState(LOG_FILES[0].id)
  const [query, setQuery] = useState('')
  const [level, setLevel] = useState('all')
  const [live, setLive] = useState(true)
  const [held, setHeld] = useState(false)
  const [lastAddedId, setLastAddedId] = useState(null)
  const [logLoading, setLogLoading] = useState(true)
  const [logError, setLogError] = useState('')
  const [announcement, setAnnouncement] = useState('')
  const [vtRows, setVtRows] = useState([])
  const [vtLoading, setVtLoading] = useState(true)
  const [vtError, setVtError] = useState('')
  const [verdict, setVerdict] = useState('all')
  const [chatType, setChatType] = useState('all')
  const liveRef = useRef(live)
  const heldRef = useRef(false)
  const logRequestRef = useRef(0)
  const vtRequestRef = useRef(0)
  const logArrivalsRef = useRef(createArrivalTracker())
  const vtArrivalsRef = useRef(createArrivalTracker())
  liveRef.current = live

  const activeFile = LOG_FILES.find((file) => file.id === fileId)
  const visibleRows = useMemo(() => filterLogEntries(rows, { fileId, query, level }), [rows, fileId, query, level])
  const sourceCount = useMemo(() => rows.filter((row) => row.fileId === fileId).length, [rows, fileId])
  const visibleVtRows = useMemo(() => filterVtRows(vtRows, { verdict, chat: chatType }), [vtRows, verdict, chatType])

  const loadLogs = useCallback(async () => {
    const requestId = ++logRequestRef.current
    logArrivalsRef.current.begin()
    setLogLoading(true)
    try {
      const payload = await api.logs(activeFile.fileName, LOG_ROW_LIMIT)
      if (requestId !== logRequestRef.current) return
      const nextRows = Array.isArray(payload.rows) ? payload.rows : []
      const mergedRows = logArrivalsRef.current.finish(nextRows, { limit: LOG_ROW_LIMIT })
      setRows((current) => [
        ...current.filter((row) => row.fileId !== fileId),
        ...mergedRows,
      ])
      setLogError('')
    } catch (error) {
      if (requestId === logRequestRef.current) logArrivalsRef.current.cancel()
      if (error?.name !== 'AbortError') setLogError(error?.message || 'Log rows could not be loaded.')
    } finally {
      if (requestId === logRequestRef.current) setLogLoading(false)
    }
  }, [activeFile.fileName, api, fileId])

  const loadVt = useCallback(async () => {
    const requestId = ++vtRequestRef.current
    vtArrivalsRef.current.begin()
    setVtLoading(true)
    try {
      const payload = await api.vt(500)
      if (requestId !== vtRequestRef.current) return
      setVtRows(sortVtRows(vtArrivalsRef.current.finish(Array.isArray(payload.rows) ? payload.rows : [], { limit: 500 })))
      setVtError('')
    } catch (error) {
      if (requestId === vtRequestRef.current) vtArrivalsRef.current.cancel()
      if (error?.name !== 'AbortError') setVtError(error?.message || 'Link verdicts could not be loaded.')
    } finally {
      if (requestId === vtRequestRef.current) setVtLoading(false)
    }
  }, [api])

  const refreshAll = useCallback(() => Promise.all([loadLogs(), loadVt()]), [loadLogs, loadVt])

  useEffect(() => { void loadLogs() }, [loadLogs])
  useEffect(() => { void loadVt() }, [loadVt])

  useEffect(() => subscribe((type, data) => {
    const markHeld = () => {
      if (!heldRef.current) setAnnouncement('New data is waiting. Resume to refetch the held log and link arrivals.')
      heldRef.current = true
      setHeld(true)
    }
    if (type === 'resync') {
      if (liveRef.current) void refreshAll()
      else markHeld()
      return
    }
    if (!liveRef.current) {
      if (type === 'vt' || LOG_EVENT_FILES[type]) markHeld()
      return
    }
    if (type === 'vt') {
      vtArrivalsRef.current.add(data)
      setVtRows((current) => current.some((row) => row.id === data.id) ? sortVtRows(current) : sortVtRows([data, ...current]).slice(0, 500))
      return
    }
    const eventFileId = LOG_EVENT_FILES[type]
    if (!eventFileId) return
    const line = { ...data, fileId: data.fileId || eventFileId }
    logArrivalsRef.current.add(line)
    setRows((current) => current.some((row) => row.id === line.id) ? current : appendLogLine(current, line, { live: true }))
    if (eventFileId === fileId) setLastAddedId(line.id)
  }), [fileId, refreshAll, subscribe])

  useEffect(() => {
    if (lastAddedId === null) return undefined
    const timer = window.setTimeout(() => setLastAddedId(null), 1000)
    return () => window.clearTimeout(timer)
  }, [lastAddedId])

  const toggleLive = () => {
    const next = !live
    setLive(next)
    if (next) {
      setAnnouncement('Live view resumed. Refreshing retained rows so no arrivals are lost.')
      heldRef.current = false
      setHeld(false)
      void refreshAll()
    } else {
      setAnnouncement('Live view paused. Resume to refetch every held arrival.')
    }
  }

  const selectFile = (nextFileId) => {
    setFileId(nextFileId)
    setLastAddedId(null)
    setLogError('')
  }

  const clearFilters = () => {
    setQuery('')
    setLevel('all')
    window.requestAnimationFrame(() => document.getElementById('log-search')?.focus())
  }

  let panelContent
  if (logLoading && sourceCount === 0) {
    panelContent = <DataStatePanel state="loading" title={`Loading ${activeFile.fileName}`} description="Reading the latest retained log lines from the local service." />
  } else if (logError && sourceCount === 0) {
    panelContent = <DataStatePanel state="error" title="Log file unavailable" description={logError} actionLabel="Retry log load" onAction={() => void loadLogs()} />
  } else if (sourceCount === 0) {
    panelContent = <DataStatePanel state="empty" title="No lines in this file" description="The selected operational log currently has no retained rows." actionLabel="Refresh log" onAction={() => void loadLogs()} />
  } else if (visibleRows.length === 0) {
    panelContent = <DataStatePanel state="empty" title="No lines match these filters" description="Try a different level or search phrase. Retained rows remain available." actionLabel="Clear log filters" onAction={clearFilters} />
  } else {
    panelContent = (
      <ol className="log-list" aria-label={`Live rows from ${activeFile.fileName}`} data-lenis-prevent tabIndex={0}>
        {visibleRows.map((row) => (
          <li key={row.id} className={`log-row ${row.id === lastAddedId ? 'is-new' : ''}`} onAnimationEnd={row.id === lastAddedId ? () => setLastAddedId(null) : undefined}>
            <time>{row.time}</time><span className={`log-level log-level--${String(row.level).toLowerCase()}`}>{row.level}</span><p>{row.message}</p>
          </li>
        ))}
      </ol>
    )
  }

  return (
    <section className="demo-page console-page container" aria-labelledby="console-title">
      <header className="demo-page-header">
        <div><h1 id="console-title">Console and operation logs</h1><p className="lead">Follow retained operational logs and link-check verdicts from the running bot.</p></div>
        <p className="demo-disclosure"><strong>{connection === 'live' ? 'Live local stream.' : 'Reconnecting local stream.'}</strong> Pause holds visual updates; resume refetches current data so arrivals are not lost.</p>
      </header>

      <section className="workspace-panel" aria-label="Operational log explorer">
        <LogFileTabs selectedId={fileId} onSelect={selectFile} />
        <div className="demo-toolbar">
          <div className="control-field search-field"><label htmlFor="log-search">Search log messages</label><input id="log-search" className="control-input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search retained log text" /></div>
          <div className="control-field"><label htmlFor="log-level">Level</label><select id="log-level" className="control-input" value={level} onChange={(event) => setLevel(event.target.value)}><option value="all">All levels</option><option value="ERROR">Error</option><option value="WARN">Warning</option><option value="INFO">Info</option><option value="DEBUG">Debug</option></select></div>
        </div>
        <div className="tail-controls">
          <div className="tail-actions">
            <button className="button button--quiet" type="button" onClick={toggleLive}><Icon name={live ? 'pause' : 'play'} size={16} />{live ? 'Pause live view' : 'Resume and refetch'}</button>
            <button className="button button--quiet" type="button" onClick={() => void refreshAll()} disabled={logLoading || vtLoading}>Refresh logs and links</button>
          </div>
          <p className="tail-status" role="status">{logLoading ? 'Refreshing log rows' : live ? 'Live updates on' : `Updates held${held ? ' · new data waiting' : ''}`}<span> · newest first · {LOG_ROW_LIMIT}-row cap per file</span></p>
        </div>
        {logError && sourceCount > 0 && <p className="inline-error" role="alert">{logError} Showing the last loaded rows.</p>}
        <div id="console-log-panel" className="log-panel" role="tabpanel" aria-labelledby={`log-tab-${fileId}`} tabIndex={0}>
          <div className="log-summary"><span>{activeFile.fileName}</span><span>{visibleRows.length} visible · {sourceCount} retained in this view</span></div>
          {panelContent}
        </div>
      </section>

      <section className="workspace-panel vt-panel" aria-labelledby="vt-title">
        <header className="vt-header"><div><h2 id="vt-title">VirusTotal link ledger</h2><p>Verdicts are text only; URLs are not opened by this dashboard.</p></div><button className="button button--quiet" type="button" onClick={() => void loadVt()} disabled={vtLoading}>{vtLoading ? 'Refreshing…' : 'Refresh link ledger'}</button></header>
        <div className="demo-toolbar vt-toolbar">
          <div className="control-field"><label htmlFor="vt-verdict">Verdict</label><select id="vt-verdict" className="control-input" value={verdict} onChange={(event) => setVerdict(event.target.value)}><option value="all">All verdicts</option><option value="safe">Safe</option><option value="malicious">Malicious</option><option value="not_checked">Not checked</option></select></div>
          <div className="control-field"><label htmlFor="vt-chat">Chat type</label><select id="vt-chat" className="control-input" value={chatType} onChange={(event) => setChatType(event.target.value)}><option value="all">DMs and groups</option><option value="dm">DMs only</option><option value="group">Groups only</option></select></div>
          <p className="vt-count" role="status">{visibleVtRows.length} of {vtRows.length} retained rows</p>
        </div>
        {vtError && vtRows.length > 0 && <p className="inline-error" role="alert">{vtError} Showing the last loaded rows.</p>}
        <VtTable rows={visibleVtRows} loading={vtLoading} error={vtError} onRetry={() => void loadVt()} />
      </section>
      <p className="visually-hidden" aria-live="polite" aria-atomic="true">{announcement}</p>
    </section>
  )
}
