/* Real production frontend + real dashboard server + isolated synthetic stores.
   No mock API, real WhatsApp, private project data, or external network. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import puppeteer from 'puppeteer-core'
import { isAllowedRequestUrl } from './helpers/requestOrigin.mjs'

// page.evaluate below runs only fixed test-authored DOM functions against the
// synthetic loopback app. No page text, token, or untrusted string is evaluated.
const require = createRequire(import.meta.url)
const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const freePort = require('./helpers/freePort')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brainige-fullstack-'))
const TOKEN = 'synthetic-fullstack-token'
const originalCwd = process.cwd()
let db
let dashboardServer
let browser
let checks = 0
const consoleErrors = []
const pageErrors = []
const externalRequests = []
function check(name, value) {
    assert.equal(value, true, name)
    checks++
    console.log(`ok ${checks} - ${name}`)
}
function resolveChrome() {
    if (process.env.PUPPETEER_EXECUTABLE_PATH) return process.env.PUPPETEER_EXECUTABLE_PATH
    const candidates = []
    candidates.push('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe')
    const found = candidates.find(candidate => candidate && fs.existsSync(candidate))
    if (!found) throw new Error('No local Chrome executable found')
    return found
}
async function main() {
    process.chdir(root)
    const config = require(path.join(projectRoot, 'src/config'))
    const state = require(path.join(projectRoot, 'src/state'))
    db = require(path.join(projectRoot, 'src/db'))
    const admin = require(path.join(projectRoot, 'src/admin'))
    const logging = require(path.join(projectRoot, 'src/logging'))
    const security = require(path.join(projectRoot, 'src/security'))
    const dashboard = require(path.join(projectRoot, 'src/dashboard'))
    const knowledge = require(path.join(projectRoot, 'src/knowledge'))
    knowledge.init({ notifyAdmin: () => { }, notifyAdminBatched: () => { } })
    admin.init({
        knowledgeDB: db.knowledgeDB, convoDB: db.convoDB, reviewDB: db.reviewDB,
        reviewNext: db.reviewNext, reviewQueueCount: db.reviewQueueCount, reviewDelete: db.reviewDelete,
        learn: knowledge.learn, commitKnowledge: knowledge.commitKnowledge,
        buildDigestText: () => 'Synthetic fullstack digest', saveKnowledgeJSON: knowledge.saveKnowledgeJSON,
        refreshKnowledgeCache: knowledge.refreshKnowledgeCache,
        refreshKnowledgeCacheEmbeddings: knowledge.refreshKnowledgeCacheEmbeddings,
        isGarbage: knowledge.isGarbage, isFiller: knowledge.isFiller,
        hasMinimumMeaningfulContent: knowledge.hasMinimumMeaningfulContent
    })
    state.knowledgeCache = []
    state.persistentMemory = {}
    state.settings.learning = false
    db.convoDB.prepare('INSERT INTO conversations(user,message,direction,timestamp) VALUES(?,?,?,?)').run('1234567890@c.us', 'Synthetic fullstack DM', 'in', 1000)
    logging.logIncoming('1234567890@c.us', 'Synthetic fullstack DM', null, null, null)
    logging.logError('fullstack', 'Synthetic fullstack log', null, { quiet: true })
    security.appendLinkLedger(security.buildLinkEntry('https://fullstack.invalid', '1234', 'Synthetic', 'dm', '', 'safe'))
    const reviewId = db.reviewAdd('Synthetic fullstack review', 'Synthetic approved answer', 'test').id
    const port = await freePort()
    dashboardServer = dashboard.init({
        getToken: () => TOKEN, getPort: () => port, logError: logging.logError,
        distDir: path.join(projectRoot, 'src/dashboard/dist'), graceMs: 100,
        deps: {
            paths: config.PATHS, state,
            collectStats: admin.collectStats, collectContexts: admin.collectContexts, collectHandoffs: admin.collectHandoffs,
            executeDashboardCommand: admin.executeDashboardCommand, approveRowById: admin.approveRowById,
            rejectRowById: admin.rejectRowById, reviewDelete: db.reviewDelete, reviewQueueCount: db.reviewQueueCount,
            buildDigestText: () => 'Synthetic fullstack digest', topMisses: require(path.join(projectRoot, 'src/misses')).topMisses,
            logAdminActivity: logging.logAdminActivity
        }
    })
    const started = await dashboardServer.start()
    const origin = `http://127.0.0.1:${started.port}`
    browser = await puppeteer.launch({ executablePath: resolveChrome(), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] })
    const page = await browser.newPage()
    await page.setViewport({ width: 1920, height: 1080 })
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
    page.on('pageerror', error => pageErrors.push(String(error)))
    await page.setRequestInterception(true)
    page.on('request', request => {
        const url = request.url()
        if (/(^|\/)favicon\.ico$/.test(new URL(url).pathname)) { request.respond({ status: 204, body: '' }); return }
        if (isAllowedRequestUrl(url, origin)) { request.continue(); return }
        externalRequests.push(url)
        request.abort()
    })

    await page.goto(`${origin}/#/status`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.login-form')
    check('public production app shows login without private navigation', await page.$('.app-shell') === null)
    await page.type('#dashboard-token', TOKEN)
    await page.click('.login-form button[type="submit"]')
    await page.waitForSelector('.service-rail')
    const status = await page.$eval('.status-page', node => node.textContent)
    check('real server stats and digest render in production Status', status.includes('Synthetic fullstack digest') && status.includes('1 pending'))
    const tokenStoredLocally = await page.evaluate(secret => Object.values(window.localStorage).some(value => String(value).includes(secret)), TOKEN)
    check('token is absent from URL and localStorage', !page.url().includes(TOKEN) && !tokenStoredLocally)

    await page.goto(`${origin}/#/messages`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.conversation-list button')
    await page.click('.conversation-list button')
    await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Synthetic fullstack DM'))
    await page.waitForFunction(() => document.querySelector('.connection-badge strong')?.textContent === 'Live')
    logging.logIncoming('1234567890@c.us', 'Synthetic real SSE arrival', null, null, null)
    await page.waitForFunction(() => document.querySelector('.message-history')?.textContent.includes('Synthetic real SSE arrival'))
    check('real writer reaches Messages through the real SSE stream', true)

    await page.goto(`${origin}/#/review`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.review-entry .review-select input')
    await page.click('.review-entry .review-select input')
    await page.click('.review-batch-actions .button--primary')
    await page.waitForSelector('.demo-confirm[open]')
    await page.click('.demo-confirm-actions .button--primary')
    await page.waitForFunction(id => document.querySelector('.review-result')?.textContent.includes(`#${id} approved`), { timeout: 8000 }, reviewId)
    const knowledgeRow = db.knowledgeDB.prepare('SELECT message, reply FROM knowledge WHERE message = ?').get('synthetic fullstack review')
    const diskKnowledge = JSON.parse(fs.readFileSync(config.PATHS.KNOWLEDGE, 'utf8'))
    const cacheHasEntry = state.knowledgeCache.some(row => row.message === 'synthetic fullstack review' && row.reply === 'Synthetic approved answer')
    const diskHasEntry = diskKnowledge.entries.some(row => row.message === 'synthetic fullstack review' && row.reply === 'Synthetic approved answer')
    check('production Review approval writes real DB, JSON, cache, and removes pending', db.reviewQueueCount() === 0 && !!knowledgeRow && cacheHasEntry && diskHasEntry)

    await page.goto(`${origin}/#/console`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.log-list .log-row')
    const consoleText = await page.$eval('.console-page', node => node.textContent)
    check('real log and VT stores render in Console', consoleText.includes('Synthetic fullstack log') && consoleText.includes('https://fullstack.invalid'))

    await page.goto(`${origin}/#/admin`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('#admin-command-learning-on-title')
    await page.evaluate(() => {
        const title = document.querySelector('#admin-command-learning-on-title')
        const details = title.closest('.admin-command-row').querySelector('details')
        if (!details.open) details.querySelector('summary').click()
    })
    await page.waitForFunction(() => {
        const title = document.querySelector('#admin-command-learning-on-title')
        return title.closest('.admin-command-row').querySelector('details').open
    })
    await page.evaluate(() => {
        const title = document.querySelector('#admin-command-learning-on-title')
        title.closest('.admin-command-row').querySelector('button[type="submit"]').click()
    })
    await page.waitForFunction(() => document.querySelector('.admin-reply')?.textContent.includes('Learning enabled'))
    check('production Admin command changes real shared settings', state.settings.learning === true)
    check('real dashboard actions carry the audit prefix', fs.readFileSync(config.PATHS.LOG_ADMIN, 'utf8').includes('[DASHBOARD] !learning on'))
    check('no external requests or browser runtime errors', externalRequests.length === 0 && consoleErrors.length === 0 && pageErrors.length === 0)
    console.log(`\n${checks} full-stack browser checks passed.`)
}
try {
    await main()
} catch (error) {
    console.error(error)
    process.exitCode = 1
} finally {
    if (browser) { try { await browser.close() } catch { } }
    if (dashboardServer) { try { await dashboardServer.stop() } catch { } }
    if (db) { try { db.closeAllDatabases() } catch { } }
    try { process.chdir(originalCwd) } catch { }
    fs.rmSync(root, { recursive: true, force: true })
}
