export default function ReviewEntry({ entry, flags, selected, expanded, disabled, blockedApproval, onToggleSelected, onToggleExpanded, onApprove, onReject }) {
  const panelId = `review-entry-${entry.id}`
  return (
    <li className={`review-entry ${expanded ? 'is-expanded' : ''} ${blockedApproval ? 'is-partial-commit' : ''}`}>
      <label className="review-select"><input type="checkbox" checked={selected} disabled={disabled || blockedApproval} onChange={() => onToggleSelected(entry.id)} /><span className="visually-hidden">{blockedApproval ? `Entry ${entry.id} is committed and cannot be selected for approval` : `Select review entry ${entry.id}`}</span></label>
      <div className="review-entry-main">
        <div className="review-entry-topline"><code>#{entry.id}</code><span>{entry.source || 'Learning queue'}</span><time>{entry.createdAt || entry.timestamp || 'No timestamp'}</time></div>
        <button className="review-expand" type="button" aria-expanded={expanded} aria-controls={panelId} disabled={disabled} onClick={() => onToggleExpanded(entry.id)}><span>{entry.question}</span><span className="review-expand-label">{expanded ? 'Hide full entry' : 'Show full entry'}</span></button>
        {flags.length > 0 && <ul className="review-flags" aria-label="Review warnings">{flags.map((flag) => <li key={flag}>{flag}</li>)}</ul>}
        {blockedApproval && <p className="review-partial-warning" role="warning">Committed to knowledge, but queue deletion failed. Reapproval is blocked for this session; reject only to remove the leftover queue row.</p>}
        <div className="review-row-actions" aria-label={`Actions for review entry ${entry.id}`}>
          <button className="button button--quiet" type="button" data-review-action="reject" disabled={disabled} onClick={() => onReject(entry.id)}>Reject</button>
          {!blockedApproval && <button className="button button--primary" type="button" data-review-action="approve" disabled={disabled} onClick={() => onApprove(entry.id)}>Approve</button>}
        </div>
        {expanded && <dl className="review-full" id={panelId}><div><dt>Full question</dt><dd>{entry.question}</dd></div><div><dt>Full answer</dt><dd>{entry.answer}</dd></div><div className="review-context"><dt>Context</dt><dd>{entry.context || 'No additional context.'}</dd></div></dl>}
      </div>
    </li>
  )
}
