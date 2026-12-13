import { useCallback, useEffect, useRef, useState } from 'react'
import DataStatePanel from '../components/DemoDataState.jsx'
import HeroActionLink from '../components/HeroActionLink.jsx'
import Icon from '../components/Icons.jsx'
import { useDashboard } from '../components/DashboardContext.jsx'
import { createTrailingRunner, getDisplayedUptimeSeconds } from '../data/liveLogic.mjs'

function formatTime(value) {
  if (!value) return 'Not recorded'
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString()
}

function yesNo(value, yes = 'On', no = 'Off') {
  return value ? yes : no
}

function LiveUptime({ health }) {
  const [, setClockTick] = useState(0)
  useEffect(() => {
    const timer = window.setInterval(() => setClockTick((current) => current + 1), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return <>Local dashboard online · {getDisplayedUptimeSeconds(health, performance.now())}s uptime</>
}

function MetricGrid({ stats }) {
  const metrics = [
    ['Knowledge entries', stats.knowledge_entries],
    ['Embedded entries', `${stats.embedded_entries ?? 0} / ${stats.knowledge_entries ?? 0}`],
    ['Users in memory', stats.users_in_memory],
    ['Active contexts', stats.active_contexts],
    ['DM messages', stats.dm_messages],
    ['Group messages', stats.group_messages],
    ['LLM calls this session', stats.llm_calls],
    ['Knowledge hits this session', stats.knowledge_hits],
    ['Learning', yesNo(stats.learning)],
    ['Blacklisted users', stats.blacklisted_users],
    ['Learn-blocked users', stats.learn_blocked],
    ['Whitelisted groups', stats.whitelisted_groups],
    ['Blocked groups', stats.blocked_groups],
    ['Dry-run', yesNo(stats.dry_run)],
    ['Quiet terminal', yesNo(stats.quiet)],
    ['Debug detail', yesNo(stats.debug)],
    ['Global pause', stats.globally_paused ? `Paused until ${formatTime(stats.global_pause_until)}` : 'Not paused'],
    ['Quiet hours', stats.dnd?.enabled ? `${stats.dnd.start}–${stats.dnd.end} IST` : 'Off'],
  ]
  return (
    <dl className="operational-grid">
      {metrics.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value ?? 0}</dd></div>)}
    </dl>
  )
}

function RecordList({ rows, kind, onTeach }) {
  if (!rows.length) return <p className="status-empty">No {kind === 'misses' ? 'unanswered questions' : kind} on record.</p>
  return (
    <ul className="status-record-list">
      {rows.map((row, index) => (
        <li key={row.id || `${kind}-${index}`}>
          {kind === 'misses' && <><strong>{row.q || row.question || row.message || 'Unanswered question'}</strong><span>{row.count ? `${row.count} occurrences` : 'Recorded miss'}</span><button className="text-link teach-miss" type="button" onClick={() => onTeach(row.q || row.question || row.message || '')}>Teach this</button></>}
          {kind === 'contexts' && <><strong>{row.id}</strong><span>{row.messages} messages · {row.age_s}s ago · tone {row.tone || 'unknown'}</span></>}
          {kind === 'handoffs' && <><strong>{row.id}</strong><span>{row.remaining_s}s remaining</span></>}
        </li>
      ))}
    </ul>
  )
}

function AccessLists({ lists, busyKey, message, error, onRemove }) {
  const sections = [
    { id: 'blacklist', title: 'Blacklisted users', rows: lists.blacklist || [], path: '/lists/blacklist', key: 'target', action: 'remove', label: 'Remove' },
    { id: 'learnBlock', title: 'Learn-blocked users', rows: lists.learnBlock || [], path: '/lists/learnblock', key: 'target', action: 'remove', label: 'Allow learning' },
    { id: 'groupWhitelist', title: 'Allowed groups', rows: lists.groupWhitelist || [], path: '/lists/groups', key: 'id', action: 'block', label: 'Block group' },
    { id: 'groupBlacklist', title: 'Blocked groups', rows: lists.groupBlacklist || [], path: '/lists/groups', key: 'id', action: 'allow', label: 'Allow group' },
  ]
  return (
    <section className="status-panel access-lists-panel" aria-labelledby="access-lists-title">
      <h3 id="access-lists-title">Current access lists</h3>
      <div className="access-lists-grid">
        {sections.map((section) => (
          <section key={section.id} aria-label={section.title}>
            <h4>{section.title}</h4>
            {section.rows.length ? <ul>{section.rows.map((target) => {
              const key = `${section.id}:${target}`
              return <li key={key}><code>{target}</code><button className="button button--quiet" type="button" disabled={Boolean(busyKey)} onClick={() => onRemove(section, target, key)}>{busyKey === key ? 'Updating…' : section.label}</button></li>
            })}</ul> : <p className="status-empty">No entries.</p>}
          </section>
        ))}
      </div>
      {message && <p className={error ? 'inline-error' : 'list-action-result'} role={error ? 'alert' : 'status'}>{message}</p>}
    </section>
  )
}

export default function StatusPage() {
  const { api, subscribe, health, connection, prepareTrain } = useDashboard()
  const [data, setData] = useState(null)
  const [misses, setMisses] = useState([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [listBusyKey, setListBusyKey] = useState(null)
  const [listMessage, setListMessage] = useState('')
  const [listActionError, setListActionError] = useState(false)
  const initialRequestedRef = useRef(false)
  const refreshTaskRef = useRef(null)
  const trailingRef = useRef(null)

  const runRefresh = useCallback(async (initial = false) => {
    if (initial) setLoading(true)
    else setRefreshing(true)
    try {
      const [statsPayload, missesPayload] = await Promise.all([api.stats(), api.misses(10)])
      setData(statsPayload)
      setMisses(Array.isArray(missesPayload.rows) ? missesPayload.rows : [])
      setError('')
    } catch (requestError) {
      if (requestError?.name !== 'AbortError') setError(requestError?.message || 'Status data could not be loaded.')
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [api])
  refreshTaskRef.current = runRefresh
  if (!trailingRef.current) {
    trailingRef.current = createTrailingRunner(async () => {
      const initial = initialRequestedRef.current
      initialRequestedRef.current = false
      await refreshTaskRef.current(initial)
    })
  }
  const refresh = useCallback((initial = false) => {
    if (initial) initialRequestedRef.current = true
    return trailingRef.current.run()
  }, [])

  useEffect(() => {
    void refresh(true)
    return subscribe((type) => {
      if (type === 'stats_tick' || type === 'resync') void refresh(false)
    })
  }, [refresh, subscribe])

  const removeListEntry = async (section, target, key) => {
    if (listBusyKey) return
    setListBusyKey(key)
    setListMessage('')
    setListActionError(false)
    try {
      const payload = await api.post(section.path, { [section.key]: target, action: section.action })
      setListMessage(payload.reply || `${target} updated.`)
      await refresh(false)
    } catch (actionError) {
      setListActionError(true)
      setListMessage(actionError?.message || 'The access list could not be updated.')
    } finally {
      setListBusyKey(null)
    }
  }

  const stats = data?.stats || {}
  const client = data?.client || {}
  const services = [
    { id: 'whatsapp', label: 'WhatsApp', value: client.connected ? 'Connected' : client.active === false ? 'Inactive' : 'Not connected', detail: client.ever_ready ? 'Session has connected before' : 'Waiting for a ready session', tone: client.connected ? 'positive' : 'attention' },
    { id: 'model', label: 'Local model', value: stats.llm_available ? 'Available' : 'Offline', detail: stats.semantic_ready ? 'Semantic model ready' : 'Semantic model not ready', tone: stats.llm_available ? 'positive' : 'attention' },
    { id: 'knowledge', label: 'Knowledge base', value: `${stats.knowledge_entries ?? '—'} entries`, detail: `${stats.embedded_entries ?? '—'} embedded · ${stats.knowledge_hits ?? 0} hits`, tone: 'neutral' },
    { id: 'review', label: 'Review queue', value: stats.review_store_available === false ? 'Review unavailable' : `${stats.pending_review ?? '—'} pending`, detail: stats.review_store_available === false ? 'Storage error — check logs' : stats.pending_review ? 'Human approval required' : 'No entries waiting', tone: stats.review_store_available === false || stats.pending_review ? 'attention' : 'positive' },
  ]

  return (
    <div className="status-page">
      <section className="status-hero container" data-route-hero aria-labelledby="status-title">
        <div className="status-copy">
          <h1 id="status-title">Every reply. One clear route.</h1>
          <p className="lead">Message flow, local services and review work in one view.</p>
          <div className="status-action"><HeroActionLink href="#/messages">Open messages</HeroActionLink></div>
          <p className="sample-note live-note"><span className={`live-dot live-dot--${connection}`} />{health ? <LiveUptime health={health} /> : 'Reading local service health'}</p>
        </div>
        <div className="route-map-region" role="group" aria-label="Interactive message routes" />
        <dl className="service-rail" aria-label="Live service health" aria-busy={loading}>
          {services.map((service) => (
            <div key={service.id} className={`service-item service-item--${service.tone}`}>
              <dt>{service.label}</dt><dd>{loading && !data ? 'Loading…' : service.value}</dd><dd className="service-detail">{loading && !data ? 'Contacting the local service' : service.detail}</dd>
            </div>
          ))}
        </dl>
      </section>

      <div className="status-operations container">
        <header className="status-operations-header">
          <div><h2>Operational snapshot</h2><p>{data?.server_time ? `Updated ${formatTime(data.server_time)}` : 'Live data from the running bot.'}</p></div>
          <button className="button button--quiet" type="button" onClick={() => void refresh(false)} disabled={loading || refreshing}><Icon name="play" size={15} />{refreshing ? 'Refreshing…' : 'Refresh status'}</button>
        </header>
        {loading && !data ? <DataStatePanel state="loading" title="Loading bot status" description="Reading service health, statistics and operational records." /> : error && !data ? (
          <DataStatePanel state="error" title="Status unavailable" description={error} actionLabel="Retry status" onAction={() => void refresh(true)} />
        ) : data ? (
          <>
            {error && <p className="inline-error" role="alert">{error} Showing the last successful snapshot.</p>}
            <section className="status-panel" aria-labelledby="metrics-title"><h3 id="metrics-title">Runtime metrics</h3><MetricGrid stats={stats} /></section>
            <div className="status-two-column">
              <section className="status-panel" aria-labelledby="digest-title"><h3 id="digest-title">Daily digest</h3>{data.digest_text ? <pre className="digest-text">{data.digest_text}</pre> : <p className="status-empty">No digest activity yet.</p>}</section>
              <section className="status-panel" aria-labelledby="misses-title"><h3 id="misses-title">Top unanswered questions</h3><RecordList rows={misses} kind="misses" onTeach={prepareTrain} /></section>
            </div>
            <div className="status-two-column">
              <section className="status-panel" aria-labelledby="contexts-title"><h3 id="contexts-title">Active contexts</h3><RecordList rows={data.contexts || []} kind="contexts" /></section>
              <section className="status-panel" aria-labelledby="handoffs-title"><h3 id="handoffs-title">Owner handoffs</h3><RecordList rows={data.handoffs || []} kind="handoffs" /></section>
            </div>
            <AccessLists lists={data.lists || {}} busyKey={listBusyKey} message={listMessage} error={listActionError} onRemove={removeListEntry} />
            <section className="status-panel" aria-labelledby="top-used-title"><h3 id="top-used-title">Most-used knowledge entries</h3>{stats.top_used?.length ? <ol className="top-used-list">{stats.top_used.map((row, index) => <li key={`${row.message}-${index}`}><span>{row.message}</span><strong>{row.uses} uses</strong></li>)}</ol> : <p className="status-empty">No knowledge usage recorded yet.</p>}</section>
          </>
        ) : null}
      </div>
    </div>
  )
}
