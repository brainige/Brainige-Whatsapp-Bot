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
import puppeteer from 'puppeteer'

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
  if (!existsSync(root)) {
    throw new Error(`Dashboard build not found at ${root}. Run "npm run build:dashboard" first.`)
  }
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { allow: 'GET, HEAD' })
        response.end()
        return
      }
      const requestUrl = new URL(request.url, 'http://127.0.0.1')
      const resolved = path.resolve(root, `.${decodeURIComponent(requestUrl.pathname)}`)
      if (resolved !== root && !resolved.startsWith(root + path.sep)) {
        response.writeHead(403)
        response.end()
        return
      }
      let filePath = resolved
      let info = await stat(filePath).catch(() => null)
      if (!info) {
        response.writeHead(404)
        response.end()
        return
      }
      if (info.isDirectory()) {
        filePath = path.join(filePath, 'index.html')
        info = await stat(filePath).catch(() => null)
        if (!info) {
          response.writeHead(404)
          response.end()
          return
        }
      }
      const body = await readFile(filePath)
      response.writeHead(200, {
        'content-type': CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
        'content-length': body.length,
        'cache-control': 'no-store',
      })
      response.end(request.method === 'HEAD' ? undefined : body)
    } catch (error) {
      response.writeHead(500)
      response.end(String(error?.message ?? error))
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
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
  const candidates = []
  if (process.env.PUPPETEER_EXECUTABLE_PATH) candidates.push(process.env.PUPPETEER_EXECUTABLE_PATH)
  try {
    candidates.push(puppeteer.executablePath())
  } catch { /* cache not configured; fall through to the explicit search */ }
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
      failures.push({ name, message: error?.message ?? String(error) })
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
      if (url.startsWith(origin) || url.startsWith('about:') || url.startsWith('data:')) {
        request.continue()
        return
      }
      request.abort()
    })).then(() => page)
  })
}

async function gotoDemoRoute(page, origin, route) {
  await page.goto(`${origin}/#/${route}`, { waitUntil: 'networkidle0' })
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
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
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
  assert.equal(title, 'Preview Clean knowledge?')
  const note = await page.$eval('.demo-confirm-note', (node) => node.textContent)
  assert.match(note, /Preview only/)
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

test('Confirm still previews the command and closes the dialog cleanly', async () => {
  const confirm = await page.$('.demo-confirm-actions button.button--danger')
  assert.ok(confirm, 'the danger-tone Confirm button should exist')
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
  assert.match(announcement ?? '', /Demo preview \d+ created for Clean knowledge\. No command ran and the bot is unchanged\./)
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

  await gotoDemoRoute(page, origin, 'console')
  await page.select('.preview-state-field select', 'loading')
  await page.waitForSelector('.tail-actions .button:disabled .icon', WAIT_OPTIONS)
  await page.hover('.tail-actions .button:disabled')
  const icon = await page.$eval('.tail-actions .button:disabled .icon', (node) => ({
    transform: getComputedStyle(node).transform,
    duration: getComputedStyle(node).transitionDuration,
  }))
  assert.equal(icon.transform, 'none', 'disabled control icon moved on hover')
  assert.equal(icon.duration, '0s', 'disabled control icon kept an enabled transition')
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
    return list?.getAttribute('aria-label') === 'Local model sample message routes'
      && list.querySelectorAll('li').length === 2
  }, WAIT_OPTIONS)
  const selected = await page.$eval('.route-node-layer ul', (list) => ({
    label: list.getAttribute('aria-label'),
    routes: Array.from(list.querySelectorAll('li')).map((item) => item.textContent),
  }))
  assert.equal(selected.label, 'Local model sample message routes')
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

test("Review's Restore six samples button has a visible underline", async () => {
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
  assert.equal(link.label, 'Restore six samples')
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
/* Clean runtime                                                      */
/* ------------------------------------------------------------------ */

test('the demo pages run without uncaught errors or console errors', async () => {
  assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join(' | ')}`)
  assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join(' | ')}`)
})

/* ------------------------------------------------------------------ */
/* Main                                                               */
/* ------------------------------------------------------------------ */

async function main() {
  const executablePath = resolveChromeExecutable()
  if (!executablePath) {
    throw new Error('No Chrome/Chromium executable found for puppeteer. Set PUPPETEER_EXECUTABLE_PATH or install Chrome.')
  }
  const { server, port } = await startStaticServer(distDir)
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
    await new Promise((resolve) => server.close(() => resolve()))
  }
}

await main()