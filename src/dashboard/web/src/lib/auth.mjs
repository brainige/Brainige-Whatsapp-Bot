export const SESSION_TOKEN_KEY = 'brainige.dashboard.sessionToken'

export function isAuthContextCurrent(captured, current) {
  return Boolean(captured && current)
    && captured.token === current.token
    && captured.generation === current.generation
}

function usableStorage(storage) {
  return storage && typeof storage.getItem === 'function' ? storage : null
}

export function readSessionToken(storage) {
  try {
    const value = usableStorage(storage)?.getItem(SESSION_TOKEN_KEY)
    return typeof value === 'string' && value ? value : null
  } catch {
    return null
  }
}

export function storeSessionToken(storage, token) {
  try {
    usableStorage(storage)?.setItem(SESSION_TOKEN_KEY, String(token || ''))
  } catch {
    // Authentication still works for this render when browser storage is blocked.
  }
}

function tokenIsAbsent(storage) {
  try {
    const value = usableStorage(storage)?.getItem(SESSION_TOKEN_KEY)
    return !value
  } catch {
    return null
  }
}

export function clearSessionToken(storage) {
  const store = usableStorage(storage)
  if (!store) return true
  try {
    store.removeItem(SESSION_TOKEN_KEY)
    if (tokenIsAbsent(store) === true) return true
  } catch { /* try the empty-value fallback below */ }
  try {
    store.setItem(SESSION_TOKEN_KEY, '')
    return tokenIsAbsent(store) === true
  } catch {
    return false
  }
}
