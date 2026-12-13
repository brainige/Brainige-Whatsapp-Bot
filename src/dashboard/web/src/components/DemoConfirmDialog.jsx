import { useEffect, useLayoutEffect, useRef, useState } from 'react'

export default function DemoConfirmDialog({ pending, onCancel, onConfirm }) {
  const dialogRef = useRef(null)
  const isOpen = Boolean(pending)
  const [typedPhrase, setTypedPhrase] = useState('')
  useEffect(() => { setTypedPhrase('') }, [pending?.title, pending?.confirmPhrase])
  const phraseMatches = !pending?.confirmPhrase || typedPhrase === pending.confirmPhrase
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
    const previousScrollY = window.scrollY
    if (!dialog.open) dialog.showModal()
    document.body.style.overflow = 'hidden'
    // Native autofocus and an already-running smooth-scroll frame can otherwise
    // move the page just after the modal opens. Hold only the window position;
    // nested dialog scrolling remains native and unaffected.
    const holdPagePosition = () => {
      if (window.scrollY !== previousScrollY) window.scrollTo(0, previousScrollY)
    }
    holdPagePosition()
    window.addEventListener('scroll', holdPagePosition, { passive: true })

    return () => {
      window.removeEventListener('scroll', holdPagePosition)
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
          <p className="demo-confirm-note">{pending.note || 'This executes one live action. No automatic retry is made.'}</p>
          <form className="demo-confirm-actions" method="dialog" onSubmit={(event) => { event.preventDefault(); if (phraseMatches) onConfirm(typedPhrase) }}>
            {pending.confirmPhrase && <div className="control-field confirm-phrase-field"><label htmlFor="confirm-phrase">Type {pending.confirmPhrase} to confirm</label><input id="confirm-phrase" className="control-input" type="text" value={typedPhrase} onChange={(event) => setTypedPhrase(event.target.value)} autoComplete="off" autoFocus aria-describedby="confirm-phrase-hint" /><p id="confirm-phrase-hint" className="field-hint">Exact uppercase phrase required. Nothing is sent until it matches.</p></div>}
            <div className="demo-confirm-buttons">
              <button className="button button--quiet" type="button" value="cancel" autoFocus={!pending.confirmPhrase} onClick={onCancel}>Cancel</button>
              <button className={`button ${pending.tone === 'danger' ? 'button--danger' : 'button--primary'}`} type="submit" disabled={!phraseMatches}>
                {pending.confirmLabel}
              </button>
            </div>
          </form>
        </div>
      )}
    </dialog>
  )
}
