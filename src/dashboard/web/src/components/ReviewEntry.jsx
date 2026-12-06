export default function ReviewEntry({ entry, flags, selected, expanded, onToggleSelected, onToggleExpanded }) {
  const panelId = `review-entry-${entry.id}`
  return (
    <li className={`review-entry ${expanded ? 'is-expanded' : ''}`}>
      <label className="review-select">
        <input type="checkbox" checked={selected} onChange={() => onToggleSelected(entry.id)} />
        <span className="visually-hidden">Select sample entry {entry.id}</span>
      </label>
      <div className="review-entry-main">
        <div className="review-entry-topline">
          <code>#{entry.id}</code>
          <span>{entry.source}</span>
          <time>{entry.createdAt}</time>
        </div>
        <button
          className="review-expand"
          type="button"
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={() => onToggleExpanded(entry.id)}
        >
          <span>{entry.question}</span>
          <span className="review-expand-label">{expanded ? 'Hide full entry' : 'Show full entry'}</span>
        </button>
        {flags.length > 0 && (
          <ul className="review-flags" aria-label="Review warnings">
            {flags.map((flag) => <li key={flag}>{flag}</li>)}
          </ul>
        )}
        {expanded && (
          <dl className="review-full" id={panelId}>
            <div>
              <dt>Full question</dt>
              <dd>{entry.question}</dd>
            </div>
            <div>
              <dt>Full answer</dt>
              <dd>{entry.answer}</dd>
            </div>
            <div className="review-context">
              <dt>Context</dt>
              <dd>{entry.context}</dd>
            </div>
          </dl>
        )}
      </div>
    </li>
  )
}
