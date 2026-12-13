import { LOG_ROW_LIMIT, MESSAGE_HISTORY_LIMIT, NAV_ITEMS, ROUTE_NODES } from './demoData.mjs'

const KNOWN_ROUTES = new Set(NAV_ITEMS.map((item) => item.id))

export function normalizeHash(hash) {
  const raw = String(hash || '').replace(/^#\/?/, '').split('?')[0].toLowerCase()
  if (!raw) return { id: 'status', known: true }
  if (KNOWN_ROUTES.has(raw)) return { id: raw, known: true }
  return { id: 'not-found', known: false, requested: raw.slice(0, 80) }
}

export function getRouteNodes(width, height, { viewportWidth = width } = {}) {
  const w = Math.max(1, Number(width) || 1)
  const h = Math.max(1, Number(height) || 1)
  const vw = Math.max(1, Number(viewportWidth) || 1)
  const compact = vw <= 900
  const margin = Math.min(w / 2, Math.min(72, Math.max(52, w * 0.12)))
  const left = margin / w
  const right = 1 - left
  const top = Math.min(h / 2, Math.max(104, h * 0.34)) / h
  const bottom = Math.max(top * h, Math.min(h - 44, h * 0.78)) / h
  const middle = (top + bottom) / 2
  const positions = compact
    ? {
        dm: [left, top], bot: [0.5, top], model: [right, top],
        groups: [left, bottom], logs: [0.5, bottom], review: [right, bottom],
      }
    : {
        dm: [left, top], groups: [left, bottom], bot: [0.5, middle],
        model: [right, top], review: [right, bottom], logs: [0.5, bottom],
      }

  return ROUTE_NODES.map((node) => ({
    ...node,
    x: Math.round(positions[node.id][0] * w),
    y: Math.round(positions[node.id][1] * h),
  }))
}

export function getCanvasLayout(width, height, devicePixelRatio) {
  const dpr = Math.min(2, Math.max(1, Number(devicePixelRatio) || 1))
  return {
    width: Math.max(1, Math.round((Number(width) || 0) * dpr)),
    height: Math.max(1, Math.round((Number(height) || 0) * dpr)),
    dpr,
  }
}

export function getMotionPlan({ live, paused, hidden, reduced, heroVisible }) {
  if (!paused && !hidden && !reduced && live && heroVisible) {
    return { mode: 'live', pointer: true }
  }
  return { mode: 'static', pointer: false }
}

export function stepSpring(spring, target, deltaMs) {
  const dt = Math.min(0.05, Math.max(0, Number(deltaMs) || 0) / 1000)
  const stiffness = 180
  const damping = 26
  const v = spring.v + ((target - spring.x) * stiffness - spring.v * damping) * dt
  return { x: spring.x + v * dt, v }
}

export function advancePointerFrame(pointer, springX, springY, deltaMs) {
  const nextX = stepSpring(springX, pointer.x, deltaMs)
  const nextY = stepSpring(springY, pointer.y, deltaMs)
  const elapsed = Math.min(50, Math.max(0, Number(deltaMs) || 0))
  const currentInfluence = Number.isFinite(pointer.influence) ? pointer.influence : 0
  const targetInfluence = pointer.active ? 1 : 0
  let influence = currentInfluence + (targetInfluence - currentInfluence) * (1 - Math.exp(-elapsed / 90))
  if (!pointer.active && influence < 0.002) influence = 0
  return {
    springX: nextX,
    springY: nextY,
    renderX: nextX.x,
    renderY: nextY.x,
    influence,
  }
}

export function resolveRouteCurve(from, to, pointer = { active: false }, bend = 0) {
  const mx = (from.x + to.x) / 2
  const my = (from.y + to.y) / 2
  const dx = to.x - from.x
  const dy = to.y - from.y
  const length = Math.max(1, Math.hypot(dx, dy))
  const baseX = (-dy / length) * bend * 34
  const baseY = (dx / length) * bend * 34
  const rawPx = Number.isFinite(pointer.renderX) ? pointer.renderX : pointer.x
  const rawPy = Number.isFinite(pointer.renderY) ? pointer.renderY : pointer.y
  const px = Number.isFinite(rawPx) ? rawPx : mx
  const py = Number.isFinite(rawPy) ? rawPy : my
  const weight = Number.isFinite(pointer.influence)
    ? Math.min(1, Math.max(0, pointer.influence))
    : pointer.active ? 1 : 0
  const distance = Math.hypot(px - mx, py - my)
  const influence = Math.max(0, 1 - distance / 300) * 0.55 * weight
  const rawCx = mx + baseX + (px - mx) * influence
  const rawCy = my + baseY + (py - my) * influence
  return {
    cx: Math.min(Math.max(from.x, to.x) + 80, Math.max(Math.min(from.x, to.x) - 80, rawCx)),
    cy: Math.min(Math.max(from.y, to.y) + 80, Math.max(Math.min(from.y, to.y) - 80, rawCy)),
  }
}

export function pointOnCurve(from, curve, to, t) {
  const u = 1 - t
  return {
    x: u * u * from.x + 2 * u * t * curve.cx + t * t * to.x,
    y: u * u * from.y + 2 * u * t * curve.cy + t * t * to.y,
  }
}

function normalizeSearch(value) {
  return String(value || '').trim().toLowerCase()
}

export function filterLogEntries(entries, { fileId = 'errors', query = '', level = 'all' } = {}) {
  const needle = normalizeSearch(query)
  const wantedLevel = normalizeSearch(level)
  return (Array.isArray(entries) ? entries : []).filter((entry) => {
    if (entry.fileId !== fileId) return false
    if (wantedLevel !== 'all' && normalizeSearch(entry.level) !== wantedLevel) return false
    if (!needle) return true
    return `${entry.time} ${entry.level} ${entry.message}`.toLowerCase().includes(needle)
  })
}

export function appendLogLine(entries, line, { live = true, limit = LOG_ROW_LIMIT } = {}) {
  const rows = Array.isArray(entries) ? entries : []
  if (!live || !line) return rows
  const parsedLimit = Number(limit)
  const cap = Number.isFinite(parsedLimit) ? Math.max(0, Math.floor(parsedLimit)) : LOG_ROW_LIMIT
  let retainedForFile = 0
  return [line, ...rows].filter((entry) => {
    if (entry.fileId !== line.fileId) return true
    retainedForFile += 1
    return retainedForFile <= cap
  })
}

export function filterConversations(conversations, { kind = 'all', query = '' } = {}) {
  const needle = normalizeSearch(query)
  return (Array.isArray(conversations) ? conversations : []).filter((conversation) => {
    if (kind !== 'all' && conversation.kind !== kind) return false
    if (!needle) return true
    const history = (conversation.messages || []).map((message) => `${message.body} ${message.media || ''}`).join(' ')
    return `${conversation.name} ${conversation.preview} ${history}`.toLowerCase().includes(needle)
  })
}

export function resolveSelectedConversation(conversations, selectedId) {
  const rows = Array.isArray(conversations) ? conversations : []
  return rows.find((conversation) => conversation.id === selectedId) || rows[0] || null
}

export function syncSelectedConversationId(selectedId, resolvedSelectedId) {
  return resolvedSelectedId || selectedId || null
}

export function appendIncomingMessage(conversations, conversationId, message, { limit = MESSAGE_HISTORY_LIMIT } = {}) {
  const rows = Array.isArray(conversations) ? conversations : []
  if (!message || !rows.some((conversation) => conversation.id === conversationId)) return rows
  const parsedLimit = Number(limit)
  const cap = Number.isFinite(parsedLimit) ? Math.max(0, Math.floor(parsedLimit)) : MESSAGE_HISTORY_LIMIT
  return rows.map((conversation) => {
    if (conversation.id !== conversationId) return conversation
    const messages = [...conversation.messages, message]
    return {
      ...conversation,
      messages: messages.slice(Math.max(0, messages.length - cap)),
      preview: message.body,
      time: message.time,
    }
  })
}

export function resolvePreviewState(requestedState, sourceCount) {
  if (['loading', 'empty', 'error'].includes(requestedState)) return requestedState
  return Number(sourceCount) > 0 ? 'ready' : 'empty'
}

export function recoverPreviewState() {
  return 'ready'
}

function cleanCommandValue(value) {
  return String(value ?? '')
    .split(String.fromCharCode(10)).join(' ')
    .split(String.fromCharCode(13)).join(' ')
    .trim()
}

function containsWhitespace(value) {
  return [...String(value)].some((character) => character.trim() === '')
}

export function validateAdminCommand(command, values = {}) {
  const errors = {}
  if (!command) return { command: 'Choose a valid command.' }
  for (const field of command.fields || []) {
    const raw = String(values[field.key] ?? field.defaultValue ?? '')
    const value = cleanCommandValue(raw)
    if (field.required && !value) {
      errors[field.key] = `${field.label} is required.`
      continue
    }
    if (!value) continue
    if (/[\r\n]/.test(raw)) {
      errors[field.key] = `${field.label} must be a single line.`
      continue
    }
    if (field.singleToken && containsWhitespace(value)) {
      errors[field.key] = `${field.label} must be one token without spaces.`
      continue
    }
    if (field.jid === 'group' && !/^[A-Za-z0-9._-]+@g\.us$/.test(value)) {
      errors[field.key] = `${field.label} must be an explicit JID ending in @g.us.`
      continue
    }
    if (field.jid === 'chat' && !/^[A-Za-z0-9._-]+@(c|g)\.us$/.test(value)) {
      errors[field.key] = `${field.label} must be an explicit JID ending in @c.us or @g.us.`
      continue
    }
    if (field.pauseTarget && value !== 'global' && !/^[A-Za-z0-9._-]+@(c|g)\.us$/.test(value)) {
      errors[field.key] = `${field.label} must be global or a JID ending in @c.us or @g.us.`
      continue
    }
    if (field.forbidPipe && value.includes('|')) {
      errors[field.key] = `${field.label} cannot contain the command separator |.`
      continue
    }
    if (field.type === 'number') {
      const number = Number(value)
      if (!Number.isFinite(number)) errors[field.key] = `${field.label} must be a number.`
      else if (field.integer && !Number.isInteger(number)) errors[field.key] = `${field.label} must be a whole number.`
      else if (field.min !== undefined && number < field.min) errors[field.key] = `${field.label} must be at least ${field.min}.`
      else if (field.max !== undefined && number > field.max) errors[field.key] = `${field.label} must be at most ${field.max}.`
    }
    if (field.type === 'time' && !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value)) {
      errors[field.key] = `${field.label} must be a valid 24-hour time.`
    }
  }
  return errors
}

export function formatAdminCommand(command, values = {}) {
  if (!command) return ''
  const value = (key) => cleanCommandValue(values[key])
  const optionalSuffix = (prefix, key) => value(key) ? `${prefix} ${value(key)}` : prefix
  switch (command.id) {
    case 'train': return `!train ${value('question')}|${value('answer')}`
    case 'correct': return `!correct ${value('question')}|${value('answer')}`
    case 'forget': return `!forget ${value('question')}`
    case 'blacklist': return `!blacklist ${value('target')}`
    case 'whitelist': return `!whitelist ${value('target')}`
    case 'learn-block': return `!learn_block ${value('target')}`
    case 'learn-allow': return `!learn_allow ${value('target')}`
    case 'group-allow': return optionalSuffix('!group_allow', 'group')
    case 'group-block': return optionalSuffix('!group_block', 'group')
    case 'changet': return `!changet ${value('scope')} ${value('seconds')}`
    case 'dnd-set': return `!dnd_set ${value('start')} ${value('end')}`
    case 'misses': return optionalSuffix('!misses', 'count')
    case 'sendmedia': {
      const base = `!sendmedia ${value('target')} ${value('path')}`
      return value('caption') ? `${base} ${value('caption')}` : base
    }
    default: return command.command || ''
  }
}

export function filterAdminCommands(commands, query = '') {
  const needle = normalizeSearch(query)
  const rows = Array.isArray(commands) ? commands : []
  if (!needle) return rows
  return rows.filter((command) => (
    `${command.name} ${command.syntax} ${command.description} ${command.groupLabel}`.toLowerCase().includes(needle)
  ))
}

const REVIEW_URL_TLDS = new Set([
  'com', 'net', 'org', 'co', 'in', 'io', 'info', 'biz', 'me', 'cc', 'ly',
  'xyz', 'top', 'site', 'online', 'link', 'shop', 'store', 'live', 'life',
  'world', 'space', 'website', 'club', 'fun', 'icu', 'buzz', 'rest', 'cyou',
  'sbs', 'page', 'one', 'pro', 'wiki', 'vip', 'tech', 'zone', 'click', 'today',
  'invalid',
])
const REVIEW_PAYMENT_RE = /\b(?:bkash|nagad|rocket|upi|paytm|payments?|account no|a\/c|card no)\b/i
const REVIEW_NUMBER_RE = /\+?[0-9][0-9\s().-]*[0-9]/g

function hasReviewLink(text) {
  const candidates = text.match(/(?:https?:\/\/|www\.)[^\s<>"']+|(?:[a-z0-9-]+\.)+[a-z]{2,24}(?:\/[^\s<>"']*)?/gi) || []
  return candidates.some((candidate) => {
    if (/^(?:https?:\/\/|www\.)/i.test(candidate)) return true
    const hostname = candidate.split('/')[0]
    const tld = hostname.split('.').at(-1).toLowerCase()
    return REVIEW_URL_TLDS.has(tld)
  })
}

function hasLongReviewNumber(text) {
  const candidates = text.match(REVIEW_NUMBER_RE) || []
  return candidates.some((candidate) => candidate.replace(/\D/g, '').length >= 10)
}

export function getReviewFlags(entry) {
  const text = `${entry?.question || ''} ${entry?.answer || ''}`
  const flags = []
  if (hasReviewLink(text)) flags.push('Link')
  if (REVIEW_PAYMENT_RE.test(text)) flags.push('Payment')
  if (hasLongReviewNumber(text)) flags.push('Long number')
  return flags
}

export function filterReviewEntries(entries, { query = '', flag = 'all' } = {}) {
  const needle = normalizeSearch(query)
  return (Array.isArray(entries) ? entries : []).filter((entry) => {
    const flags = getReviewFlags(entry)
    if (flag === 'attention' && flags.length === 0) return false
    if (flag === 'clear' && flags.length > 0) return false
    if (!needle) return true
    return `${entry.id} ${entry.question} ${entry.answer} ${entry.context} ${entry.source}`.toLowerCase().includes(needle)
  })
}

export function toggleSelection(selectedIds, id) {
  const next = new Set(selectedIds)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return [...next]
}

export function setVisibleSelection(selectedIds, visibleEntries, checked) {
  const next = new Set(selectedIds)
  for (const entry of visibleEntries) {
    if (checked) next.add(entry.id)
    else next.delete(entry.id)
  }
  return [...next]
}

export function resolveReviewBatch(entries, selectedIds, action) {
  const rows = Array.isArray(entries) ? entries : []
  if (!['approve', 'reject'].includes(action)) return { rows, affected: [] }
  const selected = new Set(selectedIds)
  const affected = rows.filter((entry) => selected.has(entry.id)).map((entry) => entry.id)
  if (affected.length === 0) return { rows, affected: [] }
  return { rows: rows.filter((entry) => !selected.has(entry.id)), affected }
}
