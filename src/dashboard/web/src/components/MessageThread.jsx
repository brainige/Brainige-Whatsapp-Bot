import { useEffect, useRef } from 'react'
import DataStatePanel from './DemoDataState.jsx'

const DIRECTION_LABELS = { them: 'Them', bot: 'Bot', you: 'You' }

export default function MessageThread({ conversation, loading, error, onRetry, lastMessageId, onAnimationComplete, onBack }) {
  const historyRef = useRef(null)
  const followLatestRef = useRef(true)
  const previousConversationRef = useRef(conversation.id)
  const latestMessageId = conversation.messages.at(-1)?.id

  useEffect(() => {
    const history = historyRef.current
    if (!history) return
    const selectionChanged = previousConversationRef.current !== conversation.id
    if (selectionChanged || followLatestRef.current) {
      history.scrollTop = history.scrollHeight
      followLatestRef.current = true
    }
    previousConversationRef.current = conversation.id
  }, [conversation.id, latestMessageId])

  const handleScroll = (event) => {
    const history = event.currentTarget
    followLatestRef.current = history.scrollHeight - history.scrollTop - history.clientHeight <= 48
  }

  return (
    <section className="message-detail" aria-labelledby="message-thread-title" tabIndex={-1}>
      <header className="message-detail-header">
        <button className="message-back" type="button" onClick={onBack}>Back to conversations</button>
        <h2 id="message-thread-title">{conversation.name}</h2>
        <p>{conversation.kind === 'dm' ? 'Direct message' : 'Group'} · {conversation.messageCount ?? conversation.messages.length} recorded messages. Media is shown as text only.</p>
      </header>
      {loading ? <DataStatePanel state="loading" title="Loading conversation history" description="Reading the latest messages for this chat." /> : error && !conversation.historyLoaded ? (
        <DataStatePanel state="error" title="History unavailable" description={error} actionLabel="Retry history" onAction={onRetry} />
      ) : conversation.messages.length === 0 ? <DataStatePanel state="empty" title="No retained messages" description="This conversation has no readable message history yet." actionLabel="Refresh history" onAction={onRetry} /> : (
        <>
          {error && <p className="inline-error" role="alert">{error} Showing the last loaded history.</p>}
          <ol ref={historyRef} className="message-history" aria-label={`Message history for ${conversation.name}`} data-lenis-prevent tabIndex={0} onScroll={handleScroll}>
            {conversation.messages.map((message) => (
              <li key={message.id} className={`message-item message-item--${message.direction} ${message.id === lastMessageId ? 'is-new' : ''}`} onAnimationEnd={message.id === lastMessageId ? onAnimationComplete : undefined}>
                <div className="message-meta"><span className={`message-direction message-direction--${message.direction}`}>{DIRECTION_LABELS[message.direction] || message.direction}</span><time>{message.time}</time></div>
                {message.replyTo && <p className="message-reply">Replying to: {message.replyTo}</p>}
                {message.body && <p className="message-body">{message.body}</p>}
                {message.media && <p className="message-media-note"><strong>Media:</strong> {message.media}</p>}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  )
}
