import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { clearSessionToken, isAuthContextCurrent, readSessionToken, storeSessionToken } from '../lib/auth.mjs'
import { createDashboardApi } from '../lib/api.mjs'
import { connectDashboardEvents } from '../lib/events.mjs'
import { observeHealth } from '../data/liveLogic.mjs'

const DashboardContext = createContext(null)

export function DashboardProvider({ children }) {
  const [token, setToken] = useState(() => readSessionToken(window.sessionStorage))
  const [authState, setAuthState] = useState(token ? 'connecting' : 'login')
  const [authError, setAuthError] = useState('')
  const [health, setHealth] = useState(null)
  const [connection, setConnection] = useState('closed')
  const [trainDraft, setTrainDraft] = useState(null)
  const listenersRef = useRef(new Set())
  const tokenRef = useRef(token)
  const authGenerationRef = useRef(0)

  const getAuthContext = useCallback(() => ({
    token: tokenRef.current,
    generation: authGenerationRef.current,
  }), [])

  const logout = useCallback((message = '') => {
    // Invalidate callbacks synchronously before React can render a new session.
    authGenerationRef.current += 1
    tokenRef.current = null
    const cleared = clearSessionToken(window.sessionStorage)
    const warning = cleared ? message : [message, 'This page is logged out, but the saved token could not be cleared. Close this tab before leaving it.'].filter(Boolean).join(' ')
    setToken(null)
    setHealth(null)
    setTrainDraft(null)
    setAuthError(warning)
    setAuthState('login')
  }, [])

  const handleUnauthorized = useCallback((captured) => {
    if (!isAuthContextCurrent(captured, getAuthContext())) return
    logout('Your session expired or was rejected. Enter the token again.')
  }, [getAuthContext, logout])

  const api = useMemo(() => createDashboardApi({
    getAuthContext,
    onUnauthorized: handleUnauthorized,
  }), [getAuthContext, handleUnauthorized])

  const validateStoredToken = useCallback(async () => {
    const attemptedToken = tokenRef.current
    if (!attemptedToken) {
      setAuthState('login')
      return
    }
    const generation = ++authGenerationRef.current
    const captured = { token: attemptedToken, generation }
    setAuthState('connecting')
    setAuthError('')
    try {
      const result = await api.health()
      if (!isAuthContextCurrent(captured, getAuthContext())) return
      setHealth(observeHealth(result, performance.now()))
      setAuthState('ready')
    } catch (error) {
      if (!isAuthContextCurrent(captured, getAuthContext()) || error?.status === 401) return
      setAuthError(error?.message || 'Cannot reach the local dashboard service.')
      setAuthState('error')
    }
  }, [api, getAuthContext])

  useEffect(() => {
    if (token) void validateStoredToken()
    else setAuthState('login')
  }, [token, validateStoredToken])

  const login = useCallback(async (candidate) => {
    const nextToken = String(candidate || '').trim()
    if (!nextToken) {
      setAuthError('Enter the dashboard token.')
      return false
    }
    const generation = ++authGenerationRef.current
    tokenRef.current = null
    setAuthError('')
    const candidateApi = createDashboardApi({ getToken: () => nextToken })
    try {
      const result = await candidateApi.health()
      if (generation !== authGenerationRef.current) return false
      storeSessionToken(window.sessionStorage, nextToken)
      tokenRef.current = nextToken
      setHealth(observeHealth(result, performance.now()))
      setToken(nextToken)
      setAuthState('ready')
      return true
    } catch (error) {
      if (generation !== authGenerationRef.current) return false
      clearSessionToken(window.sessionStorage)
      tokenRef.current = null
      setAuthState('login')
      setAuthError(error?.message || 'Cannot reach the local dashboard service.')
      return false
    }
  }, [])

  useEffect(() => {
    if (authState !== 'ready' || !token) {
      setConnection('closed')
      return undefined
    }
    const stream = connectDashboardEvents({
      api,
      onStatus: setConnection,
      onEvent: (type, data) => {
        for (const listener of listenersRef.current) listener(type, data)
      },
    })
    return () => stream.close()
  }, [api, authState, token])

  const subscribe = useCallback((listener) => {
    listenersRef.current.add(listener)
    return () => listenersRef.current.delete(listener)
  }, [])

  const prepareTrain = useCallback((question) => {
    setTrainDraft({ question: String(question || '') })
    window.location.hash = '#/admin'
  }, [])
  const clearTrainDraft = useCallback(() => setTrainDraft(null), [])

  const value = useMemo(() => ({
    api, authState, authError, health, connection, login, logout, subscribe,
    trainDraft, prepareTrain, clearTrainDraft,
    retryAuth: validateStoredToken,
    clearAuthError: () => setAuthError(''),
  }), [api, authState, authError, health, connection, login, logout, subscribe, trainDraft, prepareTrain, clearTrainDraft, validateStoredToken])

  return <DashboardContext.Provider value={value}>{children}</DashboardContext.Provider>
}

export function useDashboard() {
  const value = useContext(DashboardContext)
  if (!value) throw new Error('useDashboard must be used inside DashboardProvider')
  return value
}
