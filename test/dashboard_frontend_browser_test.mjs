/**
 * Browser regression suite for the dashboard demo frontend (production dist).
 *
 * Runs against the built app in src/dashboard/dist, served by a loopback
 * static server inside this file. No Vite process, no bot process, no network
 * access outside 127.0.0.1 (every non-loopback request is aborted).
 *
 * Covers the native <dialog> lifecycle, short-viewport actions, AdminPage
 * validation announcement grammar, and MessagesPage thread state across the
 * mobile/desktop breakpoint. The dialog checks guard Cancel, Escape, reopen,
 * Confirm, body-scroll restoration and the single native close listener.
 *
 * Run: node test/dashboard_frontend_browser_test.mjs (after npm run
 * build:dashboard). Exits non-zero when any check fails.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, readdirSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { ADMIN_GROUPS } from '../src/dashboard/web/src/data/adminData.mjs'
import { buildAdminRequest } from '../src/dashboard/web/src/data/adminRequests.mjs'
import { isAllowedRequestUrl } from './helpers/requestOrigin.mjs'

// page.evaluate/$eval below execute only fixed test-authored functions against
// the synthetic loopback demo. No page text or untrusted string is evaluated.
const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const distDir = path.join(projectRoot, 'src', 'dashboard', 'dist')
const DESKTOP_VIEWPORT = { width: 1280, height: 900 }
const MOBILE_VIEWPORT = { width: 390, height: 844 }
const SHORT_VIEWPORT = { width: 344, height: 420 }
const WAIT_OPTIONS = { timeout: 5000, polling: 'raf' }

/* ------------------------------------------------------------------ */
/* Static loopback server for the production build                    */
/* ------------------------------------------------------------------ */

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

function startStaticServer(root) {
  if (!existsSync(root)) throw new Error(`Dashboard build not found at ${root}. Run "npm run build:dashboard" first.`)
  const requests = []
  const streams = new Set()
  const tickets = new Set()
  let ticketCounter = 0
  let failure = null
  let heldMutation = null
  const heldGets = new Map()
  const messages = {
    'chat-dm': [
      { id: 'dm-them', direction: 'them', time: '2026-12-07T09:00:00Z', body: 'Hours question', media: null, replyTo: null },
      { id: 'dm-bot', direction: 'bot', time: '2026-12-07T09:01:00Z', body: 'Hours answer', media: null, replyTo: null },
      { id: 'dm-you', direction: 'you', time: '2026-12-07T09:02:00Z', body: 'Owner note', media: 'Image attachment note', replyTo: 'Hours answer' },
    ],
    'chat-group': [
      { id: 'group-them', direction: 'them', time: '2026-12-07T10:00:00Z', body: 'Group question', media: null, replyTo: null },
      { id: 'group-bot', direction: 'bot', time: '2026-12-07T10:01:00Z', body: 'Group answer', media: null, replyTo: null },
      { id: 'group-you', direction: 'you', time: '2026-12-07T10:02:00Z', body: 'Group owner note', media: null, replyTo: null },
    ],
  }
  const state = {
    messages,
    chats: [
      { id: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: 'Owner note', time: '2026-12-07T09:02:00Z', timestamp: 2, direction: 'you', messageCount: 3 },
      { id: 'chat-group', kind: 'group', name: 'Group · Unit planning', preview: 'Group owner note', time: '2026-12-07T10:02:00Z', timestamp: 1, direction: 'you', messageCount: 3 },
    ],
    logs: Object.fromEntries(['errors', 'errors-old', 'admin', 'human-needed', 'misses'].map((fileId) => [fileId, [
      { id: `${fileId}-2`, fileId, time: '2026-12-07T10:02:00Z', level: 'INFO', message: `${fileId} latest unit row` },
      { id: `${fileId}-1`, fileId, time: '2026-12-07T10:01:00Z', level: fileId === 'errors' ? 'ERROR' : 'DEBUG', message: `${fileId} earlier unit row with a deliberately long wrapped message ${'x'.repeat(180)}` },
    ]])),
    vt: [
      { id: 'vt-safe', ts: '2026-12-07T10:00:00Z', from: '12…90', name: 'Safe sender', chat: 'dm', chatName: 'DM safe', url: 'https://safe.invalid/path', verdict: 'safe' },
      { id: 'vt-bad', ts: '2026-12-07T10:01:00Z', from: '12…91', name: 'Bad sender', chat: 'group', chatName: 'Group watch', url: 'https://malicious.invalid/path', verdict: 'malicious' },
      { id: 'vt-unknown', ts: '2026-12-07T10:02:00Z', from: '12…92', name: 'Unknown sender', chat: 'dm', chatName: 'DM unknown', url: 'https://unchecked.invalid/path', verdict: 'not_checked' },
    ],
    review: [
      { id: 101, question: 'Weekend hours?', answer: 'Ten until four.', context: 'Full context one', source: 'Unit learning', createdAt: '2026-12-07T10:00:00Z', timestamp: 1 },
      { id: 102, question: 'Read guide.invalid', answer: 'Open guide.invalid/path', context: 'Full link context', source: 'Unit learning', createdAt: '2026-12-07T10:01:00Z', timestamp: 2 },
      { id: 103, question: 'Can I pay by UPI?', answer: 'Payment details.', context: 'Full payment context', source: 'Unit learning', createdAt: '2026-12-07T10:02:00Z', timestamp: 3 },
    ],
    misses: [{ q: 'Unanswered unit question', count: 2 }],
    lists: { blacklist: ['12345@c.us'], learnBlock: ['23456@c.us'], groupWhitelist: ['34567@g.us'], groupBlacklist: ['45678@g.us'] },
    knowledgeEntries: 12,
    serverTime: '2026-12-07T10:03:00Z',
  }
  let partialBatchIds = null
  const statsPayload = () => ({
    ok: true,
    stats: {
      knowledge_entries: state.knowledgeEntries, embedded_entries: 10, pending_review: state.review.length, users_in_memory: 4,
      active_contexts: 2, dm_messages: 20, group_messages: 8, llm_calls: 3, knowledge_hits: 15,
      semantic_ready: true, llm_available: true, learning: true, blacklisted_users: 1, learn_blocked: 1,
      whitelisted_groups: 2, blocked_groups: 0, dnd: { enabled: true, start: '23:00', end: '07:00' },
      dry_run: false, quiet: false, debug: true, global_pause_until: 0, globally_paused: false,
      top_used: [{ message: 'Hours question', uses: 4 }],
    },
    digest_text: 'Daily digest\n20 DM messages\n8 group messages',
    contexts: [{ id: '12…90', messages: 4, age_s: 30, tone: 'neutral' }],
    handoffs: [{ id: '12…91', remaining_s: 120 }],
    lists: state.lists,
    client: { connected: true, ever_ready: true, active: true }, server_time: state.serverTime,
  })
  const sendJson = (response, status, payload) => {
    const body = JSON.stringify(payload)
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' })
    response.end(body)
  }
  const broadcast = (type, payload) => {
    for (const stream of streams) stream.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`)
  }
  const readBody = async (request) => {
    let text = ''
    for await (const chunk of request) text += chunk
    return text ? JSON.parse(text) : {}
  }
  const server = createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url, 'http://127.0.0.1')
      const pathname = requestUrl.pathname
      if (pathname === '/events') {
        const ticket = requestUrl.searchParams.get('ticket')
        if (!tickets.delete(ticket)) { sendJson(response, 401, { ok: false, error: 'unauthorized' }); return }
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
        response.flushHeaders()
        response.write('retry: 1000\n\n')
        streams.add(response)
        response.on('close', () => streams.delete(response))
        return
      }
      const isApi = pathname === '/health' || pathname === '/stats' || pathname === '/review' || pathname === '/misses'
        || pathname === '/chats' || pathname.startsWith('/chats/') || pathname === '/logs' || pathname === '/vt'
        || pathname === '/events/ticket' || pathname.startsWith('/review/') || pathname.startsWith('/cmd/')
        || pathname.startsWith('/lists/') || pathname.startsWith('/kb/') || pathname === '/media/send' || pathname === '/misses/clear'
      if (isApi) {
        if (request.headers.authorization !== 'Bearer browser-test-token') { sendJson(response, 401, { ok: false, error: 'unauthorized' }); return }
        if (failure?.path === pathname) {
          const current = failure
          if (current.remaining > 1) failure = { ...current, remaining: current.remaining - 1 }
          else failure = null
          sendJson(response, current.status, { ok: false, error: 'unit_test_failure' })
          return
        }
        const body = request.method === 'POST' ? await readBody(request) : {}
        requests.push({ method: request.method, path: pathname, query: Object.fromEntries(requestUrl.searchParams), body })
        if (heldGets.has(pathname)) {
          const queue = heldGets.get(pathname)
          const gate = queue.shift()
          if (!queue.length) heldGets.delete(pathname)
          await gate.promise
          if (gate.status) { sendJson(response, gate.status, { ok: false, error: 'unit_test_failure' }); return }
        }
        if (heldMutation && request.method === 'POST' && pathname !== '/events/ticket') {
          const gate = heldMutation
          heldMutation = null
          await gate.promise
        }
        if (pathname === '/health') { sendJson(response, 200, { ok: true, service: 'dashboard', uptime_s: 42 }); return }
        if (pathname === '/stats') { sendJson(response, 200, statsPayload()); return }
        if (pathname === '/misses') { sendJson(response, 200, { ok: true, rows: state.misses, count: state.misses.length, limit: 10 }); return }
        if (pathname === '/review') {
          const cursor = Number(requestUrl.searchParams.get('cursor') || 0)
          const limit = Math.min(100, Math.max(1, Number(requestUrl.searchParams.get('limit') || 50)))
          const eligible = state.review.filter((row) => row.id > cursor).sort((left, right) => left.id - right.id)
          const pending = eligible.slice(0, limit)
          const hasMore = eligible.length > pending.length
          sendJson(response, 200, { ok: true, pending, count: state.review.length, next_id: state.review[0]?.id ?? null, limit, next_cursor: hasMore ? pending.at(-1)?.id ?? null : null, has_more: hasMore })
          return
        }
        if (pathname === '/logs') {
          const fileId = { 'errors.txt': 'errors', 'errors.old.txt': 'errors-old', 'admin.txt': 'admin', 'human_needed.txt': 'human-needed', 'misses.txt': 'misses' }[requestUrl.searchParams.get('file')]
          sendJson(response, 200, { ok: true, file: requestUrl.searchParams.get('file'), fileId, rows: state.logs[fileId] || [], count: (state.logs[fileId] || []).length })
          return
        }
        if (pathname === '/vt') { sendJson(response, 200, { ok: true, rows: state.vt, count: state.vt.length }); return }
        if (pathname === '/chats') {
          sendJson(response, 200, { ok: true, rows: state.chats.map((row) => ({ ...row, messages: [], historyLoaded: false })) })
          return
        }
        if (pathname.startsWith('/chats/')) {
          const id = decodeURIComponent(pathname.slice(7))
          const shell = state.chats.find((row) => row.id === id)
          if (!shell) { sendJson(response, 404, { ok: false, error: 'not_found' }); return }
          sendJson(response, 200, { ok: true, conversation: { ...shell, messages: state.messages[id], historyLoaded: true } })
          return
        }
        if (pathname === '/events/ticket') {
          ticketCounter += 1
          const ticket = `unit-ticket-${ticketCounter}`
          tickets.add(ticket)
          sendJson(response, 200, { ok: true, ticket, expires_in: 15 })
          return
        }
        const batch = /^\/review\/(approve|reject)-batch$/.exec(pathname)
        if (batch) {
          const results = body.ids.map((id) => {
            if (partialBatchIds?.has(id)) return { id, ok: false, committed: true, reason: 'committed_delete_failed' }
            return state.review.some((row) => row.id === id) ? { id, ok: true } : { id, ok: false, reason: 'not_found' }
          })
          partialBatchIds = null
          const changed = results.filter((row) => row.ok).map((row) => row.id)
          state.review = state.review.filter((row) => !changed.includes(row.id))
          const committed = results.filter((row) => row.ok || row.committed).length
          sendJson(response, 200, { ok: true, results, committed, remaining: state.review.length, delete_failed: results.filter((row) => row.committed && !row.ok).map((row) => row.id) })
          return
        }
        const single = /^\/review\/(approve|reject)\/(\d+)$/.exec(pathname)
        if (single) {
          const action = single[1]
          const id = Number(single[2])
          const exists = state.review.some((row) => row.id === id)
          if (!exists) { sendJson(response, 404, { ok: false, error: 'not_found' }); return }
          state.review = state.review.filter((row) => row.id !== id)
          sendJson(response, 200, action === 'reject'
            ? { ok: true, rejected_id: id, remaining: state.review.length }
            : { ok: true, id, committed: true, remaining: state.review.length })
          return
        }
        if (pathname === '/lists/blacklist' || pathname === '/lists/learnblock') {
          const listName = pathname === '/lists/blacklist' ? 'blacklist' : 'learnBlock'
          if (body.action === 'remove') state.lists[listName] = state.lists[listName].filter((row) => row !== body.target)
          else if (!state.lists[listName].includes(body.target)) state.lists[listName].push(body.target)
        }
        if (pathname === '/lists/groups') {
          state.lists.groupWhitelist = state.lists.groupWhitelist.filter((row) => row !== body.id)
          state.lists.groupBlacklist = state.lists.groupBlacklist.filter((row) => row !== body.id)
          const targetList = body.action === 'allow' ? state.lists.groupWhitelist : state.lists.groupBlacklist
          if (!targetList.includes(body.id)) targetList.push(body.id)
        }
        if (pathname === '/misses/clear' && body.confirm === 'CLEAR') state.misses = []
        if (request.method === 'POST') {
          const command = pathname === '/kb/clean' ? '!clean_knowledge' : pathname === '/cmd/help' ? '!help' : `dashboard ${pathname}`
          sendJson(response, 200, { ok: true, command, reply: `Live reply for ${command}`, messages: [`Live reply for ${command}`] })
          return
        }
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') { sendJson(response, 405, { ok: false, error: 'method_not_allowed' }); return }
      const resolved = path.resolve(root, `.${decodeURIComponent(pathname)}`)
      if (resolved !== root && !resolved.startsWith(root + path.sep)) { response.writeHead(403); response.end(); return }
      let filePath = resolved
      let info = await stat(filePath).catch(() => null)
      if (info?.isDirectory()) { filePath = path.join(filePath, 'index.html'); info = await stat(filePath).catch(() => null) }
      if (!info) { response.writeHead(404); response.end(); return }
      const fileBody = await readFile(filePath)
      response.writeHead(200, { 'content-type': CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream', 'content-length': fileBody.length, 'cache-control': 'no-store' })
      response.end(request.method === 'HEAD' ? undefined : fileBody)
    } catch (error) {
      sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({
      server, port: server.address().port, state, requests, broadcast, streams,
      failNext: (path, status = 503, count = 1) => { failure = { path, status, remaining: count } },
      holdNextGet: (path, status = 0) => {
        const gate = { status }
        gate.promise = new Promise((resolveGate) => { gate.release = resolveGate })
        const queue = heldGets.get(path) || []
        queue.push(gate)
        heldGets.set(path, queue)
        return gate
      },
      partialNextReviewBatch: (ids) => { partialBatchIds = new Set(ids) },
      holdNextMutation: () => {
        const gate = {}
        gate.promise = new Promise((resolveGate) => { gate.release = resolveGate })
        heldMutation = gate
        return gate
      },
    }))
  })
}

/* ------------------------------------------------------------------ */
/* Puppeteer launch (local Chrome only)                              */
/* ------------------------------------------------------------------ */

function newestVersionDir(directory) {
  const entries = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right, 'en', { numeric: true }))
  return entries.at(-1)
}

function resolveChromeExecutable() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) return process.env.PUPPETEER_EXECUTABLE_PATH
  const candidates = []
  const cacheDir = process.env.PUPPETEER_CACHE_DIR
  if (cacheDir && existsSync(cacheDir)) {
    for (const family of ['chrome', 'chrome-headless-shell']) {
      const familyDir = path.join(cacheDir, family)
      if (!existsSync(familyDir)) continue
      const newest = newestVersionDir(familyDir)
      if (!newest) continue
      for (const executable of [
        path.join(familyDir, newest, 'chrome-win64', 'chrome.exe'),
        path.join(familyDir, newest, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
      ]) {
        if (existsSync(executable)) candidates.push(executable)
      }
    }
  }
  candidates.push(
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  )
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

/* ------------------------------------------------------------------ */
/* Minimal check harness                                              */
/* ------------------------------------------------------------------ */

let checks = 0
const failures = []
const tests = []
const pageErrors = []
const consoleErrors = []
const externalRequests = []

function test(name, run) {
  tests.push({ name, run })
}

async function runChecks() {
  for (const { name, run } of tests) {
    checks += 1
    try {
      await run()
      console.log(`ok ${checks} - ${name}`)
    } catch (error) {
      failures.push({ name, message: error?.stack || error?.message || String(error) })
      console.log(`not ok ${checks} - ${name}`)
      console.log(`  ${failures.at(-1).message.split('\n').join('\n  ')}`)
    }
  }
  if (failures.length > 0) {
    console.log(`\n${failures.length} of ${checks} browser checks FAILED:`)
    for (const failure of failures) console.log(`  FAIL ${failure.name}`)
    console.log(`${checks - failures.length}/${checks} browser checks passed.`)
    process.exitCode = 1
    return
  }
  console.log(`\n${checks} browser checks passed.`)
}

/* ------------------------------------------------------------------ */
/* Page helpers                                                       */
/* ------------------------------------------------------------------ */

function makePage(browser, origin) {
  return browser.newPage().then((page) => {
    page.setDefaultTimeout(WAIT_OPTIONS.timeout)
    page.on('pageerror', (error) => pageErrors.push(String(error)))
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text())
    })
    return page.setRequestInterception(true).then(() => page.on('request', (request) => {
      const url = request.url()
      // favicon misses are browser-initiated noise, not app defects; answer
      // them locally (an abort/404 still logs a resource error).
      if (/(^|\/)favicon\.ico$/.test(new URL(url).pathname)) {
        request.respond({ status: 204, contentType: 'image/x-icon', body: '' })
        return
      }
      if (isAllowedRequestUrl(url, origin)) {
        request.continue()
        return
      }
      externalRequests.push(url)
      request.abort()
    })).then(() => page)
  })
}

async function gotoDemoRoute(page, origin, route) {
  await page.goto(`${origin}/#/${route}`, { waitUntil: 'domcontentloaded' })
  if (await page.$('.login-form')) {
    await setInputValue(page, '#dashboard-token', 'browser-test-token')
    await page.click('.login-form button[type="submit"]')
  }
  await page.waitForSelector('.app-shell h1', WAIT_OPTIONS)
}

function visibleWithinViewport(box, viewport) {
  return box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height
}

// React reads the value from a native setter; assigning .value directly is
// invisible to its change tracker.
async function setInputValue(page, selector, value) {
  await page.evaluate((inputSelector, nextValue) => {
    const input = document.querySelector(inputSelector)
    if (!input) throw new Error(`input ${inputSelector} not found`)
    const prototype = input.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value').set
    setter.call(input, nextValue)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }, selector, value)
}

function elementHandle(page, evaluate, ...args) {
  return page.evaluateHandle(evaluate, ...args)
}

async function clickElement(page, handle, label) {
  const element = handle.asElement()
  if (!element) throw new Error(`${label} not found`)
  await element.click()
}

async function disposeHandle(handle) {
  await handle.dispose()
}

async function adminRowControl(page, commandId, selector, summarySelector) {
  return elementHandle(page, (id, controlSelector, summary) => {
    const title = document.querySelector(`#admin-command-${id}-title`)
    const row = title?.closest('.admin-command-row')
    return row?.querySelector(summary ? summary : controlSelector) ?? null
  }, commandId, selector, summarySelector)
}

async function selectAdminGroup(page, label) {
  await page.waitForSelector('.admin-groups button', WAIT_OPTIONS)
  const groupHandle = await elementHandle(page, (groupLabel) => {
    const button = Array.from(document.querySelectorAll('.admin-groups button'))
      .find((candidate) => candidate.querySelector('span')?.textContent === groupLabel)
    return button ?? null
  }, label)
  await clickElement(page, groupHandle, `admin group "${label}"`)
  await disposeHandle(groupHandle)
  await page.waitForFunction((groupLabel) => Array.from(document.querySelectorAll('.admin-groups button'))
    .some((button) => button.getAttribute('aria-pressed') === 'true'
      && button.querySelector('span')?.textContent === groupLabel), WAIT_OPTIONS, label)
}

async function expandAdminRow(page, commandId) {
  const summaryHandle = await elementHandle(page, (id) => {
    const title = document.querySelector(`#admin-command-${id}-title`)
    const details = title?.closest('.admin-command-row')?.querySelector('.admin-command-details')
    if (details && !details.open) return details.querySelector('summary')
    return null
  }, commandId)
  const summary = summaryHandle.asElement()
  if (summary) await summary.click()
  await disposeHandle(summaryHandle)
}

async function clickAdminPreview(page, commandId) {
  const buttonHandle = await adminRowControl(page, commandId, '.admin-preview-button')
  await clickElement(page, buttonHandle, `preview button for ${commandId}`)
  await disposeHandle(buttonHandle)
}

function dialogState(page) {
  return page.evaluate(() => ({
    open: Boolean(document.querySelector('.demo-confirm')?.open),
    hasContent: Boolean(document.querySelector('.demo-confirm-content')),
    bodyOverflow: document.body.style.overflow,
    bodyOverflowWasHidden: document.body.style.overflow === 'hidden',
  }))
}

function messagesLayout(page) {
  return page.evaluate(() => {
    const workspace = document.querySelector('.messages-workspace')
    const sidebar = workspace?.querySelector('.conversation-sidebar')
    const detail = workspace?.querySelector('.message-detail')
    const displayOf = (element) => (element ? window.getComputedStyle(element).display : 'missing')
    return {
      workspace: Boolean(workspace),
      threadOpen: workspace?.classList.contains('is-thread-open') ?? null,
      sidebar: displayOf(sidebar),
      detail: displayOf(detail),
    }
  })
}

function announcementText(page) {
  return page.evaluate(() => document.querySelector('.admin-page .visually-hidden[aria-live="polite"]')?.textContent ?? null)
}

/* ------------------------------------------------------------------ */
/* Shared page + server state (assigned in main)                     */
/* ------------------------------------------------------------------ */

let browser = null
let page = null
let origin = null
let mockApi = null

/* ------------------------------------------------------------------ */
/* Authentication and live Status                                     */
/* ------------------------------------------------------------------ */

test('the public app requests a token without rendering private navigation or putting it in the URL', async () => {
  await page.goto(`${origin}/#/status`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.login-form', WAIT_OPTIONS)
  assert.equal(await page.$('.app-shell'), null)
  assert.equal(await page.$eval('h1', (node) => node.textContent), 'Connect to your dashboard')
  assert.equal(page.url().includes('browser-test-token'), false)
})

test('invalid auth shows an error and valid auth opens real Status data and survives reload', async () => {
  await setInputValue(page, '#dashboard-token', 'wrong-token')
  await page.click('.login-form button[type="submit"]')
  await page.waitForFunction(() => document.querySelector('#login-error')?.textContent.includes('not accepted'), WAIT_OPTIONS)
  await setInputValue(page, '#dashboard-token', 'browser-test-token')
  await page.click('.login-form button[type="submit"]')
  await page.waitForSelector('.service-rail', WAIT_OPTIONS)
  await page.waitForFunction(() => document.querySelector('.operational-grid')?.textContent.includes('20'), WAIT_OPTIONS)
  const text = await page.$eval('.status-page', (node) => node.textContent)
  for (const expected of ['WhatsApp', 'Connected', 'Local model', 'Available', '12 entries', 'Daily digest', 'Unanswered unit question', 'Active contexts', 'Owner handoffs']) {
    assert.equal(text.includes(expected), true, expected)
  }
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.app-shell .service-rail', WAIT_OPTIONS)
  assert.equal(page.url().includes('browser-test-token'), false)
})

/* ------------------------------------------------------------------ */
/* Test 1-6: <dialog> cancel / escape / confirm lifecycle             */
/* ------------------------------------------------------------------ */

test('dangerous preview opens the confirm dialog and locks the page behind it', async () => {
  await gotoDemoRoute(page, origin, 'admin')
  await selectAdminGroup(page, 'Knowledge')
  await page.waitForSelector('#admin-command-clean-knowledge-title', WAIT_OPTIONS)
  await expandAdminRow(page, 'clean-knowledge')
  await clickAdminPreview(page, 'clean-knowledge')
  await page.waitForFunction(() => Boolean(document.querySelector('.demo-confirm[open]')), WAIT_OPTIONS)
  const state = await dialogState(page)
  assert.equal(state.open, true, 'the native dialog should be open')
  assert.equal(state.hasContent, true, 'the pending confirmation content should be mounted')
  assert.equal(state.bodyOverflowWasHidden, true, 'body overflow should be hidden while the dialog is open')
  const title = await page.$eval('#demo-confirm-title', (node) => node.textContent)
  assert.equal(title, 'Run Clean knowledge?')
  const note = await page.$eval('.demo-confirm-note', (node) => node.textContent)
  assert.match(note, /executes one live mutation/)
})

test('the method="dialog" Cancel button closes natively, clears pending and restores the page', async () => {
  const cancel = await page.$('.demo-confirm-actions button[value="cancel"]')
  assert.ok(cancel, 'the Cancel button should exist')
  await cancel.click()
  await page.waitForFunction(() => !document.querySelector('.demo-confirm-content'), WAIT_OPTIONS)
  const state = await dialogState(page)
  assert.equal(state.open, false, 'Cancel should close the dialog natively')
  assert.equal(state.hasContent, false, 'Cancel should unmount the pending content')
  assert.equal(state.bodyOverflow, '', 'Cancel should restore the body overflow')
})

test('the same dangerous command reopens the dialog after Cancel', async () => {
  await clickAdminPreview(page, 'clean-knowledge')
  await page.waitForFunction(() => Boolean(document.querySelector('.demo-confirm[open] .demo-confirm-content')), WAIT_OPTIONS)
  const state = await dialogState(page)
  assert.equal(state.open, true, 'the dialog must reopen after a native Cancel close')
  assert.equal(state.hasContent, true, 'the reopened dialog must render its content again')
})

test('the Escape key closes natively, clears pending and restores the page', async () => {
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('.demo-confirm-content'), WAIT_OPTIONS)
  const state = await dialogState(page)
  assert.equal(state.open, false, 'Escape should close the dialog natively')
  assert.equal(state.hasContent, false, 'Escape should unmount the pending content')
  assert.equal(state.bodyOverflow, '', 'Escape should restore the body overflow')
})

test('the same dangerous command reopens the dialog after Escape', async () => {
  await clickAdminPreview(page, 'clean-knowledge')
  await page.waitForFunction(() => Boolean(document.querySelector('.demo-confirm[open] .demo-confirm-content')), WAIT_OPTIONS)
  const state = await dialogState(page)
  assert.equal(state.open, true, 'the dialog must reopen after a native Escape close')
  assert.equal(state.hasContent, true, 'the reopened dialog must render its content again')
})

test('Confirm executes the command once and closes the dialog cleanly', async () => {
  const confirm = await page.$('.demo-confirm-actions button.button--danger')
  assert.ok(confirm, 'the danger-tone Confirm button should exist')
  assert.equal(await confirm.evaluate((node) => node.disabled), true)
  await setInputValue(page, '#confirm-phrase', 'CLEAN')
  await confirm.click()
  await page.waitForFunction(() => !document.querySelector('.demo-confirm-content'), WAIT_OPTIONS)
  const state = await dialogState(page)
  assert.equal(state.open, false, 'Confirm should close the dialog')
  assert.equal(state.hasContent, false, 'Confirm should unmount the pending content')
  assert.equal(state.bodyOverflow, '', 'Confirm should restore the body overflow')
  await page.waitForFunction(() => document.querySelector('.demo-result code')?.textContent?.includes('!clean_knowledge'), WAIT_OPTIONS)
  const preview = await page.$eval('.demo-result code', (node) => node.textContent)
  assert.equal(preview, '!clean_knowledge')
  const announcement = await announcementText(page)
  assert.match(announcement ?? '', /Clean knowledge reply received\. The server response is shown\./)
  assert.equal(mockApi.requests.filter((row) => row.path === '/kb/clean' && row.body.confirm === 'CLEAN').length, 1)
})

/* ------------------------------------------------------------------ */
/* Test 7: short-viewport dialog action reachability                  */
/* ------------------------------------------------------------------ */

test('on a short viewport both dialog actions can be scrolled into view and Cancel still clears pending', async () => {
  await page.setViewport(SHORT_VIEWPORT)
  await clickAdminPreview(page, 'clean-knowledge')
  await page.waitForFunction(() => Boolean(document.querySelector('.demo-confirm[open] .demo-confirm-content')), WAIT_OPTIONS)
  const viewport = SHORT_VIEWPORT
  const overflow = await page.$eval('.demo-confirm', (node) => ({
    overflowY: getComputedStyle(node).overflowY,
    clientHeight: node.clientHeight,
    scrollHeight: node.scrollHeight,
  }))
  assert.equal(overflow.overflowY, 'auto', 'the dialog must own its vertical overflow')
  assert.equal(overflow.scrollHeight >= overflow.clientHeight, true, 'dialog measurements must be valid')
  for (const selector of ['.demo-confirm-actions button[value="cancel"]', '.demo-confirm-actions button.button--danger']) {
    await page.$eval(selector, (node) => node.scrollIntoView({ block: 'center' }))
    await page.waitForFunction((actionSelector) => {
      const rect = document.querySelector(actionSelector).getBoundingClientRect()
      return rect.top >= 0 && rect.bottom <= innerHeight
    }, WAIT_OPTIONS, selector)
    const box = await page.$eval(selector, (node) => {
      const rect = node.getBoundingClientRect()
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    })
    assert.equal(visibleWithinViewport(box, viewport), true, `${selector} must be reachable inside the ${viewport.width}x${viewport.height} viewport`)
  }
  const cancel = await page.$('.demo-confirm-actions button[value="cancel"]')
  await cancel.click()
  await page.waitForFunction(() => !document.querySelector('.demo-confirm-content'), WAIT_OPTIONS)
  const state = await dialogState(page)
  assert.equal(state.open, false, 'short-viewport Cancel should close the dialog')
  assert.equal(state.hasContent, false, 'short-viewport Cancel should clear pending')
  assert.equal(state.bodyOverflow, '', 'short-viewport Cancel should restore the body overflow')
  await page.setViewport(DESKTOP_VIEWPORT)
})

/* ------------------------------------------------------------------ */
/* Test 8-9: AdminPage validation announcement grammar                */
/* ------------------------------------------------------------------ */

test('the singular validation announcement reads "1 field that needs attention"', async () => {
  await selectAdminGroup(page, 'Knowledge')
  await expandAdminRow(page, 'forget')
  await setInputValue(page, '#admin-forget-question', '')
  await clickAdminPreview(page, 'forget')
  await page.waitForFunction(
    () => (document.querySelector('.admin-page .visually-hidden[aria-live="polite"]')?.textContent ?? '').includes('attention'),
    WAIT_OPTIONS,
  )
  const announcement = await announcementText(page)
  assert.equal(announcement, 'Forget a question has 1 field that needs attention.')
})

test('the plural validation announcement still reads "2 fields that need attention"', async () => {
  await selectAdminGroup(page, 'Timing and quiet hours')
  await expandAdminRow(page, 'dnd-set')
  await setInputValue(page, '#admin-dnd-set-start', '')
  await setInputValue(page, '#admin-dnd-set-end', '')
  await clickAdminPreview(page, 'dnd-set')
  await page.waitForFunction(
    () => (document.querySelector('.admin-page .visually-hidden[aria-live="polite"]')?.textContent ?? '').includes('attention'),
    WAIT_OPTIONS,
  )
  const announcement = await announcementText(page)
  assert.equal(announcement, 'Set quiet hours has 2 fields that need attention.')
})

/* ------------------------------------------------------------------ */
/* Test 10-14: MessagesPage mobile thread state across resize          */
/* ------------------------------------------------------------------ */

test('at mobile width the conversation list shows and the thread stays hidden until a chat is opened', async () => {
  await page.setViewport(MOBILE_VIEWPORT)
  await gotoDemoRoute(page, origin, 'messages')
  await page.waitForSelector('.messages-workspace .conversation-list button', WAIT_OPTIONS)
  const layout = await messagesLayout(page)
  assert.equal(layout.workspace, true, 'the messages workspace should render')
  assert.equal(layout.threadOpen, false, 'no thread should be open on arrival')
  assert.notEqual(layout.sidebar, 'none', 'the conversation list should be visible on mobile')
  assert.equal(layout.detail, 'none', 'the thread should be hidden on mobile until opened')
})

test('opening a conversation on mobile hides the list, shows the thread and moves focus into it', async () => {
  const firstButton = await page.$('.messages-workspace .conversation-list button')
  const conversationId = await page.$eval('.messages-workspace .conversation-list button', (node) => node.dataset.conversationId)
  assert.ok(conversationId, 'the conversation button should expose its id')
  await firstButton.click()
  await page.waitForFunction(() => document.querySelector('.messages-workspace')?.classList.contains('is-thread-open'), WAIT_OPTIONS)
  const layout = await messagesLayout(page)
  assert.equal(layout.threadOpen, true, 'the mobile workspace should flag the open thread')
  assert.equal(layout.sidebar, 'none', 'the conversation list should be hidden behind the open thread')
  assert.notEqual(layout.detail, 'none', 'the thread should be visible')
  const focusedIsDetail = await page.evaluate(() => document.activeElement?.classList.contains('message-detail') === true)
  assert.equal(focusedIsDetail, true, 'focus should move into the opened thread')
})

test('the mobile back button restores the conversation list and returns focus to the chat button', async () => {
  const back = await page.$('.message-back')
  assert.ok(back, 'the mobile back button should be visible while a thread is open')
  await back.click()
  await page.waitForFunction(() => !document.querySelector('.messages-workspace')?.classList.contains('is-thread-open'), WAIT_OPTIONS)
  const layout = await messagesLayout(page)
  assert.equal(layout.threadOpen, false, 'Back should close the mobile thread')
  assert.notEqual(layout.sidebar, 'none', 'the conversation list should return')
  assert.equal(layout.detail, 'none', 'the thread should hide again')
  const focusedId = await page.evaluate(() => document.activeElement?.dataset?.conversationId ?? null)
  assert.ok(focusedId, 'focus should return to the previously selected conversation button')
})

test('crossing to desktop width clears the stale mobile thread-open state', async () => {
  await page.setViewport(MOBILE_VIEWPORT)
  await gotoDemoRoute(page, origin, 'messages')
  await page.waitForSelector('.messages-workspace .conversation-list button', WAIT_OPTIONS)
  const firstButton = await page.$('.messages-workspace .conversation-list button')
  await firstButton.click()
  await page.waitForFunction(() => document.querySelector('.messages-workspace')?.classList.contains('is-thread-open'), WAIT_OPTIONS)
  const beforeResize = await messagesLayout(page)
  assert.equal(beforeResize.threadOpen, true, 'a thread should be open on mobile before the resize')
  assert.equal(beforeResize.sidebar, 'none', 'the list should be hidden behind the open mobile thread')

  await page.setViewport(DESKTOP_VIEWPORT)
  await page.waitForFunction(() => !document.querySelector('.messages-workspace')?.classList.contains('is-thread-open'), WAIT_OPTIONS)
  const layout = await messagesLayout(page)
  assert.equal(layout.threadOpen, false, 'the stale is-thread-open class must be removed when the breakpoint is crossed')
  assert.notEqual(layout.sidebar, 'none', 'the conversation list should be visible on desktop')
  assert.notEqual(layout.detail, 'none', 'the thread should also be visible on desktop')
})

test('returning to mobile width after a desktop visit shows the conversation list again', async () => {
  await page.setViewport(MOBILE_VIEWPORT)
  await page.waitForFunction(() => {
    const workspace = document.querySelector('.messages-workspace')
    return workspace && !workspace.classList.contains('is-thread-open')
  }, WAIT_OPTIONS)
  const layout = await messagesLayout(page)
  assert.equal(layout.threadOpen, false, 'no stale thread-open state may survive the desktop visit')
  assert.notEqual(layout.sidebar, 'none', 'the conversation list must be visible again on mobile')
  assert.equal(layout.detail, 'none', 'the thread should be hidden again on mobile')
})

/* ------------------------------------------------------------------ */
/* Motion and interaction states                                      */
/* ------------------------------------------------------------------ */

test('the hero action uses its authored fill/frame hover without magnetic movement', async () => {
  await gotoDemoRoute(page, origin, 'status')
  const hero = await page.$('.hero-action')
  assert.ok(hero, 'the hero action should exist')
  const before = await hero.boundingBox()
  await hero.hover()
  await page.waitForFunction(() => {
    const transform = getComputedStyle(document.querySelector('.hero-action'), '::before').transform
    return transform !== 'none' && Math.abs(new DOMMatrix(transform).a - 1) < 0.01
  }, WAIT_OPTIONS)
  const hover = await page.evaluate(() => ({
    frameOpacity: Number(getComputedStyle(document.querySelector('.hero-action'), '::after').opacity),
    iconX: new DOMMatrix(getComputedStyle(document.querySelector('.hero-action .button-icon')).transform).m41,
  }))
  assert.equal(hover.frameOpacity > 0.4, true, 'the inner frame should become visible')
  assert.equal(hover.iconX >= 3.5, true, 'the arrow should travel four pixels')
  await page.mouse.move(before.x + before.width - 4, before.y + 4)
  await new Promise((resolve) => setTimeout(resolve, 250))
  const after = await hero.boundingBox()
  assert.deepEqual(after, before, 'pointer movement must not move or magnetize the hero action')
})

test('a quiet button uses the separate sliding-fill hover and icon feedback', async () => {
  await gotoDemoRoute(page, origin, 'console')
  const button = await page.$('.tail-actions .button--quiet')
  assert.ok(button, 'the sample-tail button should exist')
  await button.hover()
  await page.waitForFunction(() => {
    const transform = getComputedStyle(document.querySelector('.tail-actions .button--quiet'), '::before').transform
    return transform !== 'none' && Math.abs(new DOMMatrix(transform).a - 1) < 0.01
  }, WAIT_OPTIONS)
  const iconX = await page.$eval('.tail-actions .button--quiet .icon', (node) => new DOMMatrix(getComputedStyle(node).transform).m41)
  assert.equal(iconX >= 1.5, true, 'the quiet-button icon should nudge two pixels')
})

test('disabled buttons keep disabled colours and suppress hover/icon motion', async () => {
  await gotoDemoRoute(page, origin, 'review')
  const selector = '.review-batch-actions .button--primary:disabled'
  await page.waitForSelector(selector, WAIT_OPTIONS)
  const readState = () => page.$eval(selector, (button) => {
    const style = getComputedStyle(button)
    return {
      color: style.color,
      background: style.backgroundColor,
      border: style.borderColor,
      duration: style.transitionDuration,
      wipe: getComputedStyle(button, '::before').display,
    }
  })
  const before = await readState()
  await page.hover(selector)
  await new Promise((resolve) => setTimeout(resolve, 350))
  assert.deepEqual(await readState(), before, 'enabled hover styling leaked into the disabled primary button')
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
  await page.mouse.move(0, 0)
  await page.hover(selector)
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.deepEqual(await readState(), before, 'reduced-motion hover styling leaked into the disabled button')
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }])

})

test('subpages render the faded route field without interactive route nodes', async () => {
  await gotoDemoRoute(page, origin, 'console')
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.route-field canvas')
    if (!canvas?.width || !canvas?.height) return false
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
    for (let index = 3; index < pixels.length; index += 4) {
      if (pixels[index] > 0) return true
    }
    return false
  }, WAIT_OPTIONS)
  const state = await page.evaluate(() => ({
    opacity: Number(getComputedStyle(document.querySelector('.route-field canvas')).opacity),
    nodes: document.querySelectorAll('.route-node').length,
  }))
  assert.ok(state.opacity > 0 && state.opacity < 1, `subpage field should be visible but faded, got opacity ${state.opacity}`)
  assert.equal(state.nodes, 0, 'ambient subpage routes must not add interactive node buttons')
})

test('route-node selection exposes only connected routes to assistive technology', async () => {
  await gotoDemoRoute(page, origin, 'status')
  await page.waitForSelector('#route-node-model', WAIT_OPTIONS)
  await page.click('#route-node-model')
  await page.waitForFunction(() => {
    const list = document.querySelector('.route-node-layer ul')
    return list?.getAttribute('aria-label') === 'Local model message routes'
    && list.querySelectorAll('li').length === 2
  }, WAIT_OPTIONS)
  const selected = await page.$eval('.route-node-layer ul', (list) => ({
    label: list.getAttribute('aria-label'),
    routes: Array.from(list.querySelectorAll('li')).map((item) => item.textContent),
  }))
  assert.equal(selected.label, 'Local model message routes')
  assert.deepEqual(selected.routes, ['Bot to local model', 'Local model to review queue'])
})

test('reduced motion removes spatial button effects, smoothing and the continuous route loop', async () => {
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
  await gotoDemoRoute(page, origin, 'status')
  const hero = await page.$('.hero-action')
  await hero.hover()
  const state = await page.evaluate(() => ({
    fillDisplay: getComputedStyle(document.querySelector('.hero-action'), '::before').display,
    frameDisplay: getComputedStyle(document.querySelector('.hero-action'), '::after').display,
    toggleDisabled: document.querySelector('.motion-toggle').disabled,
    smooth: document.documentElement.classList.contains('lenis-smooth'),
    routeClass: document.querySelector('.route-field').className,
  }))
  assert.equal(state.fillDisplay, 'none')
  assert.equal(state.frameDisplay, 'none')
  assert.equal(state.toggleDisabled, true)
  assert.equal(state.smooth, false)
  assert.match(state.routeClass, /is-ambient/)
  const box = await hero.boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  const pressedTransform = await page.$eval('.hero-action', (node) => getComputedStyle(node).transform)
  await page.mouse.up()
  assert.equal(pressedTransform, 'none', 'press feedback must not move the action under reduced motion')
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }])
})

/* ------------------------------------------------------------------ */
/* Full responsive, network and zoom sweep                            */
/* ------------------------------------------------------------------ */

test('all five routes avoid overflow and header collisions across ten target viewports', async () => {
  const viewports = [
    { width: 320, height: 700 },
    { width: 390, height: 844 },
    { width: 740, height: 360 },
    { width: 768, height: 1024 },
    { width: 900, height: 700 },
    { width: 1024, height: 768 },
    { width: 1089, height: 800 },
    { width: 1281, height: 800 },
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
  ]
  const defects = []
  for (const viewport of viewports) {
    await page.setViewport(viewport)
    for (const route of ['status', 'console', 'messages', 'admin', 'review']) {
      await gotoDemoRoute(page, origin, route)
      const result = await page.evaluate(() => {
        const rect = (selector) => {
          const box = document.querySelector(selector).getBoundingClientRect()
          return { left: box.left, right: box.right, width: box.width }
        }
        return {
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          heading: document.querySelector('h1')?.textContent ?? '',
          brand: rect('.brand'),
          nav: rect('.primary-nav'),
          actions: rect('.header-actions'),
          outsideRequests: performance.getEntriesByType('resource')
            .map((entry) => new URL(entry.name, location.href))
            .filter((url) => /^https?:$/.test(url.protocol) && url.origin !== location.origin)
            .map((url) => url.href),
        }
      })
      const label = `${route} at ${viewport.width}x${viewport.height}`
      if (result.overflow) defects.push(`${label}: horizontal page overflow`)
      if (!result.heading) defects.push(`${label}: missing h1`)
      if (viewport.width > 900) {
        if (result.brand.right > result.nav.left + 1) defects.push(`${label}: brand/navigation collision`)
        if (result.nav.right > result.actions.left + 1) defects.push(`${label}: navigation/actions collision`)
      }
      if (result.outsideRequests.length > 0) defects.push(`${label}: external requests ${result.outsideRequests.join(', ')}`)
    }
  }
  assert.deepEqual(defects, [], defects.join('\n'))
})

test('mobile Review brings the first question and answer above the fixed navigation', async () => {
  await page.setViewport({ width: 390, height: 844 })
  await gotoDemoRoute(page, origin, 'review')
  await page.waitForSelector('.review-entry', WAIT_OPTIONS)
  const position = await page.evaluate(() => {
    const entry = document.querySelector('.review-entry')
    const question = entry.querySelector('.review-expand > span:first-child')
    const answer = entry.querySelector('.review-entry-main > p, .review-full dd')
    const nav = document.querySelector('.primary-nav').getBoundingClientRect()
    return {
      questionBottom: question.getBoundingClientRect().bottom,
      answerTop: answer.getBoundingClientRect().top,
      navTop: nav.top,
    }
  })
  assert.ok(position.questionBottom <= position.navTop,
    `first question must be visible above the navigation: ${JSON.stringify(position)}`)
  assert.ok(position.answerTop < position.navTop,
    `the answer must start above the navigation: ${JSON.stringify(position)}`)
  await page.setViewport(DESKTOP_VIEWPORT)
})

test('200-percent-equivalent reflow and real 2x page scaling stay usable', async () => {
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 })
  await gotoDemoRoute(page, origin, 'review')
  // A 1440px viewport at 200% browser zoom has 720 CSS px and DPR 2.
  // Set those rendering metrics directly; headless Chrome ignores Ctrl-plus.
  await page.setViewport({ width: 720, height: 450, deviceScaleFactor: 2 })
  const after = await page.evaluate(() => ({
    width: innerWidth,
    ratio: devicePixelRatio,
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    heading: document.querySelector('h1')?.textContent ?? '',
  }))
  assert.equal(after.width, 720)
  assert.equal(after.ratio, 2)
  assert.equal(after.overflow, false, `200%-equivalent metrics caused horizontal overflow at ${after.width}px CSS width`)
  assert.equal(after.heading, 'Review queue')
  const cdp = await page.target().createCDPSession()
  await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 })
  const scale = await page.evaluate(() => visualViewport.scale)
  assert.equal(scale, 2, 'CDP must apply a real 2x page-scale factor')
  await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 })
  await cdp.detach()
})

/* ------------------------------------------------------------------ */
/* Focused text-link and dialog scroll regressions                    */
/* ------------------------------------------------------------------ */

test("Review's Refresh first page button has a visible underline", async () => {
  await page.setViewport(DESKTOP_VIEWPORT)
  await gotoDemoRoute(page, origin, 'review')
  const link = await page.$eval('.review-result button.text-link', (node) => {
    const style = getComputedStyle(node)
    const rect = node.getBoundingClientRect()
    return {
      label: node.textContent,
      display: style.display,
      visibility: style.visibility,
      textColor: style.color,
      decorationLine: style.textDecorationLine,
      decorationColor: style.textDecorationColor,
      decorationThickness: style.textDecorationThickness,
      underlineOffset: style.textUnderlineOffset,
      width: rect.width,
      height: rect.height,
    }
  })
  assert.equal(link.label, 'Refresh first page')
  assert.notEqual(link.display, 'none')
  assert.equal(link.visibility, 'visible')
  assert.equal(link.width > 0 && link.height > 0, true, 'the Restore control must be rendered in the layout')
  assert.match(link.decorationLine, /underline/)
  assert.equal(link.decorationThickness, '1px')
  assert.equal(Number.parseFloat(link.underlineOffset) > 0, true, 'the underline must use the shared positive offset')
  assert.equal(link.decorationColor, link.textColor, 'the underline must use the authored link colour')
  assert.notEqual(link.decorationColor, 'transparent')
  assert.notEqual(link.decorationColor, 'rgba(0, 0, 0, 0)')
})

test('wheel input over the dialog backdrop stays locked and scrolling resumes after Cancel', async () => {
  await page.setViewport(DESKTOP_VIEWPORT)
  await gotoDemoRoute(page, origin, 'admin')
  await selectAdminGroup(page, 'Knowledge')
  await page.waitForSelector('#admin-command-clean-knowledge-title', WAIT_OPTIONS)
  await expandAdminRow(page, 'clean-knowledge')
  await clickAdminPreview(page, 'clean-knowledge')
  await page.waitForFunction(() => document.querySelector('.demo-confirm[open]')
    && document.body.style.overflow === 'hidden', WAIT_OPTIONS)

  const before = await page.evaluate(() => ({
    y: window.scrollY,
    max: document.documentElement.scrollHeight - window.innerHeight,
  }))
  assert.equal(before.max > 0, true, 'the underlying admin page must be genuinely scrollable')
  const deltaY = before.y < before.max ? 480 : -480
  const backdrop = await page.$eval('.demo-confirm', (node) => {
    const rect = node.getBoundingClientRect()
    return {
      x: Math.floor(rect.left / 2),
      y: Math.floor(rect.top / 2),
      hasTarget: rect.left > 2 && rect.top > 2,
    }
  })
  assert.equal(backdrop.hasTarget, true, 'the probe must have a point outside the dialog and over its backdrop')
  await page.mouse.move(backdrop.x, backdrop.y)
  const wheelSettled = page.evaluate(() => new Promise((resolve) => {
    window.addEventListener('wheel', () => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.scrollY)))
    }, { once: true, passive: true })
  }))
  await page.mouse.wheel({ deltaY })
  const lockedY = await wheelSettled
  assert.equal(lockedY, before.y, 'wheel input over the backdrop must not move the page behind the dialog')

  const cancel = await page.$('.demo-confirm-actions button[value="cancel"]')
  assert.ok(cancel, 'the Cancel button should exist')
  await cancel.click()
  await page.waitForFunction(() => !document.querySelector('.demo-confirm-content'), WAIT_OPTIONS)
  const state = await dialogState(page)
  assert.equal(state.open, false, 'Cancel should close the dialog')
  assert.equal(state.bodyOverflow, '', 'Cancel should restore the body overflow')

  await page.mouse.move(DESKTOP_VIEWPORT.width / 2, DESKTOP_VIEWPORT.height / 2)
  await page.mouse.wheel({ deltaY })
  await page.waitForFunction(({ startY, delta }) => (
    delta > 0 ? window.scrollY > startY : window.scrollY < startY
  ), WAIT_OPTIONS, { startY: lockedY, delta: deltaY })
  await page.setViewport(DESKTOP_VIEWPORT)
})

/* ------------------------------------------------------------------ */
/* Live API, SSE, races, pagination and every Admin mutation          */
/* ------------------------------------------------------------------ */

test('Console renders VT filters and pause/resume refetches held log arrivals', async () => {
  await page.setViewport(DESKTOP_VIEWPORT)
  await gotoDemoRoute(page, origin, 'console')
  await page.waitForSelector('.log-list .log-row', WAIT_OPTIONS)
  await page.select('#vt-verdict', 'malicious')
  await page.waitForFunction(() => document.querySelectorAll('.vt-table tbody tr').length === 1
    && document.querySelector('.verdict--malicious')?.textContent === 'Malicious', WAIT_OPTIONS)
  await page.select('#vt-verdict', 'all')
  await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live', WAIT_OPTIONS)
  await page.click('.tail-actions button:first-child')
  const held = { id: 'stable-log-held', fileId: 'errors', time: '2026-12-07T11:00:00Z', level: 'WARN', message: 'Held stable log arrival' }
  mockApi.state.logs.errors.unshift(held)
  mockApi.broadcast('log:errors', held)
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(await page.$eval('.log-panel', (node) => node.textContent.includes('Held stable log arrival')), false)
  assert.match(await page.$eval('.tail-status', (node) => node.textContent), /new data waiting/)
  await page.click('.tail-actions button:first-child')
  await page.waitForFunction(() => !document.querySelector('.tail-status')?.textContent.includes('new data waiting'), WAIT_OPTIONS)
  await page.waitForFunction(() => document.querySelector('.log-panel')?.textContent.includes('Held stable log arrival'), WAIT_OPTIONS)
  const live = { id: 'stable-log-live', fileId: 'errors', time: '2026-12-07T11:01:00Z', level: 'INFO', message: 'Unpaused stable live arrival' }
  mockApi.broadcast('log:errors', live)
  await page.waitForFunction(() => document.querySelector('.log-panel')?.textContent.includes('Unpaused stable live arrival'), WAIT_OPTIONS)
})

test('log and VT snapshots retain stable SSE rows injected while GETs are in flight', async () => {
  await gotoDemoRoute(page, origin, 'console')
  await page.waitForSelector('.log-list', WAIT_OPTIONS)
  const logGate = mockApi.holdNextGet('/logs')
  const vtGate = mockApi.holdNextGet('/vt')
  await page.click('.tail-actions button:nth-child(2)')
  await new Promise((resolve) => setTimeout(resolve, 100))
  const log = { id: 'offset-log-in-flight', fileId: 'errors', time: '2026-12-07T11:02:00Z', level: 'ERROR', message: 'In-flight log survives older snapshot' }
  const vt = { id: 'offset-vt-in-flight', ts: '2026-12-07T11:02:00Z', from: '12…99', name: 'Race sender', chat: 'dm', chatName: 'Race chat', url: 'https://race.invalid', verdict: 'not_checked' }
  mockApi.broadcast('log:errors', log)
  mockApi.broadcast('vt', vt)
  await page.waitForFunction(() => document.querySelector('.log-panel')?.textContent.includes('In-flight log survives older snapshot'), WAIT_OPTIONS)
  logGate.release(); vtGate.release()
  await page.waitForFunction(() => document.querySelector('.log-panel')?.textContent.includes('In-flight log survives older snapshot')
    && document.querySelector('.vt-panel')?.textContent.includes('https://race.invalid'), WAIT_OPTIONS)
})

test('log clear and VT rotation replace old rows while VT live order stays malicious-first', async () => {
  await gotoDemoRoute(page, origin, 'console')
  await page.waitForSelector('.log-list', WAIT_OPTIONS)
  mockApi.state.logs.errors = []
  mockApi.state.vt = []
  await page.click('.tail-actions button:nth-child(2)')
  await page.waitForFunction(() => document.querySelector('.log-panel')?.textContent.includes('No lines in this file')
    && document.querySelector('.vt-panel')?.textContent.includes('No link verdicts match'), WAIT_OPTIONS)
  const malicious = { id: 'vt-malicious-order', ts: '2026-12-07T10:00:00Z', from: '12…91', name: 'Bad', chat: 'group', chatName: 'Group', url: 'https://malicious.invalid/first', verdict: 'malicious' }
  mockApi.broadcast('vt', malicious)
  await page.waitForFunction(() => document.querySelector('.vt-table tbody tr')?.textContent.includes('vt-malicious-order') || document.querySelector('.vt-table')?.textContent.includes('malicious.invalid/first'), WAIT_OPTIONS)
  mockApi.broadcast('vt', { id: 'vt-safe-newer', ts: '2026-12-07T12:00:00Z', from: '12…90', name: 'Safe', chat: 'dm', chatName: 'DM', url: 'https://safe.invalid/newer', verdict: 'safe' })
  await page.waitForFunction(() => document.querySelector('.vt-table')?.textContent.includes('safe.invalid/newer'), WAIT_OPTIONS)
  const firstRowId = await page.$eval('.vt-table tbody tr', (node) => node.querySelector('code').textContent)
  assert.equal(firstRowId, 'https://malicious.invalid/first')
})

test('Messages renders all directions and resume refetches paused live history', async () => {
  await gotoDemoRoute(page, origin, 'messages')
  await page.waitForFunction(() => document.querySelectorAll('.message-item').length >= 3, WAIT_OPTIONS)
  const directions = await page.$$eval('.message-direction', (nodes) => nodes.map((node) => node.textContent).sort())
  assert.deepEqual(directions, ['Bot', 'Them', 'You'])
  await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live', WAIT_OPTIONS)
  await page.click('.incoming-actions button:first-child')
  const message = { id: 'stable-message-held', direction: 'them', time: '2026-12-07T11:03:00Z', body: 'Held message survives resume', media: null, replyTo: null }
  mockApi.state.messages['chat-dm'].push(message)
  Object.assign(mockApi.state.chats[0], { preview: message.body, time: message.time, timestamp: 99, messageCount: 4 })
  mockApi.broadcast('chat', { id: 'chat-dm', conversationId: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: message.body, timestamp: 99, message })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(await page.$eval('.messages-page', (node) => node.textContent.includes('Held message survives resume')), false)
  assert.match(await page.$eval('.incoming-status', (node) => node.textContent), /new data waiting/)
  await page.click('.incoming-actions button:first-child')
  await page.waitForFunction(() => !document.querySelector('.incoming-status')?.textContent.includes('new data waiting'), WAIT_OPTIONS)
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Held message survives resume'), WAIT_OPTIONS)
  const live = { id: 'stable-message-live', direction: 'bot', time: '2026-12-07T11:04:00Z', body: 'Live bot arrival', media: null, replyTo: null }
  mockApi.broadcast('chat', { id: 'chat-dm', conversationId: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: live.body, timestamp: 100, message: live })
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Live bot arrival'), WAIT_OPTIONS)
})

test('history snapshots retain stable chat arrivals injected while GET history is in flight', async () => {
  await gotoDemoRoute(page, origin, 'messages')
  await page.waitForSelector('.message-history', WAIT_OPTIONS)
  const gate = mockApi.holdNextGet('/chats/chat-dm')
  await page.click('.incoming-actions button:nth-child(2)')
  await new Promise((resolve) => setTimeout(resolve, 100))
  const message = { id: 'offset-message-in-flight', direction: 'you', time: '2026-12-07T11:05:00Z', body: 'In-flight chat survives older history', media: null, replyTo: null }
  mockApi.broadcast('chat', { id: 'chat-dm', conversationId: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: message.body, timestamp: 101, message })
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('In-flight chat survives older history'), WAIT_OPTIONS)
  gate.release()
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('In-flight chat survives older history'), WAIT_OPTIONS)
})

test('F-23 a pre-history live arrival survives the following stale history snapshot', async () => {
  await gotoDemoRoute(page, origin, 'messages')
  await page.waitForSelector('.message-history', WAIT_OPTIONS)
  const initialRecordedCount = await page.$eval('.message-detail-header p', (node) => Number(node.textContent.match(/(\d+) recorded messages/)?.[1]))
  const listGate = mockApi.holdNextGet('/chats')
  const historyGate = mockApi.holdNextGet('/chats/chat-dm')
  const historyRequestsBefore = mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length
  const listRequestsBefore = mockApi.requests.filter((row) => row.path === '/chats').length
  await page.click('.incoming-actions button:nth-child(2)')
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/chats').length === listRequestsBefore; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(mockApi.requests.filter((row) => row.path === '/chats').length > listRequestsBefore, true)
  const message = { id: 'pre-history-gap-arrival', direction: 'them', time: '2026-12-07T11:06:00Z', body: 'Arrival before history tracking survives', media: null, replyTo: null }
  mockApi.broadcast('chat', { id: 'chat-dm', conversationId: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: message.body, timestamp: 150, message })
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Arrival before history tracking survives'), WAIT_OPTIONS)
  // The list and history snapshots are genuinely older than the live arrival.
  // Replaying it must not let the already-incremented live count fall.
  listGate.release()
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length === historyRequestsBefore; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length > historyRequestsBefore, true)
  const historyResponse = page.waitForResponse((response) => response.url().includes('/chats/chat-dm') && response.status() === 200, WAIT_OPTIONS)
  historyGate.release()
  await historyResponse
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Arrival before history tracking survives'), WAIT_OPTIONS)
  assert.equal(await page.$eval('.conversation-list', (node) => node.textContent.includes('Arrival before history tracking survives')), true)
  assert.equal(await page.$eval('.message-detail-header p', (node, expected) => node.textContent.includes(`${expected} recorded messages`), initialRecordedCount + 1), true)
})

test('F-23 over 500 history arrivals keep the newest 200 in exact order', async () => {
  await gotoDemoRoute(page, origin, 'messages')
  await page.waitForSelector('.message-history', WAIT_OPTIONS)
  const initialRecordedCount = await page.$eval('.message-detail-header p', (node) => Number(node.textContent.match(/(\d+) recorded messages/)?.[1]))
  const historyRequestsBefore = mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length
  const historyGate = mockApi.holdNextGet('/chats/chat-dm')
  await page.click('.incoming-actions button:nth-child(2)')
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length === historyRequestsBefore; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length > historyRequestsBefore, true)
  for (let index = 1; index <= 501; index += 1) {
    const message = { id: `bulk-history-${index}`, direction: 'them', time: '2026-12-07T12:00:00Z', body: `Bulk arrival ${index}`, media: null, replyTo: null }
    mockApi.broadcast('chat', { id: 'chat-dm', conversationId: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: message.body, timestamp: 1000 + index, message })
  }
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Bulk arrival 501'), WAIT_OPTIONS)
  const historyResponse = page.waitForResponse((response) => response.url().includes('/chats/chat-dm') && response.status() === 200, WAIT_OPTIONS)
  historyGate.release()
  await historyResponse
  await new Promise((resolve) => setTimeout(resolve, 150))
  const bodies = await page.$$eval('.message-history .message-item', (nodes) => nodes.map((node) => node.textContent))
  assert.equal(bodies.length, 200)
  assert.equal(bodies[0].includes('Bulk arrival 302'), true)
  assert.equal(bodies.at(-1).includes('Bulk arrival 501'), true)
  assert.equal(await page.$eval('.message-detail-header p', (node, expected) => node.textContent.includes(`${expected} recorded messages`), initialRecordedCount + 501), true)
  assert.equal(await page.$eval('.conversation-list', (node) => node.textContent.includes('Bulk arrival 501')), true)
})

test('F-23 list eviction clears stale history arrivals before a chat returns', async () => {
  const groupShell = mockApi.state.chats.find((row) => row.id === 'chat-group')
  const dmShell = { id: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: 'Server restored', time: '2026-12-07T12:30:00Z', timestamp: 300, direction: 'you', messageCount: 0 }
  mockApi.state.chats = [dmShell, groupShell]
  mockApi.state.messages['chat-dm'] = []
  await gotoDemoRoute(page, origin, 'messages')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.message-detail', WAIT_OPTIONS)
  const stale = { id: 'stale-journal-after-eviction', direction: 'them', time: '2026-12-07T12:31:00Z', body: 'Stale journal must not return', media: null, replyTo: null }
  mockApi.broadcast('chat', { id: 'chat-dm', conversationId: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: stale.body, timestamp: 301, message: stale })
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Stale journal must not return'), WAIT_OPTIONS)
  mockApi.state.chats = [groupShell]
  await page.click('.incoming-actions button:nth-child(2)')
  await page.waitForFunction(() => !document.querySelector('[data-conversation-id="chat-dm"]'), WAIT_OPTIONS)
  mockApi.state.chats = [dmShell, groupShell]
  await page.click('.incoming-actions button:nth-child(2)')
  await page.waitForSelector('[data-conversation-id="chat-dm"]', WAIT_OPTIONS)
  const restoredHistory = page.waitForResponse((response) => response.url().includes('/chats/chat-dm') && response.status() === 200, WAIT_OPTIONS)
  await page.click('[data-conversation-id="chat-dm"]')
  await restoredHistory
  await new Promise((resolve) => setTimeout(resolve, 150))
  await page.waitForFunction(() => document.querySelector('.message-detail')?.textContent.includes('No retained messages'), WAIT_OPTIONS)
  assert.equal(await page.$eval('.message-detail', (node) => node.textContent.includes('Stale journal must not return')), false)
})

test('F-23 an old in-flight response cannot overwrite history after eviction and reentry', async () => {
  const groupShell = mockApi.state.chats.find((row) => row.id === 'chat-group')
  const oldMessage = { id: 'pre-eviction-history', direction: 'them', time: '2026-12-07T12:40:00Z', body: 'Pre-eviction stale history', media: null, replyTo: null }
  const newMessage = { id: 'replacement-history', direction: 'bot', time: '2026-12-07T12:41:00Z', body: 'Replacement current history', media: null, replyTo: null }
  const oldShell = { id: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: oldMessage.body, time: oldMessage.time, timestamp: 300, direction: 'them', messageCount: 1 }
  mockApi.state.chats = [oldShell, groupShell]
  mockApi.state.messages['chat-dm'] = [oldMessage]
  await gotoDemoRoute(page, origin, 'status')
  const requestsBefore = mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length
  const oldGate = mockApi.holdNextGet('/chats/chat-dm')
  await gotoDemoRoute(page, origin, 'messages')
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length === requestsBefore; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length > requestsBefore, true)
  mockApi.state.chats = [groupShell]
  mockApi.broadcast('resync', {})
  await page.waitForFunction(() => !document.querySelector('[data-conversation-id="chat-dm"]'), WAIT_OPTIONS)
  const newShell = { ...oldShell, preview: newMessage.body, time: newMessage.time, timestamp: 400, direction: 'bot' }
  mockApi.state.chats = [newShell, groupShell]
  mockApi.state.messages['chat-dm'] = [newMessage]
  const replacementGate = mockApi.holdNextGet('/chats/chat-dm')
  mockApi.broadcast('resync', {})
  await page.waitForSelector('[data-conversation-id="chat-dm"]', WAIT_OPTIONS)
  const replacementResponse = page.waitForResponse((response) => response.url().includes('/chats/chat-dm') && response.status() === 200, WAIT_OPTIONS)
  await page.click('[data-conversation-id="chat-dm"]')
  replacementGate.release()
  await replacementResponse
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Replacement current history'), WAIT_OPTIONS)
  mockApi.state.messages['chat-dm'] = [oldMessage]
  const oldResponse = page.waitForResponse((response) => response.url().includes('/chats/chat-dm') && response.status() === 200, WAIT_OPTIONS)
  oldGate.release()
  await oldResponse
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(await page.$eval('.message-history', (node) => node.textContent.includes('Replacement current history')), true)
  assert.equal(await page.$eval('.message-history', (node) => node.textContent.includes('Pre-eviction stale history')), false)
})

test('F-23 a superseded history failure cannot banner a successful replacement', async () => {
  const groupShell = mockApi.state.chats.find((row) => row.id === 'chat-group')
  const currentMessage = { id: 'current-after-old-error', direction: 'them', time: '2026-12-07T12:45:00Z', body: 'Current after old error', media: null, replyTo: null }
  mockApi.state.chats = [{ id: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: currentMessage.body, time: currentMessage.time, timestamp: 450, direction: 'them', messageCount: 1 }, groupShell]
  mockApi.state.messages['chat-dm'] = [currentMessage]
  await gotoDemoRoute(page, origin, 'messages')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Current after old error'), WAIT_OPTIONS)
  const requestsBefore = mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length
  const oldFailure = mockApi.holdNextGet('/chats/chat-dm', 503)
  await page.click('.incoming-actions button:nth-child(2)')
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length === requestsBefore; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const replacementGate = mockApi.holdNextGet('/chats/chat-dm')
  mockApi.broadcast('resync', {})
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length < requestsBefore + 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const replacementResponse = page.waitForResponse((response) => response.url().includes('/chats/chat-dm') && response.status() === 200, WAIT_OPTIONS)
  replacementGate.release()
  await replacementResponse
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Current after old error'), WAIT_OPTIONS)
  oldFailure.release()
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(await page.$('.message-detail .inline-error'), null)
  assert.equal(await page.$eval('.message-history', (node) => node.textContent.includes('Current after old error')), true)
})

test('F-23 an older zero snapshot cannot erase a pre-request live arrival count', async () => {
  const groupShell = mockApi.state.chats.find((row) => row.id === 'chat-group')
  const seed = { id: 'older-zero-seed', direction: 'them', time: '2026-12-07T12:46:00Z', body: 'Older zero seed', media: null, replyTo: null }
  mockApi.state.chats = [{ id: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: seed.body, time: seed.time, timestamp: 450, direction: 'them', messageCount: 1 }, groupShell]
  mockApi.state.messages['chat-dm'] = [seed]
  await gotoDemoRoute(page, origin, 'messages')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Older zero seed'), WAIT_OPTIONS)
  const arrival = { id: 'arrival-before-older-zero-request', direction: 'them', time: '2026-12-07T12:47:00Z', body: 'Arrival before older zero request', media: null, replyTo: null }
  mockApi.broadcast('chat', { id: 'chat-dm', conversationId: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: arrival.body, timestamp: 451, message: arrival })
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Arrival before older zero request'), WAIT_OPTIONS)
  mockApi.state.messages['chat-dm'] = [arrival]
  Object.assign(mockApi.state.chats.find((row) => row.id === 'chat-dm'), { preview: '', messageCount: 0, timestamp: 2 })
  const listGate = mockApi.holdNextGet('/chats')
  const historyGate = mockApi.holdNextGet('/chats/chat-dm')
  await page.click('.incoming-actions button:nth-child(2)')
  listGate.release()
  const historyResponse = page.waitForResponse((response) => response.url().includes('/chats/chat-dm') && response.status() === 200, WAIT_OPTIONS)
  historyGate.release()
  await historyResponse
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Arrival before older zero request'), WAIT_OPTIONS)
  assert.equal(await page.$eval('.message-detail-header p', (node) => node.textContent.includes('2 recorded messages')), true)
})

test('F-23 an authoritative clear still wins when an arrival raced the list request', async () => {
  const groupShell = mockApi.state.chats.find((row) => row.id === 'chat-group')
  const seed = { id: 'clear-race-seed', direction: 'them', time: '2026-12-07T12:47:00Z', body: 'Clear race seed', media: null, replyTo: null }
  mockApi.state.chats = [{ id: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: seed.body, time: seed.time, timestamp: 450, direction: 'them', messageCount: 1 }, groupShell]
  mockApi.state.messages['chat-dm'] = [seed]
  await gotoDemoRoute(page, origin, 'messages')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Clear race seed'), WAIT_OPTIONS)
  await page.waitForFunction(() => {
    const button = document.querySelector('.incoming-actions button:nth-child(2)')
    return button && !button.disabled
  }, WAIT_OPTIONS)
  const listRequestsBefore = mockApi.requests.filter((row) => row.path === '/chats').length
  const historyRequestsBefore = mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length
  const listGate = mockApi.holdNextGet('/chats')
  const historyGate = mockApi.holdNextGet('/chats/chat-dm')
  await page.click('.incoming-actions button:nth-child(2)')
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/chats').length === listRequestsBefore; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(mockApi.requests.filter((row) => row.path === '/chats').length > listRequestsBefore, true)
  const arrival = { id: 'arrival-before-authoritative-clear', direction: 'them', time: '2026-12-07T12:48:00Z', body: 'Arrival before authoritative clear', media: null, replyTo: null }
  mockApi.broadcast('chat', { id: 'chat-dm', conversationId: 'chat-dm', kind: 'dm', name: 'DM · Unit contact', preview: arrival.body, timestamp: 451, message: arrival })
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Arrival before authoritative clear'), WAIT_OPTIONS)
  mockApi.state.messages['chat-dm'] = []
  Object.assign(mockApi.state.chats.find((row) => row.id === 'chat-dm'), { preview: '', messageCount: 0, timestamp: 451 })
  listGate.release()
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length === historyRequestsBefore; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(mockApi.requests.filter((row) => row.path === '/chats/chat-dm').length > historyRequestsBefore, true)
  const historyResponse = page.waitForResponse((response) => response.url().includes('/chats/chat-dm') && response.status() === 200, WAIT_OPTIONS)
  historyGate.release()
  await historyResponse
  try {
    await page.waitForFunction(() => document.querySelector('.message-detail')?.textContent.includes('No retained messages'), WAIT_OPTIONS)
  } catch (error) {
    const debug = await page.evaluate(() => ({
      detail: document.querySelector('.message-detail')?.textContent,
      header: document.querySelector('.message-detail-header')?.textContent,
      status: document.querySelector('.incoming-status')?.textContent,
    }))
    console.log(`F-23 clear-race browser state: ${JSON.stringify(debug)}`)
    throw error
  }
  assert.equal(await page.$eval('.message-detail-header p', (node) => node.textContent.includes('0 recorded messages')), true)
})

test('history clear uses the empty server snapshot instead of resurrecting loaded messages', async () => {
  mockApi.state.messages['chat-dm'] = [{ id: 'history-clear-seed', direction: 'them', time: '2026-12-07T09:00:00Z', body: 'Hours question', media: null, replyTo: null }]
  Object.assign(mockApi.state.chats.find((row) => row.id === 'chat-dm'), { preview: 'Hours question', messageCount: 1 })
  await gotoDemoRoute(page, origin, 'messages')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Hours question'), WAIT_OPTIONS)
  mockApi.state.messages['chat-dm'] = []
  mockApi.state.chats.find((row) => row.id === 'chat-dm').messageCount = 0
  await page.click('.incoming-actions button:nth-child(2)')
  await page.waitForFunction(() => document.querySelector('.message-detail')?.textContent.includes('No retained messages'), WAIT_OPTIONS)
  assert.equal(await page.$eval('.message-detail', (node) => node.textContent.includes('Hours question')), false)
})

test('more than 100 live chats are uniquely capped while the selected thread survives eviction', async () => {
  await gotoDemoRoute(page, origin, 'messages')
  await page.waitForSelector('.message-detail', WAIT_OPTIONS)
  for (let index = 0; index < 105; index += 1) {
    const id = `scale-chat-${index}`
    mockApi.broadcast('chat', {
      id, conversationId: id, kind: index % 2 ? 'group' : 'dm', name: `Scale chat ${index}`, preview: 'Scale arrival', timestamp: 1000 + index,
      message: { id: `scale-message-${index}`, direction: 'them', time: `2026-12-07T12:${String(index % 60).padStart(2, '0')}:00Z`, body: `Scale message ${index}`, media: null, replyTo: null },
    })
  }
  await page.waitForFunction(() => document.querySelectorAll('.conversation-list [data-conversation-id]').length === 100, WAIT_OPTIONS)
  assert.equal(await page.$('[data-conversation-id="chat-dm"]') !== null, true)
  assert.match(await page.$eval('.message-detail-header h2', (node) => node.textContent), /DM · Unit contact/)
  const ids = await page.$$eval('.conversation-list [data-conversation-id]', (nodes) => nodes.map((node) => node.dataset.conversationId))
  assert.equal(new Set(ids).size, 100)
})

test('Review executes confirmed batches, reports IDs and refreshes on review SSE', async () => {
  await gotoDemoRoute(page, origin, 'review')
  await page.waitForSelector('.review-entry', WAIT_OPTIONS)
  const boxes = await page.$$('.review-entry .review-select input')
  await boxes[0].click(); await boxes[1].click()
  await page.click('.review-batch-actions .button--primary')
  await page.waitForSelector('.demo-confirm[open]', WAIT_OPTIONS)
  await page.click('.demo-confirm-actions .button--primary')
  await page.waitForFunction(() => document.querySelector('.review-result')?.textContent.includes('#101 approved')
    && document.querySelector('.review-result')?.textContent.includes('#102 approved'), WAIT_OPTIONS)
  assert.equal(mockApi.state.review.some((row) => row.id === 101 || row.id === 102), false)
  const added = { id: 104, question: 'SSE added review question', answer: 'Full SSE answer', context: 'SSE context', source: 'Unit learning', createdAt: '2026-12-07T11:06:00Z', timestamp: 4 }
  mockApi.state.review.push(added)
  mockApi.broadcast('review', { action: 'add', id: 104 })
  await page.waitForFunction(() => document.querySelector('.review-list')?.textContent.includes('SSE added review question'), WAIT_OPTIONS)
})

test('Review cursor pagination loads the next page without clearing cross-page selection', async () => {
  mockApi.state.review = Array.from({ length: 105 }, (_, index) => ({
    id: 201 + index, question: `Paged question ${201 + index}`, answer: `Paged answer ${201 + index}`,
    context: 'Pagination context', source: 'Unit learning', createdAt: '2026-12-07T11:07:00Z', timestamp: index,
  }))
  await gotoDemoRoute(page, origin, 'review')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.querySelector('.review-summary')?.textContent.includes('105 pending · 100 loaded'), WAIT_OPTIONS)
  await page.click('.review-entry .review-select input')
  await page.click('.review-pagination button')
  await page.waitForFunction(() => document.querySelector('.review-summary')?.textContent.includes('105 pending · 105 loaded'), WAIT_OPTIONS)
  assert.match(await page.$eval('.review-batchbar', (node) => node.textContent), /1 selected across loaded pages/)
  assert.equal(await page.$eval('.review-entry .review-select input', (node) => node.checked), true)
})

test('F-22 load-next and a trailing refresh keep appended rows and cursor', async () => {
  mockApi.state.review = Array.from({ length: 105 }, (_, index) => ({
    id: 401 + index, question: `Deferred page question ${401 + index}`, answer: `Deferred page answer ${401 + index}`,
    context: 'Deferred pagination context', source: 'Unit learning', createdAt: '2026-12-07T11:08:00Z', timestamp: index,
  }))
  await gotoDemoRoute(page, origin, 'review')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.querySelector('.review-summary')?.textContent.includes('105 pending · 100 loaded'), WAIT_OPTIONS)
  await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live', WAIT_OPTIONS)
  await new Promise((resolve) => setTimeout(resolve, 250))
  const requestsBefore = mockApi.requests.filter((row) => row.path === '/review').length
  const gate = mockApi.holdNextGet('/review')
  await page.click('.review-result .text-link')
  await page.click('.review-pagination button')
  await new Promise((resolve) => setTimeout(resolve, 100))
  mockApi.broadcast('review', { action: 'refresh-during-append' })
  await new Promise((resolve) => setTimeout(resolve, 100))
  gate.release()
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/review').length < requestsBefore + 3; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(mockApi.requests.filter((row) => row.path === '/review').length >= requestsBefore + 3, true)
  await new Promise((resolve) => setTimeout(resolve, 150))
  const reviewRequests = mockApi.requests.filter((row) => row.path === '/review').slice(-3)
  assert.deepEqual(reviewRequests.map((row) => row.query.cursor), [undefined, '500', undefined])
  assert.equal(await page.$eval('.review-summary', (node) => node.textContent.includes('105 pending · 105 loaded')), true)
  assert.equal(await page.$eval('.review-list', (node) => node.textContent.includes('Deferred page question 505')), true)
  assert.equal(await page.$('.review-pagination'), null)
})

test('F-22 preserved refresh exposes pagination when the queue grows again', async () => {
  mockApi.state.review = Array.from({ length: 105 }, (_, index) => ({
    id: 601 + index, question: `Growing page question ${601 + index}`, answer: `Growing page answer ${601 + index}`,
    context: 'Growing pagination context', source: 'Unit learning', createdAt: '2026-12-07T11:09:00Z', timestamp: index,
  }))
  await gotoDemoRoute(page, origin, 'review')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.querySelector('.review-summary')?.textContent.includes('105 pending · 100 loaded'), WAIT_OPTIONS)
  await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live', WAIT_OPTIONS)
  await new Promise((resolve) => setTimeout(resolve, 250))
  const requestsBefore = mockApi.requests.filter((row) => row.path === '/review').length
  const firstGate = mockApi.holdNextGet('/review')
  const appendGate = mockApi.holdNextGet('/review')
  const trailingGate = mockApi.holdNextGet('/review')
  await page.click('.review-result .text-link')
  await page.click('.review-pagination button')
  await new Promise((resolve) => setTimeout(resolve, 100))
  mockApi.broadcast('review', { action: 'refresh-during-growth' })
  firstGate.release()
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/review').length < requestsBefore + 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  appendGate.release()
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/review').length < requestsBefore + 3; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  mockApi.state.review.push({ id: 706, question: 'New high ID after append', answer: 'Must become loadable', context: 'Growth context', source: 'Unit learning', createdAt: '2026-12-07T11:10:00Z', timestamp: 106 })
  trailingGate.release()
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(await page.$eval('.review-summary', (node) => node.textContent.includes('106 pending · 105 loaded')), true)
  assert.ok(await page.$('.review-pagination button'), 'the new page must be reachable without a manual reset')
  await page.click('.review-pagination button')
  await page.waitForFunction(() => document.querySelector('.review-summary')?.textContent.includes('106 pending · 106 loaded'), WAIT_OPTIONS)
  assert.equal(await page.$eval('.review-list', (node) => node.textContent.includes('New high ID after append')), true)
  assert.equal(mockApi.requests.filter((row) => row.path === '/review').at(-1).query.cursor, '705')
})

test('F-22 mutation stays busy until its forced refresh actually runs', async () => {
  mockApi.state.review = [801, 802].map((id) => ({ id, question: `Mutation wait ${id}`, answer: `Answer ${id}`, context: 'Mutation wait context', source: 'Unit learning', createdAt: '2026-12-07T12:50:00Z' }))
  await gotoDemoRoute(page, origin, 'review')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.review-entry', WAIT_OPTIONS)
  await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live', WAIT_OPTIONS)
  await new Promise((resolve) => setTimeout(resolve, 250))
  const gate = mockApi.holdNextGet('/review')
  await page.click('.review-result .text-link')
  await page.click('.review-entry [data-review-action="approve"]')
  await page.waitForSelector('.demo-confirm[open]', WAIT_OPTIONS)
  const approvalResponsePromise = page.waitForResponse((response) => response.url().includes('/review/approve/801'), WAIT_OPTIONS)
  await page.click('.demo-confirm-actions .button--primary')
  const approvalResponse = await approvalResponsePromise
  const approvalPayload = await approvalResponse.json()
  assert.equal(approvalResponse.status(), 200, JSON.stringify(approvalPayload))
  const mutationResult = await page.$eval('.review-result', (node) => node.textContent)
  assert.match(mutationResult, /Executing the confirmed review action and refreshing the queue/)
  assert.equal(await page.$eval('.review-entry [data-review-action="approve"]', (node) => node.disabled), true)
  gate.release()
  await page.waitForFunction(() => !document.querySelector('.review-list')?.textContent.includes('Mutation wait 801'), WAIT_OPTIONS)
  await page.waitForFunction(() => document.querySelector('.review-result')?.textContent.includes('#801 approved'), WAIT_OPTIONS)
  assert.equal(await page.$eval('.review-entry [data-review-action="approve"]', (node) => node.disabled), false)
})

test('F-22 forced mutation refresh cannot overtake an older append', async () => {
  mockApi.state.review = Array.from({ length: 105 }, (_, index) => ({
    id: 901 + index, question: `Forced ordering ${901 + index}`, answer: `Answer ${901 + index}`,
    context: 'Forced ordering context', source: 'Unit learning', createdAt: '2026-12-07T12:55:00Z', timestamp: index,
  }))
  await gotoDemoRoute(page, origin, 'review')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.querySelector('.review-summary')?.textContent.includes('105 pending · 100 loaded'), WAIT_OPTIONS)
  await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live', WAIT_OPTIONS)
  await new Promise((resolve) => setTimeout(resolve, 250))
  const activeGate = mockApi.holdNextGet('/review')
  const refreshGate = mockApi.holdNextGet('/review')
  const appendGate = mockApi.holdNextGet('/review')
  const forcedGate = mockApi.holdNextGet('/review')
  await page.click('.review-result .text-link')
  mockApi.broadcast('review', { action: 'ordinary-refresh-before-append' })
  await page.click('.review-pagination button')
  await page.click('.review-entry [data-review-action="approve"]')
  await page.waitForSelector('.demo-confirm[open]', WAIT_OPTIONS)
  const approvalResponse = page.waitForResponse((response) => response.url().includes('/review/approve/901'), WAIT_OPTIONS)
  await page.click('.demo-confirm-actions .button--primary')
  await approvalResponse
  activeGate.release()
  await new Promise((resolve) => setTimeout(resolve, 50))
  refreshGate.release()
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(await page.$eval('.review-entry [data-review-action="approve"]', (node) => node.disabled), true)
  appendGate.release()
  await new Promise((resolve) => setTimeout(resolve, 50))
  forcedGate.release()
  await page.waitForFunction(() => document.querySelector('.review-result')?.textContent.includes('#901 approved'), WAIT_OPTIONS)
  assert.equal(await page.$eval('.review-summary', (node) => node.textContent.includes('104 pending · 100 loaded')), true)
  assert.ok(await page.$('.review-pagination button'))
  const cursors = mockApi.requests.filter((row) => row.path === '/review').slice(-4).map((row) => row.query.cursor)
  assert.deepEqual(cursors, [undefined, undefined, '1000', undefined])
})

test('F-22 preserved hasMore clears when removals make every row loaded', async () => {
  mockApi.state.review = Array.from({ length: 205 }, (_, index) => ({
    id: 1101 + index, question: `Shrinking queue ${1101 + index}`, answer: `Answer ${1101 + index}`,
    context: 'Shrinking queue context', source: 'Unit learning', createdAt: '2026-12-07T12:56:00Z', timestamp: index,
  }))
  await gotoDemoRoute(page, origin, 'review')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.querySelector('.review-summary')?.textContent.includes('205 pending · 100 loaded'), WAIT_OPTIONS)
  await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live', WAIT_OPTIONS)
  await new Promise((resolve) => setTimeout(resolve, 250))
  const requestsBefore = mockApi.requests.filter((row) => row.path === '/review').length
  const firstGate = mockApi.holdNextGet('/review')
  const appendGate = mockApi.holdNextGet('/review')
  const trailingGate = mockApi.holdNextGet('/review')
  await page.click('.review-result .text-link')
  await page.click('.review-pagination button')
  await new Promise((resolve) => setTimeout(resolve, 100))
  mockApi.broadcast('review', { action: 'refresh-before-shrink' })
  firstGate.release()
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/review').length < requestsBefore + 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  appendGate.release()
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/review').length < requestsBefore + 3; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  mockApi.state.review = mockApi.state.review.filter((row) => row.id <= 1300)
  trailingGate.release()
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(await page.$('.review-pagination'), null)
})

test('F-22 deleted loaded rows cannot hide the remaining Review tail', async () => {
  mockApi.state.review = Array.from({ length: 305 }, (_, index) => ({
    id: 1401 + index, question: `Deleted loaded row ${1401 + index}`, answer: `Answer ${1401 + index}`,
    context: 'Deleted loaded context', source: 'Unit learning', createdAt: '2026-12-07T12:57:00Z', timestamp: index,
  }))
  await gotoDemoRoute(page, origin, 'review')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.querySelector('.review-summary')?.textContent.includes('305 pending · 100 loaded'), WAIT_OPTIONS)
  await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live', WAIT_OPTIONS)
  await new Promise((resolve) => setTimeout(resolve, 250))
  const requestsBefore = mockApi.requests.filter((row) => row.path === '/review').length
  const firstGate = mockApi.holdNextGet('/review')
  const appendGate = mockApi.holdNextGet('/review')
  const trailingGate = mockApi.holdNextGet('/review')
  await page.click('.review-result .text-link')
  await page.click('.review-pagination button')
  await new Promise((resolve) => setTimeout(resolve, 100))
  mockApi.broadcast('review', { action: 'refresh-before-loaded-deletions' })
  firstGate.release()
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/review').length < requestsBefore + 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const deletedIds = new Set(Array.from({ length: 150 }, (_, index) => 1401 + index))
  mockApi.state.review = mockApi.state.review.filter((row) => !deletedIds.has(row.id))
  for (const id of deletedIds) mockApi.broadcast('review', { action: 'deleted', id })
  await new Promise((resolve) => setTimeout(resolve, 250))
  appendGate.release()
  for (let attempt = 0; attempt < 50 && mockApi.requests.filter((row) => row.path === '/review').length < requestsBefore + 3; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  trailingGate.release()
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(await page.$eval('.review-summary', (node) => node.textContent.includes('155 pending · 100 loaded')), true)
  assert.ok(await page.$('.review-pagination button'), 'the remaining tail must stay reachable after loaded-row deletions')
  await page.click('.review-pagination button')
  await page.waitForFunction(() => document.querySelector('.review-summary')?.textContent.includes('155 pending · 155 loaded'), WAIT_OPTIONS)
  assert.equal(mockApi.requests.filter((row) => row.path === '/review').at(-1).query.cursor, '1650')
})

test('Review single actions and partial commits are loud and block immediate reapproval', async () => {
  mockApi.state.review = [501, 502, 503].map((id) => ({ id, question: `Question ${id}`, answer: `Answer ${id}`, context: 'Partial context', source: 'Unit learning', createdAt: '2026-12-07T12:00:00Z' }))
  await gotoDemoRoute(page, origin, 'review')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.review-entry', WAIT_OPTIONS)
  await page.click('.review-entry [data-review-action="approve"]')
  await page.waitForSelector('.demo-confirm[open]', WAIT_OPTIONS)
  await page.click('.demo-confirm-actions .button--primary')
  await page.waitForFunction(() => document.querySelector('.review-result')?.textContent.includes('#501 approved'), WAIT_OPTIONS)
  assert.equal(mockApi.requests.some((row) => row.path === '/review/approve/501'), true)

  const boxes = await page.$$('.review-entry .review-select input')
  await boxes[0].click(); await boxes[1].click()
  mockApi.partialNextReviewBatch([503])
  await page.click('.review-batch-actions .button--primary')
  await page.waitForSelector('.demo-confirm[open]', WAIT_OPTIONS)
  await page.click('.demo-confirm-actions .button--primary')
  await page.waitForFunction(() => document.querySelector('.review-result[role="alert"]')?.textContent.includes('PARTIAL COMMIT')
    && document.querySelector('.review-result')?.textContent.includes('2 committed'), WAIT_OPTIONS)
  const partialRow = await page.$('.review-entry.is-partial-commit')
  assert.ok(partialRow, 'the leftover partial queue row must be visibly marked')
  assert.equal(await partialRow.$('[data-review-action="approve"]'), null)
  assert.equal(await partialRow.$eval('.review-select input', (node) => node.disabled), true)
  assert.match(await partialRow.evaluate((node) => node.textContent), /Reapproval is blocked for this session/)

  await partialRow.$eval('[data-review-action="reject"]', (node) => node.click())
  await page.waitForSelector('.demo-confirm[open]', WAIT_OPTIONS)
  await page.click('.demo-confirm-actions .button--danger')
  await page.waitForFunction(() => document.querySelector('.review-result')?.textContent.includes('#503 rejected'), WAIT_OPTIONS)
  assert.equal(mockApi.requests.some((row) => row.path === '/review/reject/503'), true)
})

test('Admin disables a mutation while pending and executes every one of the 32 forms once', async () => {
  await gotoDemoRoute(page, origin, 'admin')
  const gate = mockApi.holdNextMutation()
  await expandAdminRow(page, 'help')
  await clickAdminPreview(page, 'help')
  await page.waitForFunction(() => document.querySelector('.admin-busy')?.textContent.includes('Executing'), WAIT_OPTIONS)
  assert.equal(await page.$eval('#admin-command-help-title', (node) => node.closest('.admin-command-row').querySelector('button[type="submit"]').disabled), true)
  gate.release()
  await page.waitForFunction(() => document.querySelector('.admin-result strong')?.textContent === 'Command help server reply', WAIT_OPTIONS)

  const baseline = mockApi.requests.filter((row) => row.method === 'POST' && row.path !== '/events/ticket').length
  const fixture = { question: 'Existing question', answer: 'Corrected answer', target: '12345@c.us', group: '12345@g.us', scope: 'global', seconds: '0', start: '23:00', end: '07:00', count: '5', path: 'H:/synthetic.pdf', caption: '' }
  for (const group of ADMIN_GROUPS) {
    await selectAdminGroup(page, group.label)
    for (const command of group.commands) {
      const values = Object.fromEntries(command.fields.map((field) => [field.key, fixture[field.key] ?? '']))
      await expandAdminRow(page, command.id)
      for (const field of command.fields) await setInputValue(page, `#admin-${command.id}-${field.key}`, values[field.key])
      await clickAdminPreview(page, command.id)
      if (command.dangerous) {
        await page.waitForSelector('.demo-confirm[open]', WAIT_OPTIONS)
        if (command.confirmationPhrase) await setInputValue(page, '#confirm-phrase', command.confirmationPhrase)
        await page.click('.demo-confirm-actions .button--danger')
      }
      await page.waitForFunction((name) => document.querySelector('.admin-result strong')?.textContent === `${name} server reply`, WAIT_OPTIONS, command.name)
      const expected = buildAdminRequest(command, { ...values, confirm: command.confirmationPhrase || '' })
      const actual = mockApi.requests.filter((row) => row.method === 'POST' && row.path !== '/events/ticket').at(-1)
      assert.equal(actual.path, expected.path, command.id)
      assert.deepEqual(actual.body, expected.body, command.id)
    }
  }
  const after = mockApi.requests.filter((row) => row.method === 'POST' && row.path !== '/events/ticket').length
  assert.equal(after - baseline, 32)
})

test('misses-clear stays disabled until the exact CLEAR phrase is typed', async () => {
  await gotoDemoRoute(page, origin, 'admin')
  await selectAdminGroup(page, 'Records and media')
  await expandAdminRow(page, 'misses-clear')
  const before = mockApi.requests.filter((row) => row.path === '/misses/clear').length
  await clickAdminPreview(page, 'misses-clear')
  await page.waitForSelector('.demo-confirm[open]', WAIT_OPTIONS)
  assert.equal(await page.$eval('.demo-confirm-actions .button--danger', (node) => node.disabled), true)
  await setInputValue(page, '#confirm-phrase', 'CLEAN')
  assert.equal(await page.$eval('.demo-confirm-actions .button--danger', (node) => node.disabled), true)
  assert.equal(mockApi.requests.filter((row) => row.path === '/misses/clear').length, before)
  await setInputValue(page, '#confirm-phrase', 'CLEAR')
  await page.click('.demo-confirm-actions .button--danger')
  await page.waitForFunction(() => document.querySelector('.admin-result strong')?.textContent === 'Clear missed questions server reply', WAIT_OPTIONS)
  const sent = mockApi.requests.filter((row) => row.path === '/misses/clear').at(-1)
  assert.equal(sent.body.confirm, 'CLEAR')
})

test('SSE reconnect emits resync after open and refetches a record written during the gap', async () => {
  await gotoDemoRoute(page, origin, 'console')
  await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live', WAIT_OPTIONS)
  const before = mockApi.requests.filter((row) => row.path === '/events/ticket').length
  for (const stream of [...mockApi.streams]) stream.end()
  mockApi.state.logs.errors.unshift({ id: 'offset-during-reconnect-gap', fileId: 'errors', time: '2026-12-07T11:08:00Z', level: 'INFO', message: 'Reconnect gap record refetched after open' })
  await page.waitForFunction((count) => document.querySelector('.connection-badge strong')?.textContent === 'Live'
    && document.querySelector('.log-panel')?.textContent.includes('Reconnect gap record refetched after open'), WAIT_OPTIONS, before)
  assert.equal(mockApi.requests.filter((row) => row.path === '/events/ticket').length > before, true)
})

test('Status list rows execute removals and Teach-this opens an in-memory train draft', async () => {
  mockApi.state.lists = { blacklist: ['12345@c.us'], learnBlock: ['23456@c.us'], groupWhitelist: ['34567@g.us'], groupBlacklist: ['45678@g.us'] }
  mockApi.state.misses = [{ q: 'Unanswered unit question', count: 1 }]
  await gotoDemoRoute(page, origin, 'status')
  await page.waitForFunction(() => document.querySelector('.access-lists-panel')?.textContent.includes('12345@c.us'), WAIT_OPTIONS)
  const actions = [
    ['Blacklisted users', '/lists/blacklist', '12345@c.us', 'remove'],
    ['Learn-blocked users', '/lists/learnblock', '23456@c.us', 'remove'],
    ['Allowed groups', '/lists/groups', '34567@g.us', 'block'],
    ['Blocked groups', '/lists/groups', '45678@g.us', 'allow'],
  ]
  for (const [label, path, target, action] of actions) {
    await page.click(`[aria-label="${label}"] button`)
    await page.waitForFunction(({ path: expectedPath, target: expectedTarget, action: expectedAction, label: sectionLabel }) => {
      const section = document.querySelector(`[aria-label="${sectionLabel}"]`)
      return section && !section.textContent.includes(expectedTarget)
    }, WAIT_OPTIONS, { path, target, action, label })
    const request = mockApi.requests.filter((row) => row.path === path).at(-1)
    assert.equal(request.body.action, action)
    assert.equal(request.body.target || request.body.id, target)
  }
  await page.click('.teach-miss')
  await page.waitForSelector('#admin-train-question', WAIT_OPTIONS)
  assert.equal(await page.$eval('#admin-train-question', (node) => node.value), 'Unanswered unit question')
  assert.equal(await page.$eval('#admin-train-answer', (node) => node.value), '')
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'admin-train-answer')
  assert.equal(page.url().includes('Unanswered unit question'), false)
  assert.equal(await page.evaluate(() => window.location.hash), '#/admin')
})

test('F-24 Status uptime advances with monotonic time and no extra health request', async () => {
  await gotoDemoRoute(page, origin, 'status')
  await page.waitForFunction(() => document.querySelector('.live-note')?.textContent.includes('uptime'), WAIT_OPTIONS)
  const initialUptime = await page.$eval('.live-note', (node) => Number(node.textContent.match(/(\d+)s uptime/)?.[1]))
  const minimumUptime = initialUptime + 10
  const healthRequestsBefore = mockApi.requests.filter((row) => row.path === '/health').length
  try {
    await page.evaluate(() => {
      window.__p2OriginalPerformanceNow = performance.now.bind(performance)
      performance.now = () => window.__p2OriginalPerformanceNow() + 10000
    })
    // No SSE event or stats refresh: the local clock must render by itself.
    await page.waitForFunction((minimum) => {
      const current = Number(document.querySelector('.live-note')?.textContent.match(/(\d+)s uptime/)?.[1])
      return current >= minimum
    }, WAIT_OPTIONS, minimumUptime)
    assert.equal(mockApi.requests.filter((row) => row.path === '/health').length, healthRequestsBefore)
  } finally {
    await page.evaluate(() => {
      if (window.__p2OriginalPerformanceNow) performance.now = window.__p2OriginalPerformanceNow
      delete window.__p2OriginalPerformanceNow
    })
  }
})

test('Status coalesces stats ticks during a deferred old response into one trailing refresh', async () => {
  await gotoDemoRoute(page, origin, 'status')
  await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live', WAIT_OPTIONS)
  await new Promise((resolve) => setTimeout(resolve, 200))
  const before = mockApi.requests.filter((row) => row.path === '/stats').length
  const gate = mockApi.holdNextGet('/stats')
  await page.click('.status-operations-header button')
  await new Promise((resolve) => setTimeout(resolve, 100))
  mockApi.state.knowledgeEntries = 99
  mockApi.state.serverTime = '2026-12-07T12:30:00Z'
  mockApi.broadcast('stats_tick', { ts: Date.now() })
  mockApi.broadcast('stats_tick', { ts: Date.now() + 1 })
  gate.release()
  await page.waitForFunction(() => document.querySelector('.status-page')?.textContent.includes('99 entries'), WAIT_OPTIONS)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(mockApi.requests.filter((row) => row.path === '/stats').length - before, 2)
})

test('compact logout retains visible icon content at the label-hiding breakpoint', async () => {
  await page.setViewport({ width: 800, height: 700 })
  await gotoDemoRoute(page, origin, 'status')
  const logout = await page.$eval('.logout-button', (node) => {
    const icon = node.querySelector('.icon')
    const rect = icon.getBoundingClientRect()
    return { label: node.getAttribute('aria-label'), width: rect.width, height: rect.height, display: getComputedStyle(icon).display }
  })
  assert.match(logout.label, /Log out/)
  assert.equal(logout.width > 0 && logout.height > 0, true)
  assert.notEqual(logout.display, 'none')
  await page.setViewport(DESKTOP_VIEWPORT)
})

test('a stale 401 cannot log out a same-token reauthenticated session', async () => {
  await gotoDemoRoute(page, origin, 'status')
  await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live', WAIT_OPTIONS)
  await new Promise((resolve) => setTimeout(resolve, 200))
  const gate = mockApi.holdNextGet('/stats', 401)
  await page.click('.status-operations-header button')
  await new Promise((resolve) => setTimeout(resolve, 100))
  await page.click('.logout-button')
  await page.waitForSelector('.login-form', WAIT_OPTIONS)
  await setInputValue(page, '#dashboard-token', 'browser-test-token')
  await page.click('.login-form button[type="submit"]')
  await page.waitForSelector('.app-shell', WAIT_OPTIONS)
  gate.release()
  await new Promise((resolve) => setTimeout(resolve, 350))
  assert.equal(await page.$('.app-shell') !== null, true)
  assert.equal(await page.$('.login-form'), null)
})

test('Status exposes a real error and retry, and unknown hashes retain the fallback', async () => {
  mockApi.failNext('/stats', 503, 2)
  await gotoDemoRoute(page, origin, 'status')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.querySelector('.data-state--error')?.textContent.includes('Status unavailable'), WAIT_OPTIONS)
  await page.click('.data-state--error button')
  await page.waitForSelector('.operational-grid', WAIT_OPTIONS)
  await gotoDemoRoute(page, origin, 'does-not-exist')
  await page.waitForFunction(() => document.querySelector('h1')?.textContent.includes('not found'), WAIT_OPTIONS)
})

test('401 clears the authenticated session and Log out returns to the token form', async () => {
  await gotoDemoRoute(page, origin, 'status')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.app-shell .status-operations-header', WAIT_OPTIONS)
  await page.waitForFunction(() => {
    const button = document.querySelector('.status-operations-header button')
    return button && !button.disabled
  }, WAIT_OPTIONS)
  mockApi.failNext('/stats', 401)
  const unauthorizedResponse = page.waitForResponse((response) => response.url().includes('/stats') && response.status() === 401, WAIT_OPTIONS)
  // Login and logout replace the clicked subtree. Query and click in one DOM
  // turn so Puppeteer never holds an element handle across that replacement.
  await page.evaluate(() => document.querySelector('.status-operations-header button').click())
  await unauthorizedResponse
  await page.waitForSelector('.login-form', WAIT_OPTIONS)
  await setInputValue(page, '#dashboard-token', 'browser-test-token')
  await page.evaluate(() => document.querySelector('.login-form button[type="submit"]').click())
  await page.waitForSelector('.app-shell', WAIT_OPTIONS)
  // Login also validates the newly stored token once. Wait for the stable
  // live session instead of clicking during that brief connecting render.
  await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live', WAIT_OPTIONS)
  await page.evaluate(() => document.querySelector('.logout-button').click())
  await page.waitForSelector('.login-form', WAIT_OPTIONS)
  assert.equal(await page.$('.app-shell'), null)
})

test('logout warns when the saved token cannot be cleared from browser storage', async () => {
  await gotoDemoRoute(page, origin, 'status')
  await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live', WAIT_OPTIONS)
  await page.evaluate(() => {
    window.__logoutOriginalRemove = Storage.prototype.removeItem
    window.__logoutOriginalSet = Storage.prototype.setItem
    Storage.prototype.removeItem = function (key) {
      if (key === 'brainige.dashboard.sessionToken') throw new Error('synthetic remove failure')
      return window.__logoutOriginalRemove.call(this, key)
    }
    Storage.prototype.setItem = function (key, value) {
      if (key === 'brainige.dashboard.sessionToken') throw new Error('synthetic write failure')
      return window.__logoutOriginalSet.call(this, key, value)
    }
  })
  try {
    await page.evaluate(() => document.querySelector('.logout-button').click())
    await page.waitForSelector('#login-error', WAIT_OPTIONS)
    const warning = await page.$eval('#login-error', (node) => node.textContent)
    assert.match(warning, /Close this tab/)
    assert.equal(await page.$('.app-shell'), null)
  } finally {
    await page.evaluate(() => {
      Storage.prototype.removeItem = window.__logoutOriginalRemove
      Storage.prototype.setItem = window.__logoutOriginalSet
      window.sessionStorage.removeItem('brainige.dashboard.sessionToken')
    })
  }
})

/* ------------------------------------------------------------------ */
/* Clean runtime                                                      */
/* ------------------------------------------------------------------ */

test('the live pages run without uncaught errors or unexpected console errors', async () => {
  assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join(' | ')}`)
  assert.deepEqual(externalRequests, [], `external browser requests: ${externalRequests.join(' | ')}`)
  const unexpected = consoleErrors.filter((message) => !/Failed to load resource: the server responded with a status of (401|503)/.test(message))
  assert.deepEqual(unexpected, [], `console errors: ${unexpected.join(' | ')}`)
})

/* ------------------------------------------------------------------ */
/* Main                                                               */
/* ------------------------------------------------------------------ */

async function main() {
  const executablePath = resolveChromeExecutable()
  if (!executablePath) {
    throw new Error('No Chrome/Chromium executable found for puppeteer. Set PUPPETEER_EXECUTABLE_PATH or install Chrome.')
  }
  mockApi = await startStaticServer(distDir)
  const { server, port } = mockApi
  origin = `http://127.0.0.1:${port}`
  try {
    // Keep launch inside the guarded region so a rejected launch cannot leave
    // the static server listening after the test process exits.
    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    })
    page = await makePage(browser, origin)
    await page.setViewport(DESKTOP_VIEWPORT)
    await runChecks()
  } finally {
    await browser?.close().catch(() => {})
    for (const stream of mockApi?.streams || []) stream.end()
    await new Promise((resolve) => server.close(() => resolve()))
  }
}

await main()