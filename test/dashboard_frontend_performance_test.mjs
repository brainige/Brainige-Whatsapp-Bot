/**
 * Real-browser performance verification for the dashboard demo (production dist).
 *
 * Runs against the built app in src/dashboard/dist, served by a loopback static
 * server inside this file. No Vite process, no bot process, no network access
 * outside 127.0.0.1 (every non-loopback request is aborted). Local Chrome with
 * GPU enabled (no --disable-gpu flag) so canvas/compositor paths run on the
 * real stack.
 *
 * Measurement discipline (why each number is trustworthy):
 *  - Refresh cadence is DETECTED from an independent rAF baseline while the
 *    paused application itself has zero rAF callbacks and zero canvas draws.
 *    Every measured motion family must meet the 60FPS floor with a small timer
 *    tolerance. A 60Hz panel cannot prove 100FPS, and neither can we.
 *  - CanvasRenderingContext2D.clearRect is patched BEFORE the app bundle runs
 *    (evaluateOnNewDocument). RouteField is the only clearRect caller in the
 *    app, so each entry is one REAL route-field draw, timestamped with
 *    performance.now().
 *  - rAF is wrapped separately: every callback gets a start timestamp and a
 *    queueMicrotask right after it returns measures the FULL synchronous cost
 *    of that frame task (scene draw included) with no extra frame between the
 *    work and the timestamp. Draw timestamps and rAF timestamps live in
 *    separate arrays, so rAF cadence is never confused with canvas draws.
 *  - Frames are the DISTINCT rAF timestamps in a window (two loops sharing a
 *    frame collapse to one). Draws are attributed to those frame buckets, so
 *    "draws per frame" is a real per-frame count; a dropped frame is a bucket
 *    with 0 draws, never a hidden extra draw.
 *  - Long tasks come from a PerformanceObserver when supported; the support
 *    flag is reported, never assumed.
 *  - Dropped frames use the quiet baseline median + 2ms: an interval exceeding
 *    the panel's own cadence by more than 2ms is a real miss.
 *
 * NOT part of `npm test` — standalone:
 *   npm run test:dashboard:performance
 * Exits non-zero when any check fails.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, readdirSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { isAllowedRequestUrl } from './helpers/requestOrigin.mjs'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const distDir = path.join(projectRoot, 'src', 'dashboard', 'dist')
const DESKTOP_VIEWPORT = { width: 1280, height: 900 }
const SCROLL_VIEWPORT = { width: 1280, height: 600 }
const WAIT_OPTIONS = { timeout: 8000, polling: 'raf' }
const SAMPLE_MS = 1200
const SETUP_TOLERANCE_DRAWS = 4
const SETUP_TOLERANCE_FRAMES = 2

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
  const streams = new Set()
  const tickets = new Set()
  let ticketCounter = 0
  let heldLog = null
  const logRows = Object.fromEntries(['errors', 'errors-old', 'admin', 'human-needed', 'misses'].map((fileId) => [fileId,
    Array.from({ length: fileId === 'errors' ? 40 : 4 }, (_, index) => ({
      id: `${fileId}-offset-${index}`, fileId, time: `2026-12-07T10:${String(index).padStart(2, '0')}:00Z`,
      level: index % 4 === 0 ? 'ERROR' : 'INFO', message: `${fileId} performance row ${index} ${'wrap '.repeat(12)}`,
    })),
  ]))
  const chats = [
    { id: 'chat-dm', kind: 'dm', name: 'DM · Performance', preview: 'Owner note', time: '2026-12-07T09:02:00Z', timestamp: 2, direction: 'you', messageCount: 3 },
    { id: 'chat-group', kind: 'group', name: 'Group · Performance', preview: 'Group note', time: '2026-12-07T10:02:00Z', timestamp: 1, direction: 'you', messageCount: 3 },
  ]
  const messages = [
    { id: 'them', direction: 'them', time: '2026-12-07T09:00:00Z', body: 'Question', media: null, replyTo: null },
    { id: 'bot', direction: 'bot', time: '2026-12-07T09:01:00Z', body: 'Answer', media: null, replyTo: null },
    { id: 'you', direction: 'you', time: '2026-12-07T09:02:00Z', body: 'Owner note', media: null, replyTo: null },
  ]
  const sendJson = (response, status, payload) => {
    const body = JSON.stringify(payload)
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' })
    response.end(body)
  }
  const server = createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url, 'http://127.0.0.1')
      const pathname = requestUrl.pathname
      if (pathname === '/events') {
        const ticket = requestUrl.searchParams.get('ticket')
        if (!tickets.delete(ticket)) { sendJson(response, 401, { ok: false, error: 'unauthorized' }); return }
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
        response.flushHeaders(); response.write('retry: 1000\n\n'); streams.add(response)
        response.on('close', () => streams.delete(response))
        return
      }
      const isApi = pathname === '/health' || pathname === '/stats' || pathname === '/misses' || pathname === '/review'
        || pathname === '/logs' || pathname === '/vt' || pathname === '/chats' || pathname.startsWith('/chats/') || pathname === '/events/ticket'
      if (isApi) {
        if (request.headers.authorization !== 'Bearer performance-test-token') { sendJson(response, 401, { ok: false, error: 'unauthorized' }); return }
        if (pathname === '/logs' && heldLog) { const gate = heldLog; heldLog = null; await gate.promise }
        if (pathname === '/health') { sendJson(response, 200, { ok: true, service: 'dashboard', uptime_s: 42 }); return }
        if (pathname === '/stats') {
          sendJson(response, 200, {
            ok: true,
            stats: { knowledge_entries: 12, embedded_entries: 10, pending_review: 1, users_in_memory: 2, active_contexts: 1, dm_messages: 20, group_messages: 4, llm_calls: 2, knowledge_hits: 8, semantic_ready: true, llm_available: true, learning: true, blacklisted_users: 0, learn_blocked: 0, whitelisted_groups: 1, blocked_groups: 0, dnd: { enabled: false }, dry_run: false, quiet: false, debug: false, globally_paused: false, top_used: [] },
            digest_text: 'Performance digest', contexts: [], handoffs: [], lists: {}, client: { connected: true, ever_ready: true, active: true }, server_time: '2026-12-07T10:00:00Z',
          })
          return
        }
        if (pathname === '/misses') { sendJson(response, 200, { ok: true, rows: [], count: 0, limit: 10 }); return }
        if (pathname === '/review') { sendJson(response, 200, { ok: true, pending: [{ id: 1, question: 'Performance review', answer: 'Full answer', context: 'Context', source: 'Performance', createdAt: '2026-12-07T10:00:00Z' }], count: 1, next_id: 1, limit: 100, next_cursor: null, has_more: false }); return }
        if (pathname === '/logs') {
          const fileId = { 'errors.txt': 'errors', 'errors.old.txt': 'errors-old', 'admin.txt': 'admin', 'human_needed.txt': 'human-needed', 'misses.txt': 'misses' }[requestUrl.searchParams.get('file')]
          sendJson(response, 200, { ok: true, fileId, rows: logRows[fileId] || [], count: (logRows[fileId] || []).length })
          return
        }
        if (pathname === '/vt') { sendJson(response, 200, { ok: true, rows: [], count: 0 }); return }
        if (pathname === '/chats') { sendJson(response, 200, { ok: true, rows: chats.map((row) => ({ ...row, messages: [], historyLoaded: false })) }); return }
        if (pathname.startsWith('/chats/')) {
          const shell = chats.find((row) => row.id === decodeURIComponent(pathname.slice(7)))
          if (!shell) { sendJson(response, 404, { ok: false, error: 'not_found' }); return }
          sendJson(response, 200, { ok: true, conversation: { ...shell, messages, historyLoaded: true } })
          return
        }
        if (pathname === '/events/ticket') {
          ticketCounter += 1
          const ticket = `performance-ticket-${ticketCounter}`
          tickets.add(ticket)
          sendJson(response, 200, { ok: true, ticket, expires_in: 15 })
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
      const body = await readFile(filePath)
      response.writeHead(200, { 'content-type': CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream', 'content-length': body.length, 'cache-control': 'no-store' })
      response.end(request.method === 'HEAD' ? undefined : body)
    } catch (error) {
      sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({
      server, port: server.address().port, streams,
      broadcast(type, payload) { for (const stream of streams) stream.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`) },
      holdNextLog() {
        const gate = {}
        gate.promise = new Promise((resolveGate) => { gate.release = resolveGate })
        heldLog = gate
        return gate
      },
    }))
  })
}

/* ------------------------------------------------------------------ */
/* Puppeteer launch (local Chrome only, GPU enabled)                  */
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
const scenarios = []
const pageErrors = []
const consoleErrors = []
const externalRequests = []

function test(name, run) {
  tests.push({ name, run })
}

function reportScenario(entry) {
  scenarios.push(entry)
  console.log(`SCENARIO ${JSON.stringify(entry)}`)
}

function percentileOf(sorted, quantile) {
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * quantile)))]
}

function summarizeWindow(window, baseline, extra) {
  // Distinct rAF timestamps = real compositor frames. Multiple callbacks
  // sharing one frame must collapse to a single frame, otherwise cadence
  // math silently doubles.
  const frameStamps = []
  const seen = new Set()
  for (const callback of window.frames) {
    if (!seen.has(callback.ts)) {
      seen.add(callback.ts)
      frameStamps.push(callback.ts)
    }
  }
  frameStamps.sort((left, right) => left - right)
  const intervals = []
  for (let index = 1; index < frameStamps.length; index += 1) {
    const interval = frameStamps[index] - frameStamps[index - 1]
    if (interval > 0 && interval < 500) intervals.push(interval)
  }
  intervals.sort((left, right) => left - right)
  const medianInterval = intervals.length ? intervals[Math.floor(intervals.length / 2)] : null
  const costs = window.frames.map((frame) => frame.cost).sort((left, right) => left - right)
  const drawCosts = window.drawCosts.slice().sort((left, right) => left - right)
  const frameSpan = frameStamps.length > 1 ? frameStamps.at(-1) - frameStamps[0] : 0
  const effectiveFps = frameSpan > 0 ? (frameStamps.length - 1) / (frameSpan / 1000) : null
  const dropped = baseline.median !== null && baseline.median > 0
    ? intervals.filter((interval) => interval > baseline.median + 2).length
    : 0
  return {
    sampleMs: window.sampleMs,
    refreshBaselineMedianMs: baseline.median !== null ? +baseline.median.toFixed(3) : null,
    refreshBaselineHz: baseline.hz !== null ? +baseline.hz.toFixed(2) : null,
    estimatedRefreshHz: medianInterval !== null && medianInterval > 0 ? +(1000 / medianInterval).toFixed(2) : null,
    rafEffectiveFps: effectiveFps !== null ? +effectiveFps.toFixed(2) : null,
    medianFrameIntervalMs: medianInterval !== null ? +medianInterval.toFixed(3) : null,
    p95FrameIntervalMs: percentileOf(intervals, 0.95) !== null ? +percentileOf(intervals, 0.95).toFixed(3) : null,
    maxFrameIntervalMs: intervals.length ? +intervals.at(-1).toFixed(3) : null,
    droppedFrames: dropped,
    droppedFrameRatio: intervals.length ? +(dropped / intervals.length).toFixed(4) : null,
    totalRafCallbacks: window.frames.length,
    distinctFrames: frameStamps.length,
    canvasDraws: window.draws.length,
    drawFrames: window.drawFrames,
    drawsPerFrameMax: window.drawsPerFrameMax,
    canvasDrawRateHz: window.draws.length > 1
      ? +((window.draws.length - 1) / ((window.draws.at(-1) - window.draws[0]) / 1000)).toFixed(2)
      : null,
    drawCostP50Ms: percentileOf(drawCosts, 0.5) !== null ? +percentileOf(drawCosts, 0.5).toFixed(3) : null,
    drawCostP95Ms: percentileOf(drawCosts, 0.95) !== null ? +percentileOf(drawCosts, 0.95).toFixed(3) : null,
    drawCostMaxMs: drawCosts.length ? +drawCosts.at(-1).toFixed(3) : null,
    frameTaskCostP95Ms: percentileOf(costs, 0.95) !== null ? +percentileOf(costs, 0.95).toFixed(3) : null,
    longTaskCount: window.longTasks.length,
    longTaskDurationsMs: window.longTasks.map((task) => +task.duration.toFixed(1)),
    longTaskSupported: window.longTaskSupported,
    twoDrawFrames: window.twoDrawFrames ?? null,
    threePlusDrawFrames: window.threePlusDrawFrames ?? null,
    zeroDrawFrames: window.zeroDrawFrames ?? null,
    drawsPerCallbackMax: Array.isArray(window.perCallback) && window.perCallback.length
      ? Math.max(...window.perCallback)
      : null,
    drawingCallbacks: Array.isArray(window.perCallback)
      ? window.perCallback.filter((count) => count > 0).length
      : null,
    callbacksPerFrameMax: Array.isArray(window.callbacksPerFrame) && window.callbacksPerFrame.length
      ? Math.max(...window.callbacksPerFrame)
      : null,
    transitionEvents: Array.isArray(window.transitions) ? window.transitions.length : null,
    transitionKinds: Array.isArray(window.transitions)
      ? window.transitions.map((entry) => `${entry.kind}:${entry.hidden ? 'hidden' : 'visible'}`)
      : null,
    extra: extra ?? {},
  }
}

function assertSmoothAtDisplay(summary, baseline, label) {
  // A 60Hz-or-better environment must deliver at least the user's 60FPS floor.
  // Allow one frame per second for timer rounding and up to 2% isolated misses;
  // the effective rate and p95 task cost still have to hold on every scenario.
  assert.ok(baseline.hz !== null && baseline.hz >= 59,
    `${label}: display baseline ${baseline.hz}Hz cannot prove a 60FPS target`)
  assert.ok(summary.rafEffectiveFps !== null && summary.rafEffectiveFps >= 58.9,
    `${label}: effective ${summary.rafEffectiveFps}FPS is below the 60FPS floor`)
  assert.ok(summary.droppedFrameRatio !== null && summary.droppedFrameRatio <= 0.02,
    `${label}: dropped-frame ratio ${summary.droppedFrameRatio} exceeds 2%`)
  assert.ok(summary.frameTaskCostP95Ms !== null && summary.frameTaskCostP95Ms < baseline.median,
    `${label}: p95 frame task ${summary.frameTaskCostP95Ms}ms exceeds the ${baseline.median}ms display budget`)
}

async function runChecks() {
  for (const { name, run } of tests) {
    checks += 1
    try {
      await run()
      console.log(`ok ${checks} - ${name}`)
    } catch (error) {
      failures.push({ name, message: error?.message ?? String(error) })
      console.log(`not ok ${checks} - ${name}`)
      console.log(`  ${failures.at(-1).message.split('\n').join('\n  ')}`)
    }
  }
  if (scenarios.length > 0) {
    console.log(`\n${scenarios.length} scenario summaries reported (see SCENARIO lines).`)
  }
  if (failures.length > 0) {
    console.log(`\n${failures.length} of ${checks} performance checks FAILED:`)
    for (const failure of failures) console.log(`  FAIL ${failure.name}`)
    console.log(`${checks - failures.length}/${checks} performance checks passed.`)
    process.exitCode = 1
    return
  }
  console.log(`\n${checks}/${checks} performance checks passed.`)
}

/* ------------------------------------------------------------------ */
/* In-page instrumentation (installed before the app bundle runs)     */
/* ------------------------------------------------------------------ */

const installInstrumentation = () => {
  // ONE ordered event log, so draw attribution is exact: a clearRect is always
  // owned by the rAF callback that was running when it happened (no clock
  // guessing — performance.now() is clamped to ~100us, too coarse to separate
  // two back-to-back callbacks by time). The coarser frame-bucket view is
  // derived from the rAF timestamps and reported alongside.
  const events = []
  const longTasks = []

  const nativeClearRect = CanvasRenderingContext2D.prototype.clearRect
  CanvasRenderingContext2D.prototype.clearRect = function instrumentedClearRect(...args) {
    events.push({ k: 'draw', t: performance.now() })
    return nativeClearRect.apply(this, args)
  }

  let longTaskSupported = false
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        longTasks.push({ start: entry.startTime, duration: entry.duration, name: entry.name })
      }
    })
    observer.observe({ entryTypes: ['longtask'] })
    longTaskSupported = true
  } catch { /* longtask unsupported; reported as a limitation, never assumed */ }

  const nativeRaf = window.requestAnimationFrame.bind(window)
  window.requestAnimationFrame = (callback) => nativeRaf((timestamp) => {
    const start = performance.now()
    const entry = { k: 'callback', ts: timestamp, t: start, cost: 0, draws: 0, name: callback.name || 'anonymous' }
    events.push(entry)
    try {
      return callback(timestamp)
    } finally {
      // A microtask checkpoint fires the moment this callback returns, so this
      // captures the full synchronous cost of the frame task (the scene draw
      // included) with no other frame work in between. The end marker closes
      // draw ownership before any later effect, observer, or event-handler draw.
      queueMicrotask(() => { entry.cost = performance.now() - start })
      events.push({ k: 'end', t: performance.now() })
    }
  })

  // Transition recorder: every live<->ambient class change on the route field
  // and every visibility flip. These are the ONLY inputs that can make the
  // scene owner (re)draw outside its rAF loop (via sync()), so a window that
  // contains such a transition may legitimately show one frame with two draws
  // (the rAF draw plus the invalidation draw). A window with NO transition that
  // still shows two draws in one frame would mean two live loops — a real bug.
  const transitions = []
  const field = () => document.querySelector('.route-field')
  let lastFieldClass = null
  const record = (kind) => {
    const current = field()?.className ?? null
    if (kind === 'class' && current === lastFieldClass) return
    lastFieldClass = current
    transitions.push({ t: performance.now(), kind, fieldClass: current, hidden: document.hidden })
  }
  document.addEventListener('visibilitychange', () => record('visibility'))
  try {
    const classObserver = new MutationObserver(() => record('class'))
    const mountObserver = new MutationObserver(() => {
      const host = field()
      if (host && !mountObserver.__armed) {
        mountObserver.__armed = true
        classObserver.observe(host, { attributes: true, attributeFilter: ['class'] })
      }
    })
    mountObserver.__armed = false
    mountObserver.observe(document.documentElement, { childList: true, subtree: true })
  } catch { /* observation is best-effort; absence is reported as no transition */ }

  // Walk the ordered event log: attribute each draw to the rAF callback that
  // was running (exact, no clock precision needed), collect each drawing
  // callback's full synchronous cost, and build the coarser frame-bucket view
  // from the rAF timestamps for reporting.
  const analyzeEvents = (window) => {
    const callbacks = []
    const drawTimes = []
    const drawCosts = []
    let current = null
    let drawingCallbacks = 0
    for (const event of window) {
      if (event.k === 'callback') {
        current = event
        callbacks.push(event)
      } else if (event.k === 'end') {
        current = null
      } else {
        drawTimes.push(event.t)
        if (current) {
          current.draws += 1
          if (current.draws === 1) drawingCallbacks += 1
          drawCosts.push(current.cost)
        }
      }
    }
    const drawsPerCallbackMax = callbacks.reduce((max, entry) => Math.max(max, entry.draws), 0)
    const seen = new Set()
    const stamps = []
    for (const entry of callbacks) {
      if (!seen.has(entry.ts)) {
        seen.add(entry.ts)
        stamps.push(entry.ts)
      }
    }
    stamps.sort((left, right) => left - right)
    const perFrame = stamps.map(() => 0)
    let cursor = 0
    for (const time of drawTimes) {
      while (cursor < stamps.length - 1 && stamps[cursor + 1] <= time) cursor += 1
      if (cursor < perFrame.length) perFrame[cursor] += 1
    }
    const grouped = []
    for (const entry of callbacks) {
      const last = grouped[grouped.length - 1]
      if (last && last.ts === entry.ts) last.count += 1
      else grouped.push({ ts: entry.ts, count: 1 })
    }
    return {
      callbacks,
      drawTimes,
      drawCosts,
      drawsPerCallbackMax,
      drawingCallbacks,
      perFrame,
      callbacksPerFrame: grouped.map((entry) => entry.count),
    }
  }

  window.__perf = {
    longTaskSupported,
    reset() {
      events.length = 0
      longTasks.length = 0
      transitions.length = 0
    },
    drawCount() {
      let count = 0
      for (const event of events) if (event.k === 'draw') count += 1
      return count
    },
    // Sample a window: the ordered event log (rAF callbacks and canvas draws),
    // long tasks and scene transitions across ms.
    sample(ms) {
      const eventMark = events.length
      const longMark = longTasks.length
      const transitionMark = transitions.length
      return new Promise((resolve) => {
        setTimeout(() => {
          const analysis = analyzeEvents(events.slice(eventMark))
          resolve({
            sampleMs: ms,
            draws: analysis.drawTimes,
            frames: analysis.callbacks,
            drawCosts: analysis.drawCosts,
            drawFrames: analysis.perFrame.filter((count) => count > 0).length,
            drawsPerFrameMax: analysis.perFrame.length ? Math.max(...analysis.perFrame) : 0,
            longTasks: longTasks.slice(longMark),
            longTaskSupported,
            twoDrawFrames: analysis.perFrame.filter((count) => count === 2).length,
            threePlusDrawFrames: analysis.perFrame.filter((count) => count >= 3).length,
            zeroDrawFrames: analysis.perFrame.filter((count) => count === 0).length,
            perCallback: analysis.callbacks.map((entry) => entry.draws),
            callbacksPerFrame: analysis.callbacksPerFrame,
            drawsPerCallbackMax: analysis.drawsPerCallbackMax,
            drawingCallbacks: analysis.drawingCallbacks,
            transitions: transitions.slice(transitionMark),
          })
        }, ms)
      })
    },
    // An independent rAF-only sampler: its own loop's cadence, so a rAF signal
    // can never be confused with canvas draws.
    rafBaseline(ms) {
      const marks = []
      let stop = false
      return new Promise((resolve) => {
        const step = (now) => {
          marks.push(now)
          if (stop) return
          window.requestAnimationFrame(step)
        }
        window.requestAnimationFrame(step)
        setTimeout(() => {
          stop = true
          const intervals = marks.slice(1).map((value, index) => value - marks[index])
          intervals.sort((left, right) => left - right)
          const median = intervals.length ? intervals[Math.floor(intervals.length / 2)] : null
          const p95 = intervals.length
            ? intervals[Math.min(intervals.length - 1, Math.floor(intervals.length * 0.95))]
            : null
          resolve({ samples: marks.length, median, p95, hz: median && median > 0 ? 1000 / median : null })
        }, ms)
      })
    },
  }
}

const installProbes = () => {
  // Hover probe: computed ::before/::after state sampled every rAF while the
  // transition runs, so "intermediate frames that settle" is observable.
  const hover = { active: false, samples: [] }
  window.__hoverStart = (selector, targets) => {
    hover.active = true
    hover.samples = []
    const step = () => {
      if (!hover.active) return
      const element = document.querySelector(selector)
      if (element) {
        const row = { t: performance.now() }
        for (const target of targets) {
          const computed = target.pseudo === 'self'
            ? getComputedStyle(element)
            : getComputedStyle(element, target.pseudo)
          row[target.key] = {}
          for (const prop of target.props) row[target.key][prop] = computed[prop]
        }
        hover.samples.push(row)
      }
      requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }
  window.__hoverStop = () => {
    hover.active = false
    return hover.samples
  }

  // Scroll probe: window scrollY per rAF, so Lenis intermediate positions and
  // settle are observable.
  const scroll = { active: false, ys: [] }
  window.__scrollStart = () => {
    scroll.active = true
    scroll.ys = []
    const step = () => {
      if (!scroll.active) return
      scroll.ys.push(window.scrollY)
      requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }
  window.__scrollStop = () => {
    scroll.active = false
    return scroll.ys
  }
}

/* ------------------------------------------------------------------ */
/* Scenarios                                                           */
/* ------------------------------------------------------------------ */

let browser = null
let origin = null

async function main() {
  if (!existsSync(path.join(distDir, 'index.html'))) {
    throw new Error(`Dashboard build not found at ${distDir}. Run "npm run build:dashboard" first.`)
  }
  const executablePath = resolveChromeExecutable()
  if (!executablePath) throw new Error('No local Chrome executable found for puppeteer.')
  const mockApi = await startStaticServer(distDir)
  const { server, port } = mockApi
  origin = `http://127.0.0.1:${port}`
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  try {
    // GPU ENABLED: no --disable-gpu, no SwiftShader forcing flags. Launch sits
    // inside the try so a rejected launch still closes the loopback server.
    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    })
    // Every page gets a fresh browser context so localStorage (motion-paused
    // flag) can never leak from one scenario into the next.
    const openPage = async (viewport, reducedMotion) => {
      const context = await browser.createBrowserContext()
      const page = await context.newPage()
      page.setDefaultTimeout(WAIT_OPTIONS.timeout)
      page.on('pageerror', (error) => pageErrors.push(String(error)))
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(message.text())
      })
      await page.setRequestInterception(true)
      page.on('request', (request) => {
        const url = request.url()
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
      })
      await page.evaluateOnNewDocument(installInstrumentation)
      await page.evaluateOnNewDocument(installProbes)
      if (reducedMotion) {
        await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
      }
      await page.setViewport({ ...viewport, deviceScaleFactor: viewport.deviceScaleFactor ?? 1 })
      return { context, page }
    }
    const gotoRoute = async (page, route) => {
      await page.goto(`${origin}/#/${route}`, { waitUntil: 'domcontentloaded' })
      if (await page.$('.login-form')) {
        await page.type('#dashboard-token', 'performance-test-token')
        await page.click('.login-form button[type="submit"]')
      }
      await page.waitForSelector('.app-shell', WAIT_OPTIONS)
    }
    const waitForLiveField = (page) => page.waitForFunction(() => {
      const host = document.querySelector('.route-field')
      return Boolean(host?.classList.contains('is-live'))
    }, WAIT_OPTIONS)
    const waitForAmbientField = (page) => page.waitForFunction(() => {
      const host = document.querySelector('.route-field')
      return Boolean(host?.classList.contains('is-ambient'))
    }, WAIT_OPTIONS)
    const pauseMotion = async (page) => {
      await page.click('.motion-toggle')
      await waitForAmbientField(page)
    }

    // Shared assertion for any live-canvas window.
        //
        // What is asserted, and why it is the right thing to assert:
        //  * drawsPerCallbackMax === 1 — every rAF callback that drew, drew exactly
        //    ONCE. This is the app's real per-frame scene discipline (RouteField's
        //    frame() calls draw() once and re-registers once). A value of 2 would
        //    mean a single frame task issued two scene draws: the old triple-redraw
        //    shape. This holds even when the frame-bucket view shows 2.
        //  * drawingCallbacks === canvasDraws — every draw is owned by exactly one
        //    callback, so nothing draws outside the loop (no stray handler draws).
        //  * Frame-bucket attribution is REPORTED (twoDrawFrames / zeroDrawFrames /
        //    callbacksPerFrameMax) but is browser scheduling, not app behaviour: in
        //    headless Chrome a callback can run past its frame boundary, so its draw
        //    timestamp lands in the next frame's bucket — visible as one 2-draw
        //    bucket next to a 0-draw bucket, with both callback entries sharing the
        //    same invocation time. That is not a second scene draw in one task.
        //  * draws <= frames + setup tolerance — the scene is never drawn more often
        //    than the panel produces frames (plus mount/setup draws).
        const assertDrawDiscipline = (summary, label) => {
          assert.ok(summary.canvasDraws > 0, `${label}: canvas never drew`)
          assert.equal(summary.drawsPerCallbackMax, 1,
            `${label}: a single rAF callback drew ${summary.drawsPerCallbackMax} times (the old triple-redraw shape)`)
          assert.equal(summary.drawingCallbacks, summary.canvasDraws,
            `${label}: ${summary.canvasDraws} draws across ${summary.drawingCallbacks} drawing callbacks (a draw happened outside the rAF loop)`)
          assert.ok(summary.canvasDraws <= summary.distinctFrames + SETUP_TOLERANCE_DRAWS,
            `${label}: ${summary.canvasDraws} draws across ${summary.distinctFrames} frames exceeds the setup tolerance of ${SETUP_TOLERANCE_DRAWS}`)
          assert.ok(summary.callbacksPerFrameMax <= 2 + SETUP_TOLERANCE_FRAMES,
            `${label}: ${summary.callbacksPerFrameMax} rAF callbacks landed in one frame (more than the idle loop plus a batching artifact)`)
          if (summary.estimatedRefreshHz !== null && summary.rafEffectiveFps !== null) {
            assert.ok(summary.rafEffectiveFps <= summary.estimatedRefreshHz + 1.5,
              `${label}: rAF effective FPS ${summary.rafEffectiveFps} exceeds panel rate ${summary.estimatedRefreshHz}`)
          }
        }

    /* ================================================================ */
    /* 1. Quiet rAF baseline: detect the panel cadence honestly          */
    /* ================================================================ */
    let baseline = { median: null, hz: null, p95: null }

    test('S1 quiet rAF baseline detects refresh cadence with zero canvas draws', async () => {
      const { context, page } = await openPage(DESKTOP_VIEWPORT)
      try {
        await gotoRoute(page, 'status')
        await waitForLiveField(page)
        await sleep(300)
        await pauseMotion(page)
        const quiet = await page.evaluate(() => window.__perf.sample(900))
        const rafOnly = await page.evaluate(() => window.__perf.rafBaseline(900))
        baseline = { median: rafOnly.median, hz: rafOnly.hz, p95: rafOnly.p95 }
        const summary = summarizeWindow(quiet, { median: rafOnly.median, hz: rafOnly.hz }, { rafOnlyProbe: rafOnly })
        reportScenario({ scenario: 'quiet-baseline-paused', ...summary })
        assert.ok(baseline.median !== null, 'rAF baseline produced no frames')
        assert.ok(baseline.median >= 5 && baseline.median <= 40, `baseline cadence out of plausible range: ${baseline.median}ms`)
        assert.ok(baseline.hz >= 25 && baseline.hz <= 200, `baseline refresh ${baseline.hz}Hz outside the 25-200Hz band`)
        assert.equal(quiet.draws.length, 0, 'paused route field must not draw')
        assert.equal(quiet.frames.length, 0, 'paused page must not run application rAF callbacks')
        assert.equal(summary.longTaskSupported, true, 'longtask entries unsupported; long-task checks are vacuous')
      } finally {
        await context.close().catch(() => {})
      }
    })

    test('S1b canvas work outside rAF is not attributed to an earlier callback', async () => {
      const { context, page } = await openPage(DESKTOP_VIEWPORT)
      try {
        await gotoRoute(page, 'console')
        await page.waitForFunction(() => Boolean(document.querySelector('.route-field canvas')), WAIT_OPTIONS)
        await sleep(400)
        await page.evaluate(() => window.__perf.reset())
        const sampled = page.evaluate((ms) => window.__perf.sample(ms), 350)
        await page.evaluate(() => {
          const canvas = document.querySelector('.route-field canvas')
          const context = canvas.getContext('2d')
          setTimeout(() => context.clearRect(0, 0, 1, 1), 50)
        })
        const window = await sampled
        const summary = summarizeWindow(window, baseline)
        reportScenario({ scenario: 'non-raf-draw-ownership', ...summary })
        assert.ok(summary.canvasDraws >= 1, 'the explicit non-rAF draw was not recorded')
        assert.equal(summary.drawingCallbacks, 0, 'a non-rAF draw was falsely assigned to an earlier callback')
        assert.equal(window.frames.length, 0, 'a previous callback was left open for draw attribution')
        assert.equal(summary.drawsPerCallbackMax, null, 'no rAF callback should own the explicit non-rAF draw')
      } finally {
        await context.close().catch(() => {})
      }
    })

    /* ================================================================ */
    /* 2. Live scene: real draw count per frame                          */
    /* ================================================================ */
    test('S2 live route field draws exactly one scene per rAF frame', async () => {
      const { context, page } = await openPage(DESKTOP_VIEWPORT)
      try {
        await gotoRoute(page, 'status')
        await waitForLiveField(page)
        await sleep(400)
        await page.evaluate(() => window.__perf.reset())
        const live = await page.evaluate((ms) => window.__perf.sample(ms), SAMPLE_MS)
        const summary = summarizeWindow(live, baseline)
        reportScenario({ scenario: 'live-idle', ...summary })
        assertDrawDiscipline(summary, 'live idle')
        assertSmoothAtDisplay(summary, baseline, 'live idle')
        assert.equal(summary.drawsPerCallbackMax, 1, `live idle: a rAF callback drew ${summary.drawsPerCallbackMax} times`)
      } finally {
        await context.close().catch(() => {})
      }
    })

    /* ================================================================ */
    /* 3. Live pointer motion                                            */
    /* ================================================================ */
    test('S3 live pointer motion stays one draw per rAF frame', async () => {
      const { context, page } = await openPage(DESKTOP_VIEWPORT)
      try {
        await gotoRoute(page, 'status')
        await waitForLiveField(page)
        await sleep(400)
        await page.evaluate(() => window.__perf.reset())
        const motion = page.evaluate((ms) => window.__perf.sample(ms), SAMPLE_MS)
        const region = await page.$eval('.route-map-region', (element) => {
          const rect = element.getBoundingClientRect()
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
        })
        for (let step = 0; step < 24; step += 1) {
          const x = region.x + 40 + ((step * 61) % Math.max(80, region.width - 80))
          const y = region.y + 30 + ((step * 47) % Math.max(60, region.height - 60))
          await page.mouse.move(x, y)
          await sleep(28)
        }
        const live = await motion
        const summary = summarizeWindow(live, baseline)
        reportScenario({ scenario: 'live-pointer-motion', ...summary })
        assertDrawDiscipline(summary, 'live pointer motion')
        assertSmoothAtDisplay(summary, baseline, 'live pointer motion')
        assert.equal(summary.drawsPerCallbackMax, 1, `pointer motion: a rAF callback drew ${summary.drawsPerCallbackMax} times`)
        assert.ok(summary.canvasDrawRateHz !== null && summary.canvasDrawRateHz <= summary.estimatedRefreshHz + 2,
          `pointer motion drew ${summary.canvasDrawRateHz} draws/s above the ${summary.estimatedRefreshHz}Hz panel rate`)
      } finally {
        await context.close().catch(() => {})
      }
    })

    /* ================================================================ */
    /* 4. Scroll-heavy DPR2 live case (hero stays visible)               */
    /* ================================================================ */
    test('S4 DPR2 scroll-heavy page keeps live draws at one per frame', async () => {
      const { context, page } = await openPage({ ...SCROLL_VIEWPORT, deviceScaleFactor: 2 })
      try {
        await gotoRoute(page, 'status')
        await waitForLiveField(page)
        const dpr = await page.evaluate(() => window.devicePixelRatio)
        assert.equal(dpr, 2, `deviceScaleFactor did not apply: ${dpr}`)
        const backing = await page.evaluate(() => {
          const canvas = document.querySelector('.route-field canvas')
          return { width: canvas.width, height: canvas.height, cssWidth: canvas.clientWidth, cssHeight: canvas.clientHeight }
        })
        assert.equal(backing.width, backing.cssWidth * 2,
          `canvas backing store width ${backing.width} != 2x CSS ${backing.cssWidth * 2}`)
        assert.equal(backing.height, backing.cssHeight * 2,
          `canvas backing store height ${backing.height} != 2x CSS ${backing.cssHeight * 2}`)
        // Make the document genuinely scroll-heavy so wheel events stream.
        await page.evaluate(() => {
          const host = document.querySelector('.status-page')
          const filler = document.createElement('div')
          filler.setAttribute('data-perf-ballast', '')
          filler.style.height = '720px'
          host.append(filler)
          window.scrollTo(0, 0)
        })
        const scrollable = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)
        assert.ok(scrollable > 200, `page is not scroll-heavy enough: ${scrollable}px`)
        const heroBottom = await page.evaluate(() => {
          const rect = document.querySelector('.route-map-region').getBoundingClientRect()
          return rect.bottom
        })
        // Wheel gently so the hero (and its live canvas) stays in view for the
        // whole window: the measurement is of the live scroll path itself.
        const gentleBursts = Math.max(2, Math.floor((heroBottom - 40) / 100))
        await sleep(300)
        await page.evaluate(() => window.__perf.reset())
        const scrolled = page.evaluate((ms) => window.__perf.sample(ms), SAMPLE_MS)
        await page.evaluate(() => window.__scrollStart())
        for (let burst = 0; burst < gentleBursts; burst += 1) {
          await page.mouse.move(640, 140)
          await page.mouse.wheel({ deltaY: 100 })
          await sleep(90)
        }
        const live = await scrolled
        const ys = await page.evaluate(() => window.__scrollStop())
        const stillLive = await page.evaluate(() => document.querySelector('.route-field')?.className ?? '')
        const summary = summarizeWindow(live, baseline, {
          dpr, scrollablePx: scrollable, finalScrollY: ys.length ? ys.at(-1) : null,
          heroBottomAtRest: heroBottom, gentleBursts, fieldClass: stillLive,
        })
        reportScenario({ scenario: 'dpr2-scroll-heavy-live', ...summary })
        assert.ok(/is-live/.test(stillLive), `hero left the viewport during the scroll: "${stillLive}"`)
        assert.ok((ys.at(-1) ?? 0) > 20, 'the page did not scroll during the DPR2 run')
        assertDrawDiscipline(summary, 'DPR2 scroll-heavy')
        assertSmoothAtDisplay(summary, baseline, 'DPR2 scroll-heavy')
        assert.equal(summary.drawsPerCallbackMax, 1, `DPR2 scroll: a rAF callback drew ${summary.drawsPerCallbackMax} times`)
      } finally {
        await context.close().catch(() => {})
      }
    })

    test('S4b route field stops drawing once the hero scrolls out of view', async () => {
      const { context, page } = await openPage({ ...SCROLL_VIEWPORT, deviceScaleFactor: 2 })
      try {
        await gotoRoute(page, 'status')
        await waitForLiveField(page)
        await page.evaluate(() => {
          const host = document.querySelector('.status-page')
          const filler = document.createElement('div')
          filler.setAttribute('data-perf-ballast', '')
          filler.style.height = '720px'
          host.append(filler)
          window.scrollTo(0, 0)
        })
        // Scroll the hero fully out of view.
        for (let burst = 0; burst < 6; burst += 1) {
          await page.mouse.move(640, 140)
          await page.mouse.wheel({ deltaY: 300 })
          await sleep(90)
        }
        await page.waitForFunction(() => document.querySelector('.route-field')?.classList.contains('is-ambient'), WAIT_OPTIONS)
        await sleep(1400)
        await page.evaluate(() => window.__perf.reset())
        const settled = await page.evaluate((ms) => window.__perf.sample(ms), 900)
        const summary = summarizeWindow(settled, baseline, {
          note: 'After the hero left the viewport the live loop must stop; only invalidation draws (scroll/resize) may occur.',
        })
        reportScenario({ scenario: 'hero-offscreen-loop-stops', ...summary })
        assert.equal(settled.draws.length, 0,
          `route field kept drawing with the hero off-screen (${settled.draws.length} draws in ${settled.frames.length} frames)`)
        assert.equal(settled.frames.length, 0, 'a settled idle page still ran application rAF callbacks')
      } finally {
        await context.close().catch(() => {})
      }
    })

    /* ================================================================ */
    /* 5. CPU-throttled run (4x): report honestly, no invented FPS        */
    /* ================================================================ */
    test('S5 4x CPU throttling keeps draws bounded by frames', async () => {
      const { context, page } = await openPage(DESKTOP_VIEWPORT)
      let session = null
      try {
        session = await page.createCDPSession()
        await session.send('Emulation.setCPUThrottlingRate', { rate: 4 })
        await gotoRoute(page, 'status')
        await waitForLiveField(page)
        await sleep(500)
        await page.evaluate(() => window.__perf.reset())
        const throttled = await page.evaluate((ms) => window.__perf.sample(ms), SAMPLE_MS)
        const summary = summarizeWindow(throttled, baseline, {
          note: 'The 4x CPU-throttled browser must still meet the same measured 60FPS floor. This is evidence for this harness, not a claim about every physical device.',
        })
        reportScenario({ scenario: 'cpu-throttled-4x', ...summary })
        assertSmoothAtDisplay(summary, baseline, '4x CPU-throttled live field')
        assert.ok(summary.canvasDraws > 0, 'throttled live field must still draw')
        assert.ok(summary.canvasDraws <= summary.distinctFrames + SETUP_TOLERANCE_DRAWS,
          `throttled: ${summary.canvasDraws} draws across ${summary.distinctFrames} frames`)
        assert.equal(summary.drawsPerCallbackMax, 1,
          `throttled: a rAF callback drew ${summary.drawsPerCallbackMax} times`)
        assert.ok(summary.drawCostP95Ms !== null && summary.drawCostP95Ms < 120,
          `throttled scene draw p95 ${summary.drawCostP95Ms}ms too high`)
        assert.ok(summary.rafEffectiveFps <= baseline.hz * 1.6,
          `throttled rAF FPS ${summary.rafEffectiveFps} implausible vs baseline ${baseline.hz}Hz`)
      } finally {
        if (session) await session.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {})
        await context.close().catch(() => {})
      }
    })

    /* ================================================================ */
    /* 6. Real hover transitions (computed ::before/::after + cadence)    */
    /* ================================================================ */
    const hoverScenario = async (name, route, selector, targets, viewport) => {
      const { context, page } = await openPage(viewport)
      try {
        await gotoRoute(page, route)
        await page.waitForFunction((target) => Boolean(document.querySelector(target)), WAIT_OPTIONS, selector)
        await sleep(400)
        const box = await page.$eval(selector, (element) => {
          const rect = element.getBoundingClientRect()
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
        })
        await page.evaluate(() => window.__perf.reset())
        // Sample beyond one second so a couple of isolated OS scheduler misses
        // cannot dominate a ~70-frame window. The 60FPS, 2% and task-cost
        // thresholds stay unchanged, and the 260ms transition still settles.
        const sampled = page.evaluate((ms) => window.__perf.sample(ms), 1200)
        await page.evaluate((args) => window.__hoverStart(args.selector, args.targets), { selector, targets })
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
        await sleep(1100)
        const samples = await page.evaluate(() => window.__hoverStop())
        const window = await sampled
        const summary = summarizeWindow(window, baseline, {
          hoverSamples: samples.length,
          selector,
          targets: targets.map((target) => target.key),
        })
        reportScenario({ scenario: name, ...summary })
        assertSmoothAtDisplay(summary, baseline, name)
        if (summary.longTaskCount > 2) {
          throw new Error(`hover transition caused ${summary.longTaskCount} long tasks`)
        }
        if (summary.estimatedRefreshHz !== null && summary.rafEffectiveFps !== null) {
          assert.ok(summary.rafEffectiveFps <= summary.estimatedRefreshHz + 1.5,
            `hover rAF FPS ${summary.rafEffectiveFps} exceeds panel rate ${summary.estimatedRefreshHz}`)
        }
        assert.ok(samples.length > 8, `hover produced only ${samples.length} samples`)
        return samples
      } finally {
        await context.close().catch(() => {})
      }
    }

    const settledScaleOne = (value) => /^matrix\(1, 0, 0, 1, 0, 0\)$|^none$/.test(value)

    test('S6 hero action hover animates ::before/::after and settles', async () => {
      const samples = await hoverScenario('hover-hero-action', 'status', '.hero-action', [
        { key: 'before', pseudo: '::before', props: ['transform'] },
        { key: 'after', pseudo: '::after', props: ['opacity', 'transform'] },
      ], DESKTOP_VIEWPORT)
      const beforeTransforms = samples.map((sample) => sample.before?.transform)
      const distinctBefore = new Set(beforeTransforms)
      assert.ok(distinctBefore.size >= 4, `hero ::before transform only had ${distinctBefore.size} distinct values`)
      assert.ok(settledScaleOne(beforeTransforms.at(-1)),
        `hero ::before did not settle to scaleX(1): ${beforeTransforms.at(-1)}`)
      const afterOpacity = samples.map((sample) => Number(sample.after?.opacity ?? '0'))
      const distinctAfterOpacity = new Set(afterOpacity.map((value) => value.toFixed(3)))
      assert.ok(distinctAfterOpacity.size >= 3, `hero ::after opacity only had ${distinctAfterOpacity.size} distinct values`)
      assert.ok(Math.abs(afterOpacity.at(-1) - 0.48) < 0.02, `hero ::after opacity settled at ${afterOpacity.at(-1)}`)
      const afterTransforms = samples.map((sample) => sample.after?.transform)
      const distinctAfterTransform = new Set(afterTransforms)
      assert.ok(distinctAfterTransform.size >= 3, `hero ::after transform only had ${distinctAfterTransform.size} distinct values`)
      assert.ok(settledScaleOne(afterTransforms.at(-1)),
        `hero ::after did not settle to scale(1): ${afterTransforms.at(-1)}`)
    })

    test('S7 quiet button hover animates ::before and settles', async () => {
      const samples = await hoverScenario('hover-quiet-button', 'console', '.tail-actions .button--quiet', [
        { key: 'before', pseudo: '::before', props: ['transform'] },
      ], DESKTOP_VIEWPORT)
      const transforms = samples.map((sample) => sample.before?.transform)
      const distinct = new Set(transforms)
      assert.ok(distinct.size >= 4, `quiet ::before transform only had ${distinct.size} distinct values`)
      assert.ok(settledScaleOne(transforms.at(-1)), `quiet ::before did not settle to scaleX(1): ${transforms.at(-1)}`)
    })

    test('S7b route-node hover stays in frame budget', async () => {
      const nodeSamples = await hoverScenario('hover-route-node', 'status', '.route-node', [
        { key: 'self', pseudo: 'self', props: ['transform'] },
      ], DESKTOP_VIEWPORT)
      const nodeTransforms = nodeSamples.map((sample) => sample.self?.transform)
      assert.ok(new Set(nodeTransforms).size >= 3, 'route node did not produce intermediate transform frames')
      assert.notEqual(nodeTransforms.at(-1), nodeTransforms[0], 'route node transform never changed')
    })

    test('S7c filter-chip colour transition stays in frame budget', async () => {
      const samples = await hoverScenario('hover-filter-chip', 'messages', '.filter-chip', [
        { key: 'self', pseudo: 'self', props: ['backgroundColor', 'color'] },
      ], DESKTOP_VIEWPORT)
      const backgrounds = samples.map((sample) => sample.self?.backgroundColor)
      assert.ok(new Set(backgrounds).size >= 2, 'filter chip background did not transition')
    })

    test('S7d route-field opacity fade stays in frame budget', async () => {
      const { context, page } = await openPage(DESKTOP_VIEWPORT)
      try {
        await gotoRoute(page, 'status')
        await waitForLiveField(page)
        await sleep(300)
        await page.evaluate(() => window.__perf.reset())
        const sampled = page.evaluate((ms) => window.__perf.sample(ms), 700)
        await page.evaluate(() => window.__hoverStart('.route-field canvas', [
          { key: 'self', pseudo: 'self', props: ['opacity'] },
        ]))
        await page.click('.motion-toggle')
        await waitForAmbientField(page)
        await sleep(650)
        const samples = await page.evaluate(() => window.__hoverStop())
        const summary = summarizeWindow(await sampled, baseline)
        reportScenario({ scenario: 'route-field-opacity-fade', ...summary, extra: { hoverSamples: samples.length } })
        assertSmoothAtDisplay(summary, baseline, 'route-field opacity fade')
        const opacities = samples.map((sample) => Number(sample.self?.opacity))
        assert.ok(new Set(opacities.map((value) => value.toFixed(3))).size >= 3, 'canvas opacity did not produce intermediate frames')
        assert.ok(Math.abs(opacities.at(-1) - 0.48) < 0.02, `canvas opacity settled at ${opacities.at(-1)}`)
      } finally {
        await context.close().catch(() => {})
      }
    })

    test('S7e primary-navigation selection underline stays in frame budget', async () => {
      const { context, page } = await openPage(DESKTOP_VIEWPORT)
      try {
        await gotoRoute(page, 'status')
        await page.waitForFunction(() => Boolean(document.querySelector('.primary-nav a[href="#/console"]')), WAIT_OPTIONS)
        await page.evaluate(() => window.__perf.reset())
        const sampled = page.evaluate((ms) => window.__perf.sample(ms), 900)
        await page.evaluate(() => window.__hoverStart('.primary-nav a[href="#/console"]', [
          { key: 'after', pseudo: '::after', props: ['transform'] },
        ]))
        await page.click('.primary-nav a[href="#/console"]')
        await page.waitForFunction(() => window.location.hash === '#/console', WAIT_OPTIONS)
        await sleep(850)
        const samples = await page.evaluate(() => window.__hoverStop())
        const summary = summarizeWindow(await sampled, baseline)
        reportScenario({ scenario: 'primary-nav-selection', ...summary, extra: { hoverSamples: samples.length } })
        assertSmoothAtDisplay(summary, baseline, 'primary-navigation selection underline')
        const transforms = samples.map((sample) => sample.after?.transform)
        assert.ok(new Set(transforms).size >= 3, 'navigation selection did not produce intermediate underline frames')
        assert.ok(settledScaleOne(transforms.at(-1)), `navigation underline did not settle: ${transforms.at(-1)}`)
      } finally {
        await context.close().catch(() => {})
      }
    })

    /* ================================================================ */
    /* 7. Lenis smoothing + native nested scroll containment            */
    /* ================================================================ */
    test('S8 Lenis produces multiple intermediate scroll positions and settles', async () => {
      const { context, page } = await openPage(SCROLL_VIEWPORT)
      try {
        await gotoRoute(page, 'console')
        await page.waitForFunction(() => Boolean(document.querySelector('.log-list')), WAIT_OPTIONS)
        // The live log and VT workspaces make the window genuinely scrollable.
        const scrollRange = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)
        assert.ok(scrollRange > 100, `console page is not scrollable: ${scrollRange}px`)
        await sleep(200)
        const lenisClass = await page.evaluate(() => document.documentElement.className)
        await page.evaluate(() => {
          window.scrollTo(0, 0)
          window.__perf.reset()
        })
        const sampled = page.evaluate((ms) => window.__perf.sample(ms), 1800)
        await page.evaluate(() => window.__scrollStart())
        for (let burst = 0; burst < 5; burst += 1) {
          await page.mouse.move(640, 140)
          await page.mouse.wheel({ deltaY: 300 })
          await sleep(70)
        }
        await sleep(800)
        const ys = await page.evaluate(() => window.__scrollStop())
        const maxScroll = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)
        const distinct = new Set(ys.map((value) => value.toFixed(2))).size
        const monotonic = ys.every((value, index) => index === 0 || value >= ys[index - 1] - 0.5)
        const tail = ys.slice(-8)
        const settled = tail.length > 0 && tail.every((value) => value === tail[0])
        const summary = summarizeWindow(await sampled, baseline, {
          lenisClass, distinctPositions: distinct, monotonic, settled,
          finalY: ys.length ? ys.at(-1) : null, maxScrollPx: maxScroll,
        })
        reportScenario({ scenario: 'lenis-smooth-scroll', ...summary })
        assertSmoothAtDisplay(summary, baseline, 'Lenis smooth scroll')
        assert.ok(/lenis/.test(lenisClass), `Lenis did not initialise: "${lenisClass}"`)
        assert.ok(ys.at(-1) > 5, `page did not scroll: ${ys.at(-1)}`)
        assert.ok(distinct >= 6, `only ${distinct} distinct scroll positions (no smoothing)`)
        assert.ok(monotonic, 'scroll positions moved backwards')
        assert.ok(settled, 'scroll never settled')

        // With the scroll probe stopped, a settled page must have no application
        // rAF callbacks at all. This proves Lenis is not running an idle loop.
        await page.evaluate(() => window.__perf.reset())
        const idle = await page.evaluate((ms) => window.__perf.sample(ms), 500)
        reportScenario({ scenario: 'lenis-idle-after-settle', ...summarizeWindow(idle, baseline) })
        assert.equal(idle.frames.length, 0, `settled Lenis left ${idle.frames.length} idle rAF callbacks`)
      } finally {
        await context.close().catch(() => {})
      }
    })

    test('S9 nested .log-list scrolls without moving the window', async () => {
      const { context, page } = await openPage(DESKTOP_VIEWPORT)
      try {
        await gotoRoute(page, 'console')
        await page.waitForFunction(() => Boolean(document.querySelector('.log-list')), WAIT_OPTIONS)
        const overflow = await page.evaluate(() => {
          const list = document.querySelector('.log-list')
          return list.scrollHeight - list.clientHeight
        })
        assert.ok(overflow > 100, `.log-list does not overflow: ${overflow}px`)
        await page.evaluate(() => {
          window.scrollTo(0, 0)
          document.querySelector('.log-list').scrollTop = 0
        })
        const listBox = await page.$eval('.log-list', (element) => {
          const rect = element.getBoundingClientRect()
          return { x: rect.x + rect.width / 2, y: rect.y + 40 }
        })
        await page.evaluate(() => window.__scrollStart())
        for (let burst = 0; burst < 5; burst += 1) {
          await page.mouse.move(listBox.x, listBox.y)
          await page.mouse.wheel({ deltaY: 260 })
          await sleep(80)
        }
        await sleep(400)
        const ys = await page.evaluate(() => window.__scrollStop())
        // Drain the probe's already-scheduled final step before the zero-rAF
        // sample. Otherwise the test can count its own callback as app work.
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const state = await page.evaluate(() => ({
          listTop: document.querySelector('.log-list').scrollTop,
          windowY: window.scrollY,
        }))
        const windowPositions = new Set(ys.map((value) => value.toFixed(2))).size
        reportScenario({
          scenario: 'nested-log-list-scroll',
          sampleMs: null,
          refreshBaselineMedianMs: baseline.median !== null ? +baseline.median.toFixed(3) : null,
          refreshBaselineHz: baseline.hz !== null ? +baseline.hz.toFixed(2) : null,
          estimatedRefreshHz: null,
          rafEffectiveFps: null,
          medianFrameIntervalMs: null,
          p95FrameIntervalMs: null,
          maxFrameIntervalMs: null,
          droppedFrames: null,
          droppedFrameRatio: null,
          totalRafCallbacks: ys.length,
          distinctFrames: null,
          canvasDraws: null,
          drawFrames: null,
          drawsPerFrameMax: null,
          canvasDrawRateHz: null,
          drawCostP50Ms: null,
          drawCostP95Ms: null,
          drawCostMaxMs: null,
          frameTaskCostP95Ms: null,
          longTaskCount: null,
          longTaskDurationsMs: null,
          longTaskSupported: null,
          twoDrawFrames: null,
          threePlusDrawFrames: null,
          zeroDrawFrames: null,
          drawsPerCallbackMax: null,
          drawingCallbacks: null,
          callbacksPerFrameMax: null,
          transitionEvents: null,
          transitionKinds: null,
          extra: {
            overflowPx: overflow, listTop: state.listTop,
            windowY: state.windowY, distinctWindowPositions: windowPositions,
          },
        })
        assert.ok(state.listTop > 20, `nested list did not scroll: ${state.listTop}`)
        assert.equal(state.windowY, 0, `window moved to ${state.windowY} while the nested list scrolled`)
        assert.ok(windowPositions <= 2, `window scrolled ${windowPositions} distinct positions during nested scroll`)

        // Repeat without the independent scroll probe. Prevented native wheel
        // gestures must not schedule even one application rAF callback.
        await page.evaluate(() => window.__perf.reset())
        const nestedSample = page.evaluate((ms) => window.__perf.sample(ms), 700)
        for (let burst = 0; burst < 3; burst += 1) {
          await page.mouse.move(listBox.x, listBox.y)
          await page.mouse.wheel({ deltaY: -180 })
          await sleep(70)
        }
        const nestedWindow = await nestedSample
        reportScenario({ scenario: 'nested-native-zero-raf', ...summarizeWindow(nestedWindow, baseline, { callbackNames: nestedWindow.frames.map((frame) => frame.name) }) })
        assert.equal(nestedWindow.frames.length, 0,
          `native nested scrolling scheduled ${nestedWindow.frames.length} redundant application rAF callbacks`)
        assert.equal(await page.evaluate(() => window.scrollY), 0, 'native nested scrolling moved the window')
      } finally {
        await context.close().catch(() => {})
      }
    })

    /* ================================================================ */
    /* 8. Finite skeleton + row-arrival animations                       */
    /* ================================================================ */
    test('S10 skeleton and row-arrival animations are finite', async () => {
      const { context, page } = await openPage(DESKTOP_VIEWPORT)
      try {
        await gotoRoute(page, 'console')
        await page.waitForFunction(() => Boolean(document.querySelector('.log-list')), WAIT_OPTIONS)
        await sleep(300)
        await page.evaluate(() => {
          window.__perf.reset()
          window.__scrollStart()
        })
        const skeletonSampled = page.evaluate((ms) => window.__perf.sample(ms), 1400)
        const logGate = mockApi.holdNextLog()
        await page.click('#log-tab-admin')
        await page.waitForFunction(() => Boolean(document.querySelector('.data-skeleton')), WAIT_OPTIONS)
        const skeleton = await page.evaluate(() => {
          return [...document.querySelectorAll('.data-skeleton span')].map((span) => {
            const animation = span.getAnimations()[0]
            const timing = animation?.effect?.getComputedTiming()
            return {
              name: animation?.animationName ?? null,
              durationMs: timing?.duration ?? null,
              iterations: timing?.iterations ?? null,
              activeDurationMs: timing?.activeDuration ?? null,
            }
          })
        })
        assert.ok(skeleton.length >= 3, `expected skeleton rows, saw ${skeleton.length}`)
        for (const row of skeleton) {
          assert.equal(row.name, 'demo-skeleton-pulse', 'skeleton uses the wrong animation')
          assert.equal(row.durationMs, 1200, `skeleton duration ${row.durationMs}ms`)
          assert.equal(row.iterations, 3, `skeleton must run a finite 3 iterations, saw ${row.iterations}`)
          assert.ok(Number.isFinite(row.activeDurationMs) && row.activeDurationMs > 0,
            'skeleton must have a finite active duration')
        }
        const skeletonSummary = summarizeWindow(await skeletonSampled, baseline)
        await page.evaluate(() => window.__scrollStop())
        reportScenario({ scenario: 'skeleton-pulse-cadence', ...skeletonSummary })
        assertSmoothAtDisplay(skeletonSummary, baseline, 'skeleton pulse')
        await sleep(4200)
        const finished = await page.evaluate(() => {
          const spans = [...document.querySelectorAll('.data-skeleton span')]
          return {
            running: spans.filter((span) => span.getAnimations().some((animation) => animation.playState === 'running')).length,
            total: spans.length,
          }
        })
        assert.equal(finished.running, 0, `${finished.running} of ${finished.total} skeleton rows still running`)
        logGate.release()
        await page.waitForFunction(() => Boolean(document.querySelector('.log-list')), WAIT_OPTIONS)
        await page.evaluate(() => {
          window.__perf.reset()
          window.__scrollStart()
        })
        const rowSampled = page.evaluate((ms) => window.__perf.sample(ms), 700)
        mockApi.broadcast('log:admin', { id: 'performance-live-row', fileId: 'admin', time: '2026-12-07T11:00:00Z', level: 'INFO', message: 'Real SSE row arrival' })
        await page.waitForFunction(() => Boolean(document.querySelector('.log-row.is-new')), WAIT_OPTIONS)
        const arrival = await page.evaluate(() => {
          const row = document.querySelector('.log-row.is-new')
          const animation = row.getAnimations()[0]
          const timing = animation?.effect?.getComputedTiming()
          return {
            name: animation?.animationName ?? null,
            durationMs: timing?.duration ?? null,
            iterations: timing?.iterations ?? null,
            activeDurationMs: timing?.activeDuration ?? null,
          }
        })
        assert.equal(arrival.name, 'demo-row-in', 'row arrival uses the wrong animation')
        assert.equal(arrival.durationMs, 220, `row arrival duration ${arrival.durationMs}ms`)
        assert.equal(arrival.iterations, 1, `row arrival must run once, saw ${arrival.iterations}`)
        assert.ok(Number.isFinite(arrival.activeDurationMs), 'row arrival must be finite')
        const rowSummary = summarizeWindow(await rowSampled, baseline)
        await page.evaluate(() => window.__scrollStop())
        reportScenario({ scenario: 'row-arrival-cadence', ...rowSummary })
        assertSmoothAtDisplay(rowSummary, baseline, 'row arrival')
        await page.waitForFunction(() => !document.querySelector('.log-row.is-new'), WAIT_OPTIONS)
        reportScenario({
          scenario: 'finite-animations',
          sampleMs: null,
          refreshBaselineMedianMs: baseline.median !== null ? +baseline.median.toFixed(3) : null,
          refreshBaselineHz: baseline.hz !== null ? +baseline.hz.toFixed(2) : null,
          estimatedRefreshHz: null,
          rafEffectiveFps: null,
          medianFrameIntervalMs: null,
          p95FrameIntervalMs: null,
          maxFrameIntervalMs: null,
          droppedFrames: null,
          droppedFrameRatio: null,
          totalRafCallbacks: null,
          distinctFrames: null,
          canvasDraws: null,
          drawFrames: null,
          drawsPerFrameMax: null,
          canvasDrawRateHz: null,
          drawCostP50Ms: null,
          drawCostP95Ms: null,
          drawCostMaxMs: null,
          frameTaskCostP95Ms: null,
          longTaskCount: null,
          longTaskDurationsMs: null,
          longTaskSupported: null,
          twoDrawFrames: null,
          threePlusDrawFrames: null,
          zeroDrawFrames: null,
          drawsPerCallbackMax: null,
          drawingCallbacks: null,
          callbacksPerFrameMax: null,
          transitionEvents: null,
          transitionKinds: null,
          extra: {
            skeletonRows: skeleton.length, skeletonDurationMs: 1200,
            skeletonIterations: 3, rowDurationMs: 220, rowIterations: 1,
          },
        })
      } finally {
        await context.close().catch(() => {})
      }
    })

    /* ================================================================ */
    /* 9. prefers-reduced-motion: reduce                                */
    /* ================================================================ */
    test('S11 reduced motion removes the canvas loop, smoothing and spatial effects', async () => {
      const { context, page } = await openPage(SCROLL_VIEWPORT, true)
      try {
        await gotoRoute(page, 'status')
        await waitForAmbientField(page)
        await sleep(600)
        const reduced = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
        assert.ok(reduced, 'reduced-motion emulation did not apply')
        const before = await page.evaluate(() => window.__perf.drawCount())
        await sleep(900)
        const after = await page.evaluate(() => window.__perf.drawCount())
        assert.equal(after, before,
          `reduced motion still ran a canvas loop (${before} -> ${after} draws with no input)`)
        assert.ok(before >= 1, 'the static scene was never drawn; content would be invisible')
        // Move the pointer over the hero action so any surviving hover effect
        // would be observable (spatial ::before/::after, transform, transitions).
        const heroBox = await page.$eval('.hero-action', (element) => {
          const rect = element.getBoundingClientRect()
          return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
        })
        await page.mouse.move(heroBox.x - 120, heroBox.y - 60)
        await page.mouse.move(heroBox.x, heroBox.y)
        await sleep(250)
        const state = await page.evaluate(() => {
          const hero = document.querySelector('.hero-action')
          const heroStyle = getComputedStyle(hero)
          const rect = hero.getBoundingClientRect()
          const pseudo = (selector) => {
            const computed = getComputedStyle(hero, selector)
            return {
              display: computed.display,
              transform: computed.transform,
              transitionProperty: computed.transitionProperty,
            }
          }
          return {
            heroRect: { width: rect.width, height: rect.height, top: rect.top },
            hero: {
              opacity: heroStyle.opacity,
              visibility: heroStyle.visibility,
              display: heroStyle.display,
              color: heroStyle.color,
              backgroundColor: heroStyle.backgroundColor,
              transform: heroStyle.transform,
              transitionProperty: heroStyle.transitionProperty,
              label: hero.textContent.trim(),
            },
            before: pseudo('::before'),
            after: pseudo('::after'),
            heading: document.querySelector('#status-title')?.textContent?.trim() ?? '',
            serviceItems: document.querySelectorAll('.service-item').length,
            lenisClass: document.documentElement.className,
            motionToggleDisabled: Boolean(document.querySelector('.motion-toggle')?.disabled),
            heroAnimations: hero.getAnimations().length,
          }
        })
        for (const [key, pseudo] of [['::before', state.before], ['::after', state.after]]) {
          assert.equal(pseudo.display, 'none', `reduced motion left ${key} rendered`)
          assert.ok(pseudo.transform === 'none', `reduced motion left a spatial transform on ${key}: ${pseudo.transform}`)
        }
        // The button's own spatial bits must be gone too: no transform, and the
        // transition list must be colours only (never transform).
        assert.equal(state.hero.transform, 'none', `reduced motion left a transform on the button: ${state.hero.transform}`)
        assert.ok(!state.hero.transitionProperty.includes('transform'),
          `reduced motion left a transform transition on the button: ${state.hero.transitionProperty}`)
        assert.equal(state.heroAnimations, 0,
          `reduced motion still runs ${state.heroAnimations} animation(s) on the hovered hero action`)
        assert.equal(state.hero.visibility, 'visible', 'hero action hidden under reduced motion')
        assert.equal(state.hero.opacity, '1', `hero action opacity ${state.hero.opacity} under reduced motion`)
        assert.ok(state.heroRect.width > 40 && state.heroRect.height > 20, 'hero action collapsed under reduced motion')
        assert.ok(state.hero.label.length > 0, 'hero action label missing under reduced motion')
        assert.ok(state.heading.length > 0, 'page heading missing under reduced motion')
        assert.ok(state.serviceItems > 0, 'service rail missing under reduced motion')
        assert.ok(!/lenis/.test(state.lenisClass), `Lenis still active under reduced motion: "${state.lenisClass}"`)
        assert.equal(state.motionToggleDisabled, true, 'motion toggle should be disabled under reduced motion')
        // Scroll must be native: an instant jump, not an interpolated ramp.
        const native = await page.evaluate(() => new Promise((resolve) => {
          const positions = []
          window.scrollTo(0, 0)
          let count = 0
          const step = () => {
            positions.push(window.scrollY)
            count += 1
            if (count < 40) requestAnimationFrame(step)
            else resolve({ positions, distinct: new Set(positions.map((value) => value.toFixed(1))).size })
          }
          requestAnimationFrame(step)
          setTimeout(() => window.scrollBy(0, 200), 16)
        }))
        assert.ok(native.positions.at(-1) > 50, 'page did not scroll under reduced motion')
        assert.ok(native.distinct <= 3,
          `reduced motion smoothed the scroll into ${native.distinct} distinct positions`)
        reportScenario({
          scenario: 'reduced-motion',
          sampleMs: null,
          refreshBaselineMedianMs: baseline.median !== null ? +baseline.median.toFixed(3) : null,
          refreshBaselineHz: baseline.hz !== null ? +baseline.hz.toFixed(2) : null,
          estimatedRefreshHz: null,
          rafEffectiveFps: null,
          medianFrameIntervalMs: null,
          p95FrameIntervalMs: null,
          maxFrameIntervalMs: null,
          droppedFrames: null,
          droppedFrameRatio: null,
          totalRafCallbacks: null,
          distinctFrames: null,
          canvasDraws: after,
          drawFrames: null,
          drawsPerFrameMax: null,
          canvasDrawRateHz: null,
          drawCostP50Ms: null,
          drawCostP95Ms: null,
          drawCostMaxMs: null,
          frameTaskCostP95Ms: null,
          longTaskCount: null,
          longTaskDurationsMs: null,
          longTaskSupported: null,
          twoDrawFrames: null,
          threePlusDrawFrames: null,
          zeroDrawFrames: null,
          drawsPerCallbackMax: null,
          drawingCallbacks: null,
          callbacksPerFrameMax: null,
          transitionEvents: null,
          transitionKinds: null,
          extra: {
            reduced: true,
            canvasDrawsDuringQuietWindow: after,
            lenisClass: state.lenisClass,
            heroBefore: state.before,
            heroAfter: state.after,
            heroVisibility: state.hero,
            serviceItems: state.serviceItems,
            nativeScrollDistinctPositions: native.distinct,
            nativeScrollFinalY: native.positions.at(-1) ?? null,
          },
        })
      } finally {
        await context.close().catch(() => {})
      }
    })

    /* ---- page health across every scenario ---- */
    test('Z no page errors, console errors or external requests were emitted', async () => {
      const noise = consoleErrors.filter((text) => !/favicon/i.test(text))
      assert.equal(pageErrors.length, 0, `page errors: ${pageErrors.join(' | ')}`)
      assert.equal(noise.length, 0, `console errors: ${noise.join(' | ')}`)
      assert.deepEqual(externalRequests, [], `external browser requests: ${externalRequests.join(' | ')}`)
    })

    await runChecks()
  } finally {
    await browser?.close().catch(() => {})
    for (const stream of mockApi.streams) stream.end()
    await new Promise((resolve) => server.close(() => resolve()))
  }
}

await main()