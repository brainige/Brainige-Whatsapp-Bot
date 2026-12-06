import { useEffect, useLayoutEffect, useRef } from 'react'

export default function DemoConfirmDialog({ pending, onCancel, onConfirm }) {
  const dialogRef = useRef(null)
  const isOpen = Boolean(pending)
  // Latest-value refs: the close listener below is attached once on mount, so
  // it always reads the current pending state and the current onCancel.
  const pendingRef = useRef(pending)
  const cancelRef = useRef(onCancel)
  useLayoutEffect(() => {
    pendingRef.current = pending
    cancelRef.current = onCancel
  })

  // Listen to the native <dialog> close event directly. This one path covers
  // Escape, the method="dialog" Cancel button and programmatic closes without
  // depending on React's event-delegation details.
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return undefined
    const handleNativeClose = () => {
      // A close that arrives while pending is still set was user-initiated
      // (Escape or Cancel): pending must be cleared, the body scroll lock
      // released and the dialog allowed to reopen. React-driven closes run
      // after pending was already cleared, so they are ignored here.
      if (pendingRef.current) cancelRef.current()
    }
    dialog.addEventListener('close', handleNativeClose)
    return () => dialog.removeEventListener('close', handleNativeClose)
  }, [])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return undefined

    if (!isOpen) {
      if (dialog.open) dialog.close()
      return undefined
    }

    const previousOverflow = document.body.style.overflow
    if (!dialog.open) dialog.showModal()
    document.body.style.overflow = 'hidden'

    return () => {
      document.body.style.overflow = previousOverflow
      if (dialog.open) dialog.close()
    }
  }, [isOpen])

  return (
    <dialog
      ref={dialogRef}
      className="demo-confirm"
      aria-labelledby="demo-confirm-title"
      aria-describedby="demo-confirm-description"
      data-lenis-prevent
    >
      {pending && (
        <div className="demo-confirm-content">
          <h2 id="demo-confirm-title">{pending.title}</h2>
          <p id="demo-confirm-description">{pending.description}</p>
          {pending.command && <code className="demo-confirm-command">{pending.command}</code>}
          <p className="demo-confirm-note">Preview only. Your bot, chats, settings and files stay unchanged.</p>
          <form className="demo-confirm-actions" method="dialog">
            <button className="button button--quiet" type="submit" value="cancel" autoFocus>Cancel</button>
            <button className={`button ${pending.tone === 'danger' ? 'button--danger' : 'button--primary'}`} type="button" onClick={onConfirm}>
              {pending.confirmLabel}
            </button>
          </form>
        </div>
      )}
    </dialog>
  )
}
