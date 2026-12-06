export default function AdminCommandRow({ command, values, errors, onChange, onPreview }) {
  return (
    <li className="admin-command-row">
      <div className="admin-command-intro">
        <div className="admin-command-titleline">
          <h3 id={`admin-command-${command.id}-title`}>{command.name}</h3>
          {command.dangerous && <span className="confirmation-note">Confirmation required</span>}
        </div>
        <code>{command.syntax}</code>
        <p>{command.description}</p>
      </div>
      <details className="admin-command-details">
        <summary className="admin-command-controls" aria-label={`Command controls: ${command.name}`}>Command controls</summary>
        <form className="admin-command-form" aria-labelledby={`admin-command-${command.id}-title`} onSubmit={(event) => { event.preventDefault(); onPreview(command) }} noValidate>
          {command.fields.length > 0 && (
            <div className="admin-command-fields">
              {command.fields.map((field) => {
                const id = `admin-${command.id}-${field.key}`
                const hintId = `${id}-hint`
                const errorId = `${id}-error`
                const error = errors?.[field.key]
                const describedBy = [field.hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ') || undefined
                const shared = {
                  id,
                  name: field.key,
                  value: values[field.key] ?? '',
                  required: field.required,
                  'aria-describedby': describedBy,
                  'aria-invalid': error ? true : undefined,
                  onChange: (event) => onChange(command.id, field.key, event.target.value),
                }
                return (
                  <div className="control-field admin-field" key={field.key}>
                    <label htmlFor={id}>{field.label}<span className="field-requirement">{field.required ? 'Required' : 'Optional'}</span></label>
                    {field.hint && <p className="field-hint" id={hintId}>{field.hint}</p>}
                    {field.type === 'textarea' ? (
                      <textarea {...shared} className="control-input control-textarea" rows={2} autoComplete="off" />
                    ) : field.type === 'select' ? (
                      <select {...shared} className="control-input">
                        {field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                      </select>
                    ) : (
                      <input
                        {...shared}
                        className="control-input"
                        type={field.type}
                        min={field.min}
                        max={field.max}
                        step={field.integer ? 1 : undefined}
                        autoComplete="off"
                      />
                    )}
                    <p className="field-error" id={errorId}>{error || ''}</p>
                  </div>
                )
              })}
            </div>
          )}
          <button className="button button--quiet admin-preview-button" type="submit" aria-label={`Preview ${command.syntax}`}>
            Preview command
          </button>
        </form>
      </details>
    </li>
  )
}
