"use strict"
/* test/sendguard_test.js — send-pacing + notification checks.
   Covers:
   - jittered minimum gap between sends; hourly cap → queue; the queue drains
     when the window slides; stale-drop + reporting; identical-text
     suppression per chat (a different chat / different text still passes)
   - low-priority notices coalesce into one summary per category; immediate
     notices unchanged; a failed batch flush retries on the next flush;
     trusted/cached-SAFE link checks are SILENT (ledger only); fresh UNSAFE +
     cached UNSAFE notify IMMEDIATELY; fresh-scan SAFE goes to the batch
   - duplicate questions never create a second review row
   - the botSentIds TTL sweeper works
   - digest guard counters + the handler routes replies through the guard with
     counters firing only when the reply really goes out
   Stubs isolate WhatsApp. Project files snapshotted + restored. */

const path = require("path")
const fs = require("fs-extra")

const mod = require("module")
const origResolve = mod._resolveFilename
mod._resolveFilename = function (request, ...args) {
    if (request === "whatsapp-web.js") return path.join(__dirname, "stubs", "whatsapp-web.js")
    if (request === "qrcode-terminal") return path.join(__dirname, "stubs", "qrcode-terminal.js")
    if (request === "@xenova/transformers") return path.join(__dirname, "stubs", "transformers.js")
    return origResolve.call(this, request, ...args)
}

process.env.VT_API_KEY = "TESTH_FAKE_KEY"   // fake — the scan path is reachable; axios is patched so NO network ever happens
process.env.ADMIN = "smoketest_admin@c.us"

const TEST_USER = "0000000000@c.us"
const ADMIN_JID = "smoketest_admin@c.us"
const PROJ = path.join(__dirname, "..")
const sleep = ms => new Promise(r => setTimeout(r, ms))

let pass = 0, fail = 0
function check(name, cond) {
    if (cond) { pass++; console.log(`  ✅ ${name}`) }
    else { fail++; console.log(`  ❌ ${name}`) }
}

function snapshotFile(p) { try { return fs.readFileSync(p, "utf8") } catch { return null } }
function restoreFile(p, content) {
    try {
        if (content === null) { if (fs.existsSync(p)) fs.removeSync(p) }
        else fs.writeFileSync(p, content)
    } catch { }
}

async function main() {
    /* ── snapshots: the real project files must survive this test ── */
    const { PATHS } = require("../src/config")
    const snapSettings = snapshotFile(PATHS.SETTINGS)
    const snapSettingsBak = snapshotFile(PATHS.SETTINGS + ".bak")
    const snapMemory = snapshotFile(PATHS.MEMORY)
    const snapMemoryBak = snapshotFile(PATHS.MEMORY + ".bak")
    const snapKnowledge = snapshotFile(PATHS.KNOWLEDGE)
    const snapKnowledgeBak = snapshotFile(PATHS.KNOWLEDGE + ".bak")
    const snapCache = snapshotFile(PATHS.EMBED_CACHE)
    const snapProcessedIds = snapshotFile(PATHS.PROCESSED_IDS)
    const snapLinks = snapshotFile(PATHS.LINKS_LEDGER)

    const state = require("../src/state")
    const sendGuard = require("../src/sendGuard")
    const notify = require("../src/notify")
    const digest = require("../src/digest")
    const security = require("../src/security")
    security.vtInitForTests({ minIntervalMs: 1 })   // VT calls are strictly spaced in production — keep the suite fast
    const knowledge = require("../src/knowledge")
    knowledge.init({ notifyAdmin: () => { }, notifyAdminBatched: () => { } })
    const { knowledgeDB, reviewDB, convoDB } = require("../src/db")
    let snapNotifications = null
    try {
        snapNotifications = convoDB.prepare("SELECT id, category, text, ts FROM notification_queue").all()
        // Exact delivery-count checks need a controlled empty starting queue.
        // The existing cleanup deletes test rows and restores this snapshot.
        convoDB.prepare("DELETE FROM notification_queue").run()
    } catch { }
    const handler = require("../src/handler")
    const tracking = require("../src/tracking")

    // deterministic fake semantic layer (same as the other suites)
    const ALPHA = 0.85
    const BETA = Math.sqrt(1 - ALPHA * ALPHA)
    const SHARED = new Float32Array(384).fill(ALPHA / Math.sqrt(384))
    state.embedPipeline = async (txt) => {
        const s = String(txt)
        const h = new Float32Array(384)
        let x = 0
        for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) % 1000003
        for (let i = 0; i < 384; i++) { x = (x * 1103515245 + 12345) % 2147483648; h[i] = ((x / 2147483648) * 2) - 1 }
        let mag = 0
        for (let i = 0; i < 384; i++) mag += h[i] * h[i]
        mag = Math.sqrt(mag)
        const out = new Float32Array(384)
        for (let i = 0; i < 384; i++) out[i] = SHARED[i] + BETA * (h[i] / mag)
        return { data: out }
    }
    state.embedReady = true
    state.settings.learning = true
    state.llmAvailable = false
    state.selfChatId = ADMIN_JID

    // capture the guard's drop events (overrides handler's wiring for this suite)
    const dropEvents = []
    sendGuard.initDropLogger(e => dropEvents.push(e))

    /* ═══════════ #5: pacing — jittered minimum gap between sends ═══════════ */
    console.log("\n── #5: pacing — jittered minimum gap between sends ──")
    sendGuard._resetForTests()
    sendGuard.init({ gapMinMs: 60, gapMaxMs: 80, hourlyCap: 100, capWindowMs: 60000, queueMaxAgeMs: 60000, identicalHourCap: 100 })
    const sentAt = []
    for (let i = 0; i < 3; i++) sendGuard.guardCustomerReply(TEST_USER, `pacing reply ${i}`, async () => { sentAt.push(Date.now()) })
    await sleep(300)
    check("3 replies all sent", sentAt.length === 3)
    check("gap between consecutive sends ≥ the minimum (60ms)", sentAt.length === 3 && (sentAt[1] - sentAt[0]) >= 55 && (sentAt[2] - sentAt[1]) >= 55)
    check("nothing left in the queue", sendGuard.pendingCount() === 0)

    /* ═══════════ #5: hourly cap → queue → drain ═══════════ */
    console.log("\n── #5: hourly cap → queue → drain ──")
    sendGuard._resetForTests()
    sendGuard.init({ gapMinMs: 1, gapMaxMs: 2, hourlyCap: 2, capWindowMs: 300, queueMaxAgeMs: 60000, identicalHourCap: 100 })
    let sent2 = 0
    for (let i = 0; i < 4; i++) sendGuard.guardCustomerReply(TEST_USER, `cap reply ${i}`, async () => { sent2++ })
    await sleep(80)
    check("cap holds: only 2 of 4 sent", sent2 === 2)
    check("2 replies waiting in the queue", sendGuard.pendingCount() === 2)
    await sleep(320)   // the 300ms cap window slides
    await sendGuard.pump()
    await sleep(60)
    check("queue drains once the window slides", sent2 === 4 && sendGuard.pendingCount() === 0)

    /* ═══════════ #5: authorization is rechecked at the final send boundary ═══════════ */
    console.log("\n── #5: final authorization recheck ──")
    sendGuard._resetForTests()
    sendGuard.init({ gapMinMs: 1, gapMaxMs: 2, hourlyCap: 1, capWindowMs: 200, queueMaxAgeMs: 60000, identicalHourCap: 100 })
    dropEvents.length = 0
    let allowedToSend = true
    let revokedRuns = 0
    sendGuard.guardCustomerReply(TEST_USER, "fill cap before revocation TESTH", async () => { })
    await sleep(30)
    sendGuard.guardCustomerReply(TEST_USER, "revoke this send TESTH", async () => { revokedRuns++ }, () => allowedToSend)
    allowedToSend = false
    await sleep(220)
    await sendGuard.pump()
    check("a reply revoked while queued never runs", revokedRuns === 0)
    check("an authorization-revoked drop is reported", dropEvents.some(e => e.reason === "authorization_revoked"))

    /* ═══════════ #5: stale-drop — queued too long → dropped, never silent ═══════════ */
    console.log("\n── #5: stale-drop (owner choice: drop after the queue age limit) ──")
    sendGuard._resetForTests()
    sendGuard.init({ gapMinMs: 1, gapMaxMs: 2, hourlyCap: 1, capWindowMs: 60000, queueMaxAgeMs: 80, identicalHourCap: 100 })
    dropEvents.length = 0
    let sent3 = 0
    for (let i = 0; i < 3; i++) sendGuard.guardCustomerReply(TEST_USER, `stale reply ${i}`, async () => { sent3++ })
    await sleep(30)
    check("cap 1: only the first reply sent", sent3 === 1)
    await sleep(120)   // the queued replies are now older than queueMaxAgeMs
    await sendGuard.pump()
    check("stale replies dropped, not sent", sent3 === 1 && sendGuard.pendingCount() === 0)
    check("every drop is reported (digest + admin notice are wired off this)", dropEvents.filter(e => e.reason === "queue_stale_drop").length === 2)

    /* ═══════════ #5: identical-text suppression ═══════════ */
    console.log("\n── #5: identical-text suppression ──")
    sendGuard._resetForTests()
    sendGuard.init({ gapMinMs: 1, gapMaxMs: 2, hourlyCap: 100, capWindowMs: 60000, queueMaxAgeMs: 60000, identicalHourCap: 2 })
    dropEvents.length = 0
    let sentIdentical = 0
    const run = async () => { sentIdentical++ }
    sendGuard.guardCustomerReply(TEST_USER, "same canned reply", run)
    sendGuard.guardCustomerReply(TEST_USER, "same canned reply", run)
    await sleep(40)
    const r3 = sendGuard.guardCustomerReply(TEST_USER, "same canned reply", run)
    check("first two identical replies sent", sentIdentical === 2)
    check("third identical reply suppressed", r3.reason === "identical_suppressed" && sentIdentical === 2)
    check("suppression is reported", dropEvents.some(e => e.reason === "identical_suppressed"))
    sendGuard.guardCustomerReply(TEST_USER, "a different reply", run)
    await sleep(40)
    check("a different text still goes through", sentIdentical === 3)
    sendGuard.guardCustomerReply("other@user", "same canned reply", run)
    await sleep(40)
    check("the same text to a DIFFERENT chat still goes through", sentIdentical === 4)

    /* ═══════════ digest counters for guard drops ═══════════ */
    console.log("\n── digest: guard counters ──")
    const dsBefore = JSON.parse(JSON.stringify(state.settings.digestState || {}))
    digest.bumpDigestSendGuard("rateDropped")
    digest.bumpDigestSendGuard("identicalSuppressed")
    check("rateDropped counter incremented", (state.settings.digestState.totals.rateDropped || 0) === ((dsBefore.totals && dsBefore.totals.rateDropped) || 0) + 1)
    check("identicalSuppressed counter incremented", (state.settings.digestState.totals.identicalSuppressed || 0) === ((dsBefore.totals && dsBefore.totals.identicalSuppressed) || 0) + 1)
    check("digest text shows the Guarded (H) line", digest.buildDigestText().includes("Guarded (H)"))
    state.settings.digestState = dsBefore   // restore in-memory counters (the file is restored at cleanup)

    /* ═══════════ #12: notification batching ═══════════ */
    console.log("\n── #12: notification batching ──")
    const notices = []
    state.adminClient = { getChatById: async () => ({ sendMessage: async (t) => { notices.push(t); return {} } }) }
    notify.notifyAdminBatched("Media batch TESTH", "media from 111")
    notify.notifyAdminBatched("Media batch TESTH", "media from 222")
    notify.notifyAdminBatched("Media batch TESTH", "media from 333")
    await sleep(30)
    check("3 batched notices → ZERO immediate messages", notices.length === 0)
    await notify.flushPending()
    check("flush coalesces into ONE summary for this category", notices.filter(n => n.includes("Media batch TESTH")).length === 1)
    const mediaSummary = notices.find(n => n.includes("Media batch TESTH"))
    check("summary includes all 3 synthetic media lines", !!mediaSummary &&
        mediaSummary.includes("media from 111") && mediaSummary.includes("media from 222") && mediaSummary.includes("media from 333"))
    const immediateNoticesBefore = notices.length
    await notify.notifyAdmin("immediate safety notice TESTH")
    check("immediate notices still go out at once", notices.length === immediateNoticesBefore + 1 && notices[notices.length - 1].includes("immediate safety notice"))
    // a FAILED batch flush keeps its lines for the next attempt
    const failedFlushNoticesBefore = notices.length
    state.adminClient = { getChatById: () => { throw new Error("sync setup failure") } }   // synchronous setup failure
    notify.notifyAdminBatched("Retry cat", "line that will fail first")
    await notify.flushPending()
    check("failed flush keeps the lines (nothing lost)", notices.length === failedFlushNoticesBefore)
    state.adminClient = { getChatById: async () => ({ sendMessage: async (t) => { notices.push(t); return {} } }) }
    await notify.flushPending()
    check("kept lines go out on the next flush", notices.some(n => n.includes("Retry cat")))

    /* ═══════════ P1 F-09: durable, truthful notification delivery ═══════════ */
    console.log("\n── durable notification delivery and summaries ──")
    const pendingNotificationTotal = () => typeof notify.pendingNotificationCount === "function" ? notify.pendingNotificationCount() : -1
    state.adminClient = { getChatById: async () => ({ sendMessage: async () => { throw new Error("async admin send rejection") } }) }
    const beforeAsyncImmediate = pendingNotificationTotal()
    const asyncImmediateResult = await notify.notifyAdmin("TESTH async immediate failure")
    check("an asynchronous admin send rejection returns false", asyncImmediateResult === false)
    check("the rejected immediate alert is persisted for a later summary", pendingNotificationTotal() === beforeAsyncImmediate + 1)
    state.adminClient = { getChatById: async () => ({ sendMessage: async (t) => { notices.push(t); return {} } }) }
    await notify.flushPending()
    check("a later successful flush delivers and deletes the rejected alert",
        notices.some(n => n.includes("TESTH async immediate failure")) && pendingNotificationTotal() === beforeAsyncImmediate)

    state.adminClient = null
    const beforeOfflineAlert = pendingNotificationTotal()
    const noClientResult = await notify.notifyAdmin("TESTH offline admin alert")
    check("no client is never reported as delivered", noClientResult === false)
    check("a no-client alert is stored on disk, not silently dropped", pendingNotificationTotal() === beforeOfflineAlert + 1)
    delete require.cache[require.resolve("../src/notify")]
    const reloadedNotify = require("../src/notify")
    check("pending alerts survive a notification-module reload",
        typeof reloadedNotify.pendingNotificationCount === "function" && reloadedNotify.pendingNotificationCount() === beforeOfflineAlert + 1)
    state.adminClient = { getChatById: async () => ({ sendMessage: async (t) => { notices.push(t); return {} } }) }
    await reloadedNotify.flushPending()
    check("the offline alert is summarized after reconnect and removed from storage",
        notices.some(n => n.includes("TESTH offline admin alert")) && reloadedNotify.pendingNotificationCount() === beforeOfflineAlert)

    let releaseInFlightSend
    state.adminClient = {
        getChatById: async () => ({
            sendMessage: () => new Promise(resolve => { releaseInFlightSend = () => resolve({}) })
        })
    }
    const beforeInFlightAlert = reloadedNotify.pendingNotificationCount()
    const inFlightAlert = reloadedNotify.notifyAdmin("TESTH durable in-flight alert")
    const inFlightFlush = await reloadedNotify.flushPending({ waitForSends: true, timeoutMs: 10 })
    check("an in-flight alert stays durable without a duplicate summary",
        inFlightFlush.activeSends === 1 && inFlightFlush.pending === beforeInFlightAlert + 1 &&
        !notices.some(n => n.includes("📬 Safety alerts") && n.includes("TESTH durable in-flight alert")))
    releaseInFlightSend()
    check("a completed in-flight send is deleted from durable storage",
        await inFlightAlert === true && reloadedNotify.pendingNotificationCount() === beforeInFlightAlert)

    state.adminClient = { getChatById: async () => ({ sendMessage: async () => { throw new Error("async batch rejection") } }) }
    const beforeAsyncBatch = pendingNotificationTotal()
    notify.notifyAdminBatched("Async batch TESTH", "async batch line that fails first")
    await notify.flushPending()
    check("an asynchronously rejected batch remains pending", pendingNotificationTotal() === beforeAsyncBatch + 1)
    state.adminClient = { getChatById: async () => ({ sendMessage: async (t) => { notices.push(t); return {} } }) }
    await notify.flushPending()
    check("the retained batch is delivered and deleted on its next successful flush",
        notices.some(n => n.includes("Async batch TESTH")) && pendingNotificationTotal() === beforeAsyncBatch)

    const beforeBulkAlerts = pendingNotificationTotal()
    const bulkNoticesBefore = notices.length
    for (let i = 0; i < 55; i++) notify.notifyAdminBatched("Bounded queue TESTH", `bounded alert ${i}`)
    await notify.flushPending()
    check("a 50-row flush leaves only the 5 unread rows pending", pendingNotificationTotal() === beforeBulkAlerts + 5)
    await notify.flushPending()
    check("the second bounded flush delivers the remainder and clears storage",
        pendingNotificationTotal() === beforeBulkAlerts && notices.length >= bulkNoticesBefore + 2)

    /* ═══════════ #12: link-check notification routing ═══════════ */
    console.log("\n── #12: link-check notification routing ──")
    notices.length = 0
    const safeTrusted = await security.checkURL("https://www.youtube.com/watch?v=x", "testh", TEST_USER, null, "dm", "")
    check("trusted-SAFE: allowed, ZERO admin messages (owner choice — ledger only)", safeTrusted === true && notices.length === 0)
    check("trusted-SAFE: still recorded in the ledger with verdict safe",
        fs.readFileSync(PATHS.LINKS_LEDGER, "utf8").includes("youtube.com"))

    const axios = require("axios")
    const origPost = axios.post
    const origGet = axios.get
    axios.post = async () => ({ data: { data: { id: "testh" } } })
    axios.get = async () => ({ data: { data: { attributes: { status: "completed", stats: { malicious: 0, suspicious: 0 } } } } })
    const safeScan = await security.checkURL("https://testh-unknown.example.org/x", "testh", TEST_USER, null, "dm", "")
    check("fresh-scan SAFE: allowed, NOT notified immediately (goes to the batch)", safeScan === true && notices.length === 0)
    notify.flushPending()
    await sleep(30)
    check("fresh-scan SAFE appears in the batch summary", notices.some(n => n.includes("Safe link scans")))

    notices.length = 0
    axios.get = async () => ({ data: { data: { attributes: { status: "completed", stats: { malicious: 2, suspicious: 1 } } } } })
    const unsafeScan = await security.checkURL("https://testh-unknown2.example.org/y", "testh", TEST_USER, null, "dm", "")
    check("fresh UNSAFE: reply blocked (false)", unsafeScan === false)
    check("fresh UNSAFE: IMMEDIATE admin notification (never existed before)", notices.length === 1 && notices[0].includes("UNSAFE"))

    notices.length = 0
    state.urlCache.set("https://testh-unknown2.example.org/y", { safe: false, time: Date.now() })
    const unsafeCached = await security.checkURL("https://testh-unknown2.example.org/y", "testh", TEST_USER, null, "dm", "")
    check("cached UNSAFE: blocked + IMMEDIATE notification", unsafeCached === false && notices.length === 1 && notices[0].includes("UNSAFE"))

    const caseUpperURL = "https://testh-case.example.org/Good?x=A"
    const caseLowerURL = "https://testh-case.example.org/good?x=a"
    state.urlCache.set(caseLowerURL, { safe: true, time: Date.now() })
    let casePostCount = 0
    axios.post = async () => { casePostCount++; return { data: { data: { id: "testh-case" } } } }
    axios.get = async () => ({ data: { data: { attributes: { status: "completed", stats: { malicious: 1, suspicious: 0 } } } } })
    const caseDistinctVerdict = await security.checkURL(caseUpperURL, "testh", TEST_USER, null, "dm", "")
    check("a cached verdict for /good is never reused for the distinct /Good resource",
        casePostCount === 1 && caseDistinctVerdict === false)

    const hostUpperURL = "https://TESTH-HOST.example.org/Same"
    const hostLowerURL = "https://testh-host.example.org/Same"
    state.urlCache.set(hostLowerURL, { safe: false, time: Date.now() })
    casePostCount = 0
    const hostCaseVerdict = await security.checkURL(hostUpperURL, "testh", TEST_USER, null, "dm", "")
    check("hostname case still reuses the cached verdict without a new scan",
        casePostCount === 0 && hostCaseVerdict === false)
    axios.post = origPost
    axios.get = origGet

    /* ═══════════ review-queue duplicate suppression ═══════════ */
    console.log("\n── review-queue duplicate suppression ──")
    const reviewBefore = reviewDB.prepare("SELECT COUNT(*) c FROM pending").get().c
    const q1 = await knowledge.queueForReview("duplicate TESTH question", "first answer TESTH", "unit")
    const countAfter1 = reviewDB.prepare("SELECT COUNT(*) c FROM pending").get().c
    const q2 = await knowledge.queueForReview("duplicate TESTH question", "first answer TESTH", "unit")
    const countAfter2 = reviewDB.prepare("SELECT COUNT(*) c FROM pending").get().c
    check("first queue → exactly one new row", q1 === true && countAfter1 === reviewBefore + 1)
    check("same question again → NO second row, still handled", q2 === true && countAfter2 === countAfter1)

    /* ═══════════ L17/L3: botSentIds TTL sweeper ═══════════ */
    console.log("\n── L17/L3: botSentIds TTL sweeper ──")
    state.botSentIds.set("expired_testh", Date.now() - 1)
    state.botSentIds.set("fresh_testh", Date.now() + 999999)
    tracking.sweepBotSentTracking()
    check("expired bot-sent ID pruned", !state.botSentIds.has("expired_testh"))
    check("fresh bot-sent ID kept", state.botSentIds.has("fresh_testh"))
    state.botSentIds.delete("fresh_testh")

    /* ═══════════ #5 e2e: handler replies go through the guard ═══════════ */
    console.log("\n── #5 e2e: handler reply routed through the guard ──")
    sendGuard._resetForTests()
    sendGuard.init({ gapMinMs: 1, gapMaxMs: 2, hourlyCap: 100, capWindowMs: 60000, queueMaxAgeMs: 60000, identicalHourCap: 2 })
    const replies = []
    const quickBefore = state.settings.digestState.totals.quickReplies || 0
    const greetMsg = {
        id: { _serialized: "TESTH_GREETING_1" }, body: "hello there friend", fromMe: false, from: TEST_USER,
        hasMedia: false, type: "chat", hasQuotedMsg: false,
        reply: async (t) => { replies.push(t); return { id: { _serialized: "X" } } },
        getChat: async () => ({ name: null }), getQuotedMessage: async () => null
    }
    await handler.onMessage(greetMsg)
    await sleep(200)
    check("reply sent through the guard (with the owner-kept prefix)", replies.length === 1 && replies[0].startsWith("QUICK REPLY : "))
    check("digest counter bumped only when the reply really went out", (state.settings.digestState.totals.quickReplies || 0) === quickBefore + 1)

    console.log("\n── #5 e2e: owner handoff revokes a queued handler reply ──")
    sendGuard._resetForTests()
    sendGuard.init({ gapMinMs: 1, gapMaxMs: 2, hourlyCap: 1, capWindowMs: 200, queueMaxAgeMs: 60000, identicalHourCap: 100 })
    dropEvents.length = 0
    replies.length = 0
    state.convoMemory.delete(TEST_USER)
    state.handoffUntil.delete(TEST_USER)
    sendGuard.guardCustomerReply(TEST_USER, "fill cap before handoff TESTH", async () => { })
    await sleep(30)
    await handler.onMessage({
        id: { _serialized: "TESTH_GREETING_REVOKE" }, body: "hello there friend", fromMe: false, from: TEST_USER,
        hasMedia: false, type: "chat", hasQuotedMsg: false,
        reply: async (t) => { replies.push(t); return { id: { _serialized: "X" } } },
        getChat: async () => ({ name: null }), getQuotedMessage: async () => null
    })
    const queuedBeforeHandoff = sendGuard.pendingCount()
    require("../src/handoff").activateHandoff(TEST_USER)
    await sleep(220)
    await sendGuard.pump()
    await sleep(40)
    check("a queued handler reply is dropped after owner handoff",
        queuedBeforeHandoff === 1 && replies.length === 0 && dropEvents.some(e => e.reason === "authorization_revoked"))
    state.handoffUntil.delete(TEST_USER)

    sendGuard._resetForTests()
    sendGuard.init({ gapMinMs: 1, gapMaxMs: 2, hourlyCap: 1, capWindowMs: 60000, queueMaxAgeMs: 60000, identicalHourCap: 100 })
    sendGuard.guardCustomerReply(TEST_USER, "reply never sent TESTH", async () => { })
    sendGuard.guardCustomerReply(TEST_USER, "another reply never sent TESTH", async () => { })
    await sleep(30)
    const report = sendGuard.shutdownReport()
    check("shutdown reports queued-but-unsent replies", report !== null && report.includes("1 queued bot replies"))

    /* ═══════════ P1 F-17: real send failure → report → one retry → report ═══ */
    console.log("\n── real-send failure reporting and bounded retry ──")
    sendGuard._resetForTests()
    sendGuard.init({ gapMinMs: 1, gapMaxMs: 2, hourlyCap: 100, sendFailureRetryMs: 5 })
    const sendFailureEvents = []
    sendGuard.initDropLogger(evt => sendFailureEvents.push(evt))
    let failedAttempts = 0
    sendGuard.guardCustomerReply(TEST_USER, "TESTH final send failure", async () => {
        failedAttempts++
        throw new Error("synthetic send failure")
    })
    await sleep(80)
    check("a final send failure is attempted exactly twice", failedAttempts === 2)
    check("first failure and final failure are both reported",
        sendFailureEvents.length === 2 && sendFailureEvents[0].reason === "send_retry" && sendFailureEvents[1].reason === "send_failed")
    check("a final failed reply does not consume an hourly slot or stay queued",
        sendGuard.pendingCount() === 0 && sendGuard.sentCount() === 0)

    let retryAttempts = 0
    let recoveredSends = 0
    sendGuard.guardCustomerReply(TEST_USER, "TESTH retry success", async () => {
        retryAttempts++
        if (retryAttempts === 1) throw new Error("synthetic transient failure")
        recoveredSends++
    })
    await sleep(80)
    check("a transient first failure succeeds on the second attempt", retryAttempts === 2 && recoveredSends === 1)
    check("a recovered retry counts one real send and no final drop",
        sendGuard.sentCount() === 1 && sendFailureEvents.filter(evt => evt.reason === "send_failed").length === 1)

    // Re-require the handler to restore its real drop logger after the suite's
    // capture override, then prove final failures reach the digest correctly.
    delete require.cache[require.resolve("../src/handler")]
    require("../src/handler")
    sendGuard._resetForTests()
    const sendFailedBefore = state.settings.digestState.totals.sendFailed || 0
    sendGuard.guardCustomerReply(TEST_USER, "TESTH digest final send failure", async () => { throw new Error("synthetic digest send failure") })
    await sleep(80)
    check("the real handler counts one final send failure", (state.settings.digestState.totals.sendFailed || 0) === sendFailedBefore + 1)
    check("the digest reports send failures separately from rate drops", digest.buildDigestText().includes("send failures"))

    /* ═══════════ P1 F-16: bounded queue + O(1) accounting ═══════════ */
    console.log("\n── bounded reply queue and accounting ──")
    sendGuard.initDropLogger(e => dropEvents.push(e))
    sendGuard._resetForTests()
    sendGuard.init({ gapMinMs: 1, gapMaxMs: 2, hourlyCap: 1, capWindowMs: 1000, queueMaxAgeMs: 60000, queueMaxTasks: 2, queueMaxBytes: 10000 })
    dropEvents.length = 0
    sendGuard.guardCustomerReply(TEST_USER, "fill cap before queue limit TESTH", async () => { })
    sendGuard.guardCustomerReply(TEST_USER, "first queued reply TESTH", async () => { })
    sendGuard.guardCustomerReply(TEST_USER, "second queued reply TESTH", async () => { })
    const fullResult = sendGuard.guardCustomerReply(TEST_USER, "new reply over queue limit TESTH", async () => { })
    check("a full task queue rejects only the new reply", fullResult.reason === "queue_full" && sendGuard.pendingCount() === 2)
    check("queue-full admission is reported distinctly", dropEvents.some(evt => evt.reason === "queue_full"))

    sendGuard._resetForTests()
    sendGuard.init({ gapMinMs: 1, gapMaxMs: 2, hourlyCap: 1, capWindowMs: 1000, queueMaxAgeMs: 60000, queueMaxTasks: 100, queueMaxBytes: 120 })
    sendGuard.guardCustomerReply(TEST_USER, "fill cap before byte limit TESTH", async () => { })
    sendGuard.guardCustomerReply(TEST_USER, "x".repeat(80), async () => { })
    const byteResult = sendGuard.guardCustomerReply(TEST_USER, "y".repeat(80), async () => { })
    check("the byte cap rejects the reply that would cross it", byteResult.reason === "queue_full" && sendGuard.pendingCount() === 1)

    sendGuard._resetForTests()
    sendGuard.init({ gapMinMs: 1, gapMaxMs: 2, hourlyCap: 1, capWindowMs: 25, queueMaxAgeMs: 60000, queueMaxTasks: 100, queueMaxBytes: 10000 })
    for (let i = 0; i < 40; i++) sendGuard.guardCustomerReply(TEST_USER, `bounded drain ${i}`, async () => { })
    await sleep(1200)
    for (let i = 0; i < 40 && sendGuard.pendingCount() > 0; i++) {
        await sendGuard.pump()
        if (sendGuard.pendingCount() > 0) await sleep(30)
    }
    const queueStats = typeof sendGuard._queueStatsForTests === "function" ? sendGuard._queueStatsForTests() : null
    check("draining clears duplicate counts and compacts queue storage",
        queueStats && queueStats.count === 0 && queueStats.duplicateKeys === 0 && queueStats.backingLength < 40)

    /* ═══════════ cleanup: leave the project pristine ═══════════ */
    console.log("\n── cleanup ──")
    state.llmAvailable = false
    await sleep(300)   // let fire-and-forget appends land before snapshot restore
    sendGuard._resetForTests()
    try {
        convoDB.prepare("DELETE FROM notification_queue").run()
        if (snapNotifications) {
            const insert = convoDB.prepare("INSERT INTO notification_queue(id, category, text, ts) VALUES(?, ?, ?, ?)")
            for (const row of snapNotifications) insert.run(row.id, row.category, row.text, row.ts)
        }
    } catch { }
    try { reviewDB.prepare("DELETE FROM pending WHERE question LIKE '%testh%' OR answer LIKE '%testh%'").run() } catch { }
    try { knowledgeDB.prepare("DELETE FROM knowledge WHERE message LIKE '%testh%'").run() } catch { }
    try { convoDB.prepare("DELETE FROM conversations WHERE user = ?").run(TEST_USER) } catch { }
    try { delete state.persistentMemory[TEST_USER] } catch { }

    restoreFile(PATHS.SETTINGS, snapSettings)
    restoreFile(PATHS.SETTINGS + ".bak", snapSettingsBak)
    restoreFile(PATHS.MEMORY, snapMemory)
    restoreFile(PATHS.MEMORY + ".bak", snapMemoryBak)
    restoreFile(PATHS.KNOWLEDGE, snapKnowledge)
    restoreFile(PATHS.KNOWLEDGE + ".bak", snapKnowledgeBak)
    restoreFile(PATHS.EMBED_CACHE, snapCache)
    restoreFile(PATHS.PROCESSED_IDS, snapProcessedIds)
    restoreFile(PATHS.LINKS_LEDGER, snapLinks)

    for (const f of [PATHS.LOG_HN, PATHS.LOG_ADMIN, PATHS.LOG_ERRORS]) {
        try {
            if (!fs.existsSync(f)) continue
            const lines = fs.readFileSync(f, "utf8").split("\n")
                .filter(l => l && !l.includes("0000000000") && !l.toLowerCase().includes("testh") && !l.includes("smoketest_admin"))
            fs.writeFileSync(f, lines.length ? lines.join("\n") + "\n" : "")
        } catch { }
    }
    for (const f of [
        path.join(PATHS.LOG_CHATS, "0000000000.txt"),
        path.join(PATHS.LLM_CTX_CHATS, "0000000000.txt"),
        path.join(PATHS.MEDIA_CHATS, "0000000000"),
    ]) { try { fs.removeSync(f) } catch { } }

    check("cleanup done (files restored, test rows removed)", true)

    console.log("\n═══════════════════════════════")
    console.log(`H BATCH TEST: ${pass} passed, ${fail} failed`)
    process.exit(fail === 0 ? 0 : 1)
}

main().catch(e => { console.error("H BATCH TEST CRASHED:", e); process.exit(1) })
