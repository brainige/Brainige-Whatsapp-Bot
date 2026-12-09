import { useEffect, useMemo, useRef, useState } from 'react'
import AdminCommandRow from '../components/AdminCommandRow.jsx'
import DataStatePanel from '../components/DemoDataState.jsx'
import DemoConfirmDialog from '../components/DemoConfirmDialog.jsx'
import { useDashboard } from '../components/DashboardContext.jsx'
import { ADMIN_COMMANDS, ADMIN_GROUPS } from '../data/adminData.mjs'
import { buildAdminRequest } from '../data/adminRequests.mjs'
import { filterAdminCommands, formatAdminCommand, validateAdminCommand } from '../data/demoLogic.mjs'

function createInitialValues() {
  return Object.fromEntries(ADMIN_COMMANDS.map((command) => [
    command.id,
    Object.fromEntries(command.fields.map((field) => [field.key, field.defaultValue ?? ''])),
  ]))
}

export default function AdminPage() {
  const { api, trainDraft, clearTrainDraft } = useDashboard()
  const [groupId, setGroupId] = useState(ADMIN_GROUPS[0].id)
  const [query, setQuery] = useState('')
  const [values, setValues] = useState(createInitialValues)
  const [errors, setErrors] = useState({})
  const [pending, setPending] = useState(null)
  const [busyId, setBusyId] = useState(null)
  const [result, setResult] = useState(null)
  const [announcement, setAnnouncement] = useState('')
  const mountedRef = useRef(true)

  const visibleCommands = useMemo(() => {
    const matching = filterAdminCommands(ADMIN_COMMANDS, query)
    return query.trim() ? matching : matching.filter((command) => command.groupId === groupId)
  }, [groupId, query])
  const activeGroup = ADMIN_GROUPS.find((group) => group.id === groupId)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (!trainDraft?.question) return
    setGroupId('knowledge')
    setQuery('')
    setValues((current) => ({ ...current, train: { question: trainDraft.question, answer: '' } }))
    clearTrainDraft()
    window.requestAnimationFrame(() => {
      const details = document.querySelector('#admin-command-train-title')?.closest('.admin-command-row')?.querySelector('details')
      if (details) details.open = true
      document.getElementById('admin-train-answer')?.focus()
    })
  }, [trainDraft, clearTrainDraft])

  const updateValue = (commandId, key, value) => {
    setValues((current) => ({ ...current, [commandId]: { ...current[commandId], [key]: value } }))
    setErrors((current) => {
      if (!current[commandId]?.[key]) return current
      const nextFieldErrors = { ...current[commandId] }
      delete nextFieldErrors[key]
      return { ...current, [commandId]: nextFieldErrors }
    })
  }

  const execute = async (command, commandValues) => {
    if (busyId) return
    setBusyId(command.id)
    setResult(null)
    setAnnouncement(`${command.name} is executing.`)
    try {
      const request = buildAdminRequest(command, commandValues)
      const payload = await api.post(request.path, request.body)
      if (!mountedRef.current) return
      setResult({ name: command.name, reply: payload.reply || '', messages: Array.isArray(payload.messages) ? payload.messages : [], command: payload.command || '', ok: true })
      setAnnouncement(`${command.name} reply received. The server response is shown.`)
    } catch (error) {
      if (!mountedRef.current) return
      setResult({ name: command.name, error: error?.message || 'The command failed.', ok: false })
      setAnnouncement(`${command.name} failed. No automatic retry was made.`)
    } finally {
      if (mountedRef.current) setBusyId(null)
    }
  }

  const requestExecution = (command) => {
    if (busyId) return
    const commandValues = values[command.id]
    const nextErrors = validateAdminCommand(command, commandValues)
    if (Object.keys(nextErrors).length > 0) {
      setErrors((current) => ({ ...current, [command.id]: nextErrors }))
      const firstKey = command.fields.find((field) => nextErrors[field.key])?.key
      if (firstKey) document.getElementById(`admin-${command.id}-${firstKey}`)?.focus()
      const errorCount = Object.keys(nextErrors).length
      setAnnouncement(`${command.name} has ${errorCount} ${errorCount === 1 ? 'field that needs' : 'fields that need'} attention.`)
      return
    }
    setResult(null)
    if (command.dangerous) {
      setPending({ commandData: command, values: commandValues, commandText: formatAdminCommand(command, commandValues) })
      return
    }
    void execute(command, commandValues)
  }

  const confirmExecution = (typedPhrase = '') => {
    if (!pending || busyId) return
    const next = pending
    if (next.commandData.confirmationPhrase && typedPhrase !== next.commandData.confirmationPhrase) return
    setPending(null)
    void execute(next.commandData, { ...next.values, confirm: typedPhrase })
  }

  return (
    <section className="demo-page admin-page container" aria-labelledby="admin-title">
      <header className="demo-page-header">
        <div><h1 id="admin-title">Admin commands</h1><p className="lead">Every non-review self-chat command, arranged into five focused groups.</p></div>
        <p className="demo-disclosure"><strong>Live command execution.</strong> Each form sends one allowlisted request. Dangerous actions require confirmation; failed mutations are never retried automatically.</p>
      </header>

      <section className="workspace-panel admin-workspace" aria-label="Live admin commands">
        <div className="demo-toolbar admin-toolbar">
          <div className="control-field search-field"><label htmlFor="admin-search">Search all commands</label><input id="admin-search" className="control-input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search names, syntax or actions" autoComplete="off" /></div>
          <p className="admin-busy" role="status">{busyId ? `Executing ${ADMIN_COMMANDS.find((command) => command.id === busyId)?.name}…` : 'All fields start empty. Enter live IDs deliberately.'}</p>
        </div>
        <div className="admin-layout">
          <nav className="admin-groups" aria-label="Admin command groups" data-lenis-prevent>
            {ADMIN_GROUPS.map((group) => <button key={group.id} type="button" aria-pressed={!query.trim() && groupId === group.id} onClick={() => { setGroupId(group.id); setQuery('') }}><span>{group.label}</span><span>{group.commands.length}</span></button>)}
          </nav>
          <div className="admin-command-panel">
            {visibleCommands.length === 0 ? <DataStatePanel state="empty" title="No commands match" description="Try a command name, syntax fragment or another search phrase." actionLabel="Clear command search" onAction={() => setQuery('')} /> : (
              <div className="admin-command-content">
                <div className="admin-result-count"><h2>{query.trim() ? 'Matching commands' : activeGroup.label}</h2><span>{visibleCommands.length} of {ADMIN_COMMANDS.length} commands</span></div>
                <ul className="admin-command-list">
                  {visibleCommands.map((command) => <AdminCommandRow key={command.id} command={command} values={values[command.id]} errors={errors[command.id]} busy={busyId === command.id} globallyBusy={Boolean(busyId)} onChange={updateValue} onExecute={requestExecution} />)}
                </ul>
              </div>
            )}
          </div>
        </div>
        <div className={`demo-result admin-result ${result?.ok === false ? 'admin-result--error' : ''}`} role={result?.ok === false ? 'alert' : 'status'} aria-atomic="true">
          <div>
            <strong>{result ? `${result.name} ${result.ok ? 'server reply' : 'error'}` : 'No command executed yet'}</strong>
            <p>{result ? result.ok ? 'This is the live response returned by the local bot.' : 'The request failed. It was not retried automatically.' : 'Choose a command, complete its fields, then execute it once.'}</p>
          </div>
          {result?.ok && <div className="admin-reply">{result.command && <code>{result.command}</code>}<pre>{result.reply || 'The command completed without a text reply.'}</pre>{result.messages.length > 1 && <details><summary>Individual reply messages ({result.messages.length})</summary>{result.messages.map((message, index) => <pre key={index}>{message}</pre>)}</details>}</div>}
          {result?.ok === false && <p className="admin-error-text">{result.error}</p>}
        </div>
      </section>
      <p className="visually-hidden" aria-live="polite" aria-atomic="true">{announcement}</p>
      <DemoConfirmDialog pending={pending ? {
        title: `Run ${pending.commandData.name}?`,
        description: pending.commandData.confirmation,
        command: pending.commandText,
        confirmLabel: `Run ${pending.commandData.command}`,
        tone: 'danger',
        confirmPhrase: pending.commandData.confirmationPhrase,
        note: 'This executes one live mutation. Verify the target and values before continuing.',
      } : null} onCancel={() => setPending(null)} onConfirm={confirmExecution} />
    </section>
  )
}
