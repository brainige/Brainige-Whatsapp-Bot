import { useMemo, useRef, useState } from 'react'
import AdminCommandRow from '../components/AdminCommandRow.jsx'
import DataStatePanel, { PreviewStateControl } from '../components/DemoDataState.jsx'
import DemoConfirmDialog from '../components/DemoConfirmDialog.jsx'
import { ADMIN_COMMANDS, ADMIN_GROUPS } from '../data/adminData.mjs'
import { filterAdminCommands, formatAdminCommand, recoverPreviewState, resolvePreviewState, validateAdminCommand } from '../data/demoLogic.mjs'

function createInitialValues() {
  return Object.fromEntries(ADMIN_COMMANDS.map((command) => [
    command.id,
    Object.fromEntries(command.fields.map((field) => [field.key, field.defaultValue ?? ''])),
  ]))
}

export default function AdminPage() {
  const [groupId, setGroupId] = useState(ADMIN_GROUPS[0].id)
  const [query, setQuery] = useState('')
  const [previewState, setPreviewState] = useState('ready')
  const [values, setValues] = useState(createInitialValues)
  const [errors, setErrors] = useState({})
  const [pending, setPending] = useState(null)
  const [result, setResult] = useState(null)
  const [announcement, setAnnouncement] = useState('')
  const previewSequenceRef = useRef(0)

  const visibleCommands = useMemo(() => {
    const matching = filterAdminCommands(ADMIN_COMMANDS, query)
    return query.trim() ? matching : matching.filter((command) => command.groupId === groupId)
  }, [groupId, query])
  const activeGroup = ADMIN_GROUPS.find((group) => group.id === groupId)
  const viewState = resolvePreviewState(previewState, ADMIN_COMMANDS.length)

  const updateValue = (commandId, key, value) => {
    setValues((current) => ({ ...current, [commandId]: { ...current[commandId], [key]: value } }))
    setErrors((current) => {
      if (!current[commandId]?.[key]) return current
      const nextFieldErrors = { ...current[commandId] }
      delete nextFieldErrors[key]
      return { ...current, [commandId]: nextFieldErrors }
    })
  }

  const showPreview = (command, commandValues) => {
    previewSequenceRef.current += 1
    const previewText = formatAdminCommand(command, commandValues)
    setResult({ command: previewText, name: command.name })
    setAnnouncement(`Demo preview ${previewSequenceRef.current} created for ${command.name}. No command ran and the bot is unchanged.`)
  }

  const requestPreview = (command) => {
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
    const previewText = formatAdminCommand(command, commandValues)
    if (command.dangerous) {
      setPending({ commandData: command, values: commandValues, previewText })
      return
    }
    showPreview(command, commandValues)
  }

  const confirmPreview = () => {
    if (!pending) return
    showPreview(pending.commandData, pending.values)
    setPending(null)
  }

  const retry = () => {
    setPreviewState(recoverPreviewState())
    setAnnouncement('Sample command bench recovered. Ready controls are visible.')
  }

  let content
  if (viewState === 'loading') {
    content = <DataStatePanel state="loading" title="Loading sample commands" description="Preparing local command forms. No bot settings are being read." skeletonRows={5} />
  } else if (viewState === 'error') {
    content = <DataStatePanel state="error" title="Sample command bench unavailable" description="This simulated local error did not change any bot setting." actionLabel="Retry sample load" onAction={retry} />
  } else if (viewState === 'empty') {
    content = <DataStatePanel state="empty" title="No sample commands" description="The empty preview is active. Choose Ready to restore all 32 command forms." />
  } else if (visibleCommands.length === 0) {
    content = <DataStatePanel state="empty" title="No commands match" description="Try a command name, syntax fragment or another search phrase." actionLabel="Clear command search" onAction={() => setQuery('')} />
  } else {
    content = (
      <div className="admin-command-content">
        <div className="admin-result-count">
          <h2>{query.trim() ? 'Matching commands' : activeGroup.label}</h2>
          <span>{visibleCommands.length} of {ADMIN_COMMANDS.length} previews</span>
        </div>
        <ul className="admin-command-list">
          {visibleCommands.map((command) => (
            <AdminCommandRow
              key={command.id}
              command={command}
              values={values[command.id]}
              errors={errors[command.id]}
              onChange={updateValue}
              onPreview={requestPreview}
            />
          ))}
        </ul>
      </div>
    )
  }

  return (
    <section className="demo-page admin-page container" aria-labelledby="admin-title">
      <header className="demo-page-header">
        <div>
          <h1 id="admin-title">Admin commands</h1>
          <p className="lead">Every non-review self-chat command, arranged into five focused groups.</p>
        </div>
        <p className="demo-disclosure"><strong>Demo command bench.</strong> Build and validate exact command previews locally. Nothing runs, no file is opened and no chat is contacted.</p>
      </header>

      <section className="workspace-panel admin-workspace" aria-label="Sample admin command bench">
        <div className="demo-toolbar admin-toolbar">
          <div className="control-field search-field">
            <label htmlFor="admin-search">Search all commands</label>
            <input id="admin-search" className="control-input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search names, syntax or actions" autoComplete="off" />
          </div>
          <PreviewStateControl value={previewState} onChange={setPreviewState} />
        </div>
        <div className="admin-layout">
          <nav className="admin-groups" aria-label="Admin command groups" data-lenis-prevent>
            {ADMIN_GROUPS.map((group) => (
              <button
                key={group.id}
                type="button"
                aria-pressed={!query.trim() && groupId === group.id}
                onClick={() => { setGroupId(group.id); setQuery('') }}
              >
                <span>{group.label}</span>
                <span>{group.commands.length}</span>
              </button>
            ))}
          </nav>
          <div className="admin-command-panel">{content}</div>
        </div>
        <div className="demo-result" role="status" aria-atomic="true">
          <div>
            <strong>{result ? `${result.name} preview` : 'No preview yet'}</strong>
            <p>{result ? 'Preview only. This command was not run and your bot is unchanged.' : 'Choose a command, check its fields, then create a local preview.'}</p>
          </div>
          {result && <code>{result.command}</code>}
        </div>
      </section>
      <p className="visually-hidden" aria-live="polite" aria-atomic="true">{announcement}</p>
      <DemoConfirmDialog
        pending={pending ? {
          title: `Preview ${pending.commandData.name}?`,
          description: pending.commandData.confirmation,
          command: pending.previewText,
          confirmLabel: `Preview ${pending.commandData.command}`,
          tone: 'danger',
        } : null}
        onCancel={() => setPending(null)}
        onConfirm={confirmPreview}
      />
    </section>
  )
}
