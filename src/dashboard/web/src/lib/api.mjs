export class ApiError extends Error {
  constructor(message, { status = 0, code = 'request_failed', payload = null } = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.payload = payload
    this.committed = Boolean(payload?.committed)
  }
}

export function redactText(value, token) {
  const text = String(value ?? '')
  const secret = String(token || '')
  return secret ? text.split(secret).join('[redacted]') : text
}

export function redactPayload(value, token) {
  if (typeof value === 'string') return redactText(value, token)
  if (Array.isArray(value)) return value.map((entry) => redactPayload(entry, token))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactPayload(entry, token)]))
  }
  return value
}

function pathWithQuery(path, query) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
  }
  const suffix = params.toString()
  return `${path}${suffix ? `?${suffix}` : ''}`
}

function errorMessage(status, payload, token) {
  if (status === 401) return 'The dashboard token was not accepted.'
  if (status === 404) return 'The requested record no longer exists.'
  if (status === 409) return redactText(payload?.error || 'The record conflicts with its current state.', token).split('_').join(' ')
  if (payload && typeof payload.error === 'string') return redactText(payload.error, token).split('_').join(' ')
  if (status >= 500) return 'The local dashboard service is unavailable. Try refreshing.'
  return `The dashboard request failed${status ? ` (${status})` : ''}.`
}

export function createDashboardApi({ getToken, getAuthContext, onUnauthorized, fetchImpl } = {}) {
  const tokenValue = () => String(typeof getToken === 'function' ? getToken() : getToken || '')
  const contextValue = () => typeof getAuthContext === 'function'
    ? { ...getAuthContext() }
    : { token: tokenValue() }
  const fetcher = fetchImpl || ((...args) => window.fetch(...args))

  async function request(path, { method = 'GET', query, body, signal } = {}) {
    const authContext = contextValue()
    const token = String(authContext.token ?? tokenValue())
    const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` }
    const options = { method, headers, cache: 'no-store', credentials: 'same-origin', signal }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      options.body = JSON.stringify(body)
    }
    let response
    try {
      response = await fetcher(pathWithQuery(path, query), options)
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      throw new ApiError('Cannot reach the local dashboard service.', { code: 'network_error' })
    }
    let payload = null
    try { payload = await response.json() } catch { /* a bare error is handled below */ }
    if (response.status === 401) onUnauthorized?.({ ...authContext, token, path })
    if (!response.ok || !payload || payload.ok !== true) {
      throw new ApiError(errorMessage(response.status, payload, token), {
        status: response.status,
        code: typeof payload?.error === 'string' ? payload.error : 'request_failed',
        payload,
      })
    }
    return payload
  }

  return {
    request,
    get: (path, options) => request(path, options),
    post: (path, body = {}, options = {}) => request(path, { ...options, method: 'POST', body }),
    health: (options) => request('/health', options),
    stats: (options) => request('/stats', options),
    review: ({ cursor, limit, ...options } = {}) => request('/review', { ...options, query: { cursor, limit } }),
    misses: (limit = 10, options = {}) => request('/misses', { ...options, query: { limit } }),
    chats: (limit = 100, options = {}) => request('/chats', { ...options, query: { limit } }),
    chatHistory: (id, limit = 200, options = {}) => request(`/chats/${encodeURIComponent(String(id))}`, { ...options, query: { limit } }),
    logs: (file, limit = 120, options = {}) => request('/logs', { ...options, query: { file, limit } }),
    vt: (limit = 500, options = {}) => request('/vt', { ...options, query: { limit } }),
    eventsTicket: (options) => request('/events/ticket', { ...options, method: 'POST', body: {} }),
  }
}
