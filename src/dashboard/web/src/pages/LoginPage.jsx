import { useEffect, useRef, useState } from 'react'
import { BrandMark } from '../components/Icons.jsx'
import { useDashboard } from '../components/DashboardContext.jsx'

export default function LoginPage() {
  const { authState, authError, login, logout, retryAuth, clearAuthError } = useDashboard()
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const inputRef = useRef(null)
  const checking = authState === 'connecting'

  useEffect(() => {
    if (!checking) inputRef.current?.focus()
  }, [checking])

  const submit = async (event) => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    try {
      const accepted = await login(token)
      if (accepted) setToken('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="login-page" id="main-content">
      <section className="login-card" aria-labelledby="login-title">
        <div className="login-brand"><BrandMark /><span>Brainige</span></div>
        <p className="login-eyebrow">Local bot console</p>
        <h1 id="login-title">Connect to your dashboard</h1>
        <p className="login-intro">Enter the token configured on this computer. It is kept only in this browser tab’s session storage.</p>
        {checking ? (
          <div className="login-connecting" role="status" aria-busy="true">
            <span className="login-spinner" aria-hidden="true" />
            <h2>Checking the local service</h2>
            <p>Validating the saved session and connecting to the dashboard.</p>
            <button className="button button--quiet" type="button" onClick={() => logout('')}>Use a different token</button>
          </div>
        ) : (
          <form className="login-form" onSubmit={submit} noValidate>
            <div className="control-field">
              <label htmlFor="dashboard-token">Dashboard token</label>
              <input
                ref={inputRef}
                id="dashboard-token"
                className="control-input"
                type="password"
                value={token}
                onChange={(event) => { setToken(event.target.value); clearAuthError() }}
                autoComplete="current-password"
                spellCheck="false"
                required
                disabled={busy}
                aria-describedby={authError ? 'login-error' : 'login-privacy'}
                aria-invalid={authError ? true : undefined}
              />
            </div>
            <p id="login-privacy" className="login-privacy">Never shared with external services, added to links, or written to local storage.</p>
            {authError && <p id="login-error" className="login-error" role="alert">{authError}</p>}
            <div className="login-actions">
              <button className="button button--primary" type="submit" disabled={busy || !token.trim()}>
                {busy ? 'Connecting…' : 'Connect'}
              </button>
              {authState === 'error' && <button className="button button--quiet" type="button" onClick={() => void retryAuth()}>Retry saved session</button>}
            </div>
          </form>
        )}
        <p className="login-local">Loopback only · no external runtime requests</p>
      </section>
    </main>
  )
}
