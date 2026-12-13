"use strict"
/* test/handler_test.js — link-safety + LLM-ping checks.
   An UNSAFE link must produce NO contact-facing reply; admin-side logging
   only (human_needed log + digest). Also verifies the links.jsonl ledger
   writer. pingLLMStudio logs state changes only (no spam).
   All writes to project files are cleaned up at the end. No network:
   checkURL is monkey-patched (no VirusTotal call), LM Studio is pinged
   only if reachable locally (127.0.0.1 — harmless GET /v1/models). */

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

// Empty-string env vars are NOT overridden by dotenv (override: false),
// so VirusTotal stays disabled — no API calls from this test.
process.env.VT_API_KEY = ""
process.env.ADMIN = "smoketest_admin@c.us"

const TEST_USER = "0000000000@c.us"

let pass = 0, fail = 0
function check(name, cond) {
    if (cond) { pass++; console.log(`  ✅ ${name}`) }
    else { fail++; console.log(`  ❌ ${name}`) }
}

function stripUserLines(file, user) {
    try {
        if (!fs.existsSync(file)) return
        const lines = fs.readFileSync(file, "utf8").split("\n").filter(l => !l.includes(user))
        fs.writeFileSync(file, lines.join("\n"))
    } catch { }
}

/* F-batch hygiene: same snapshot/restore helpers the other suites use. */
function snapshotFile(p) { try { return fs.readFileSync(p, "utf8") } catch { return null } }
function restoreFile(p, content) {
    try {
        if (content === null) { if (fs.existsSync(p)) fs.removeSync(p) }
        else fs.writeFileSync(p, content)
    } catch { }
}

async function main() {
    // snapshot digest state so we can restore it
    const { saveJSON, PATHS } = require("../src/config")
    const state = require("../src/state")
    const digestBefore = JSON.parse(JSON.stringify(state.settings.digestState || {}))
    // F-batch hygiene: snapshot processed_ids.jsonl too — markProcessed() appends
    // to it on every handled message and a restore-less test leaves stale lines.
    const snapProcessedIds = snapshotFile(PATHS.PROCESSED_IDS)
    // Hygiene: saveJSON now keeps a .bak for settings/chat_memory —
    // snapshot those too so this test leaves nothing new behind.
    const snapSettingsBak = snapshotFile(PATHS.SETTINGS + ".bak")
    const snapMemoryBak = snapshotFile(PATHS.MEMORY + ".bak")

    // ── patch URL checks to simulate a MALICIOUS verdict ──
    const security = require("../src/security")
    let legacyUrlVerdict = async () => false
    let detailedUrlVerdict = async () => ({ allow: false, verdict: "malicious", reason: "virustotal" })
    // Stable wrappers work even though the handler destructures imports once.
    security.checkURL = (...args) => legacyUrlVerdict(...args)
    security.checkURLDetailed = (...args) => detailedUrlVerdict(...args)
    // Isolate the URL decision: unrelated human-needed rules must not make the
    // safe-link positive control silent for a different reason.
    require("../src/humanNeeded").needsHumanFull = async () => ({ hit: false, layer: null, label: null })
    const knowledge = require("../src/knowledge")
    const actualFindBestReply = knowledge.findBestReply
    let matchBehavior = (...args) => actualFindBestReply(...args)
    knowledge.findBestReply = (...args) => matchBehavior(...args)
    const knowledgeHitCalls = []
    knowledge.bumpKnowledgeHit = (id) => { knowledgeHitCalls.push(id) }
    const learnCalls = []
    knowledge.learn = async (...args) => { learnCalls.push(args); return true }
    const llm = require("../src/llm")
    let llmBehavior = async () => ({ text: null, latency: 0, needsHuman: false })
    llm.callLLM = (...args) => llmBehavior(...args)

    const handler = require("../src/handler")

    const replies = []
    const fakeMessage = {
        id: { _serialized: "TEST_MSG_1" },
        body: "check this https://youtube.com.evil.xyz/watch now",
        fromMe: false,
        from: TEST_USER,
        hasMedia: false,
        type: "chat",
        hasQuotedMsg: false,
        reply: async (text) => { replies.push(text); return { id: { _serialized: "TEST_SENT" } } },
        getChat: async () => ({ name: null }),
        getQuotedMessage: async () => null
    }

    state.adminClient = { getChatById: async () => ({ sendMessage: async () => ({}) }) }
    state.selfChatId = "smoketest_admin@c.us"

    console.log("── unsafe link → contact sees NOTHING ──")
    await handler.onMessage(fakeMessage)
    check("contact received ZERO replies", replies.length === 0)
    const hnLog = fs.readFileSync(PATHS.LOG_HN, "utf8")
    check("human_needed log has unsafe_link entry", hnLog.includes("unsafe_link"))
    check("digest counted unsafe_link", (state.settings.digestState.hnCategories || {}).unsafe_link >= 1)

    // ── NS-01: a userinfo URL must reach the real link-safety path ──
    const checkedUserinfoUrls = []
    const hnBeforeUserinfo = fs.readFileSync(PATHS.LOG_HN, "utf8")
    detailedUrlVerdict = async (...args) => {
        checkedUserinfoUrls.push(args)
        return { allow: false, verdict: "malicious", reason: "virustotal" }
    }
    await handler.onMessage({
        ...fakeMessage,
        id: { _serialized: "TEST_MSG_USERINFO_UNSAFE" },
        body: "check https://user@evil.com/phish now"
    })
    check("a userinfo link reaches the detailed safety checker once", checkedUserinfoUrls.length === 1)
    check("the checker receives the sanitized real destination", checkedUserinfoUrls.length === 1 && checkedUserinfoUrls[0][0] === "https://evil.com/phish")
    const hnAfterUserinfo = fs.readFileSync(PATHS.LOG_HN, "utf8")
    check("an unsafe userinfo link is stopped and logged", replies.length === 0 && hnAfterUserinfo.slice(hnBeforeUserinfo.length).includes("unsafe_link"))

    // ── P0 F-01: queue-full unchecked links stop before the reply engine ──
    console.log("── VT queue-full link → human review, no automatic reply ──")
    const queueReplies = []
    const sendGuard = require("../src/sendGuard")
    const originalGuardCustomerReply = sendGuard.guardCustomerReply
    const makeLinkMessage = (id) => ({
        id: { _serialized: id }, body: "thank you https://example.com", fromMe: false, from: TEST_USER,
        hasMedia: false, type: "chat", hasQuotedMsg: false,
        reply: async (text) => { queueReplies.push(text); return { id: { _serialized: id + "_SENT" } } },
        getChat: async () => ({ name: null }), getQuotedMessage: async () => null
    })
    const hnBeforeQueue = fs.readFileSync(PATHS.LOG_HN, "utf8")
    const queueDigestBefore = (state.settings.digestState.hnCategories || {}).vt_queue_full || 0
    sendGuard.guardCustomerReply = (chatId, text, run) => run()
    try {
        // The old handler used checkURL and allowed this message. The fixed
        // handler consumes the detailed result and must stop before replying.
        legacyUrlVerdict = async () => true
        detailedUrlVerdict = async () => ({ allow: false, verdict: "not_checked", reason: "vt_queue_full" })
        await handler.onMessage(makeLinkMessage("TEST_MSG_QUEUE_FULL"))
        check("queue-full unchecked link receives ZERO automatic replies", queueReplies.length === 0)
        const hnAfterQueue = fs.readFileSync(PATHS.LOG_HN, "utf8")
        check("queue-full block is logged as vt_queue_full, not mislabeled malicious",
            hnAfterQueue.slice(hnBeforeQueue.length).includes("vt_queue_full"))
        check("digest counts vt_queue_full exactly once",
            ((state.settings.digestState.hnCategories || {}).vt_queue_full || 0) === queueDigestBefore + 1)

        detailedUrlVerdict = async () => ({ allow: true, verdict: "safe", reason: "virustotal" })
        const beforeSafeControl = queueReplies.length
        await handler.onMessage(makeLinkMessage("TEST_MSG_SAFE_CONTROL"))
        check("safe-link positive control still reaches the normal quick reply",
            queueReplies.length === beforeSafeControl + 1)
    } finally {
        sendGuard.guardCustomerReply = originalGuardCustomerReply
    }

    // ── P1 F-04: dry-run has no real post-send effects ──
    console.log("── dry-run → no counters, knowledge hits, or learning ──")
    const dryRunReplies = []
    const makeDryRunMessage = (id, body) => ({
        id: { _serialized: id }, body, fromMe: false, from: TEST_USER,
        hasMedia: false, type: "chat", hasQuotedMsg: false,
        reply: async (text) => { dryRunReplies.push(text); return { id: { _serialized: id + "_SENT" } } },
        getChat: async () => ({ name: null }), getQuotedMessage: async () => null
    })
    const previousDryRun = !!state.settings.dryRun
    const previousLlmAvailable = state.llmAvailable
    const totals = state.settings.digestState.totals
    sendGuard.guardCustomerReply = (chatId, text, run) => run()
    try {
        state.llmAvailable = false
        state.settings.dryRun = true
        const quickBefore = totals.quickReplies || 0
        await handler.onMessage(makeDryRunMessage("TEST_DRY_QUICK", "thank you"))
        check("dry-run quick reply does not increment quickReplies", (totals.quickReplies || 0) === quickBefore)
        state.settings.dryRun = false
        const quickPositiveBefore = totals.quickReplies || 0
        await handler.onMessage(makeDryRunMessage("TEST_LIVE_QUICK", "thank you"))
        check("real quick reply positive control increments once", (totals.quickReplies || 0) === quickPositiveBefore + 1)

        matchBehavior = async () => ({ reply: "Synthetic KB dry-run answer", id: 12345, hybridScore: 0.95, rawScore: 0.95, uses: 0, inputEmb: null, debugTop3: null })
        state.settings.dryRun = true
        const kbBefore = totals.kbReplies || 0
        const hitsBefore = knowledgeHitCalls.length
        await handler.onMessage(makeDryRunMessage("TEST_DRY_KB", "dry run kb question"))
        check("dry-run KB reply does not increment kbReplies", (totals.kbReplies || 0) === kbBefore)
        check("dry-run KB reply does not increment knowledge uses", knowledgeHitCalls.length === hitsBefore)
        state.settings.dryRun = false
        const kbPositiveBefore = totals.kbReplies || 0
        const hitPositiveBefore = knowledgeHitCalls.length
        await handler.onMessage(makeDryRunMessage("TEST_LIVE_KB", "dry run kb question"))
        check("real KB reply positive control increments kbReplies once", (totals.kbReplies || 0) === kbPositiveBefore + 1)
        check("real KB reply positive control increments knowledge uses once", knowledgeHitCalls.length === hitPositiveBefore + 1)

        matchBehavior = async () => ({ reply: null, id: null, hybridScore: 0, rawScore: 0, uses: 0, inputEmb: null, debugTop3: null })
        llmBehavior = async () => ({ text: "Synthetic LLM dry-run answer", latency: 1, needsHuman: false })
        state.llmAvailable = true
        state.settings.dryRun = true
        const llmBefore = totals.llmReplies || 0
        const learnBefore = learnCalls.length
        await handler.onMessage(makeDryRunMessage("TEST_DRY_LLM", "dry run completely unmatched chatter"))
        check("dry-run LLM reply does not increment llmReplies", (totals.llmReplies || 0) === llmBefore)
        check("dry-run LLM reply does not trigger learning", learnCalls.length === learnBefore)
        state.settings.dryRun = false
        const llmPositiveBefore = totals.llmReplies || 0
        const learnPositiveBefore = learnCalls.length
        await handler.onMessage(makeDryRunMessage("TEST_LIVE_LLM", "dry run completely unmatched chatter"))
        check("real LLM reply positive control increments llmReplies once", (totals.llmReplies || 0) === llmPositiveBefore + 1)
        check("real LLM reply positive control triggers learning once", learnCalls.length === learnPositiveBefore + 1)
    } finally {
        state.settings.dryRun = previousDryRun
        state.llmAvailable = previousLlmAvailable
        matchBehavior = (...args) => actualFindBestReply(...args)
        llmBehavior = async () => ({ text: null, latency: 0, needsHuman: false })
        sendGuard.guardCustomerReply = originalGuardCustomerReply
    }

    // ── ledger writer (real functions, no patch) ──
    console.log("── links.jsonl ledger writer ──")
    security.appendLinkLedger(security.buildLinkEntry(
        "https://example.com/x", TEST_USER, "Test Contact", "dm", "", "malicious"
    ))
    const ledgerLines = fs.readFileSync(PATHS.LINKS_LEDGER, "utf8").trim().split("\n")
    const lastEntry = JSON.parse(ledgerLines[ledgerLines.length - 1])
    check("ledger line is valid JSON", lastEntry.url === "https://example.com/x")
    check("ledger has sender name", lastEntry.name === "Test Contact")
    check("ledger has verdict", lastEntry.verdict === "malicious")

    // ── state-change-only logging ──
    console.log("── LM Studio ping logs state changes only ──")
    const { pingLLMStudio } = require("../src/llm")
    const logs = []
    const origLog = console.log
    console.log = (...a) => logs.push(a.join(" "))
    state.llmAvailable = false
    await pingLLMStudio()          // first ping: may or may not log (depends on local LM Studio)
    const afterFirst = logs.length
    await pingLLMStudio()          // second ping: state unchanged → NO new log
    const afterSecond = logs.length
    console.log = origLog
    check("repeat pings don't spam the log (state-change only)", afterSecond === afterFirst)

    // ── P2 F-23: replayed event failures stay inside a safe dispatcher ──
    console.log("── F-23 message dispatch contains sync and async failures ──")
    check("safe message dispatcher is exposed", typeof handler.dispatchMessage === "function")
    if (typeof handler.dispatchMessage === "function") {
        const f23ErrorsExisted = fs.existsSync(PATHS.LOG_ERRORS)
        const f23ErrorsBefore = f23ErrorsExisted ? fs.readFileSync(PATHS.LOG_ERRORS, "utf8") : ""
        try {
            const syncResult = await handler.dispatchMessage({}, () => { throw new Error("F23 synchronous replay") })
            const asyncResult = await handler.dispatchMessage({}, async () => { throw new Error("F23 asynchronous replay") })
            const f23Errors = fs.readFileSync(PATHS.LOG_ERRORS, "utf8").slice(f23ErrorsBefore.length)
            check("sync and async event failures resolve false and reach the persistent log",
                syncResult === false && asyncResult === false &&
                f23Errors.includes("F23 synchronous replay") && f23Errors.includes("F23 asynchronous replay"))
            const normalResult = await handler.dispatchMessage({}, () => "normal-delivery")
            check("the dispatcher preserves a normal handler result", normalResult === "normal-delivery")
        } finally {
            try {
                if (f23ErrorsExisted) fs.writeFileSync(PATHS.LOG_ERRORS, f23ErrorsBefore)
                else if (fs.existsSync(PATHS.LOG_ERRORS)) fs.removeSync(PATHS.LOG_ERRORS)
            } catch { }
        }
    }

    // ── redundant-code cleanup behavior guards ──
    console.log("── redundant-code cleanup behavior guards ──")
    const decisionUser = "cleanup-decision@c.us"
    const greetingIntent = { intent: "greeting", confidence: "high", intentWeight: 0.88 }
    const emptyMatch = { hybridScore: 0, reply: null }
    state.convoMemory.set(decisionUser, { messages: [], profile: null, lastActivity: 0 })
    check("a high-confidence greeting without context keeps its quick reply",
        handler.decide("hello", decisionUser, greetingIntent, emptyMatch, false, { hit: false }, false).action === handler.DECISION.REPLY_QUICK)
    state.convoMemory.set(decisionUser, { messages: ["hello", "there"], profile: null, lastActivity: Date.now() })
    check("the same greeting with active context still skips the quick reply",
        handler.decide("hello", decisionUser, greetingIntent, emptyMatch, false, { hit: false }, false).action !== handler.DECISION.REPLY_QUICK)
    state.convoMemory.delete(decisionUser)

    const boundaryUrls = security.extractURLs("rabbit.ly/path not-bit.ly/path bit.ly.evil.example/path bit.ly/x")
    check("URL cleanup keeps complete host boundaries",
        boundaryUrls.length === 3 && ["https://bit.ly/x", "https://rabbit.ly/path", "https://not-bit.ly/path"].every(url => boundaryUrls.includes(url)) &&
        !boundaryUrls.some(url => url.includes("evil.example")))
    const dedupedUrls = security.extractURLs("https://EXAMPLE.com/a https://example.com/a https://example.com/A")
    check("URL cleanup preserves hostname-only deduplication and path case",
        dedupedUrls.length === 2 && dedupedUrls[0] === "https://EXAMPLE.com/a" && dedupedUrls[1] === "https://example.com/A")
    check("URL stripping preserves non-link text and replacement spacing",
        security.stripURLs("Price 500; https://example.com/a.") === "Price 500;  ")
    check("e-mail masking still prevents a false URL extraction",
        security.extractURLs("mail a@b.com only").length === 0 && security.stripURLs("mail a@b.com only") === "mail   only")
    const beyondScanBudget = "x".repeat(4000) + " https://example.com"
    check("the 4000-character scan budget stays identical for extraction and stripping",
        security.extractURLs(beyondScanBudget).length === 0 && security.stripURLs(beyondScanBudget) === "x".repeat(4000))

    // ── P1 F-14: an early failure must not suppress redelivery ──
    console.log("── F-14 failed handling releases the ID for redelivery ──")
    const retryId = `TEST_F14_${process.pid}`
    const retryReplies = []
    const retryMessage = {
        id: { _serialized: retryId }, body: "thank you https://example.com", fromMe: false, from: TEST_USER,
        hasMedia: false, type: "chat", hasQuotedMsg: false,
        reply: async text => { retryReplies.push(text); return { id: { _serialized: retryId + "_SENT" } } },
        getChat: async () => ({ name: null }), getQuotedMessage: async () => null
    }
    const tracking = require("../src/tracking")
    const convoDB = require("../src/db").convoDB
    const f14FirstConvoId = convoDB.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM conversations").get().id
    const f14ChatLog = path.join(PATHS.LOG_CHATS, "0000000000.txt")
    const f14ChatLogBefore = fs.existsSync(f14ChatLog) ? fs.readFileSync(f14ChatLog, "utf8") : null
    const errorsFileExistedBeforeF14 = fs.existsSync(PATHS.LOG_ERRORS)
    const errorsBeforeF14 = errorsFileExistedBeforeF14 ? fs.readFileSync(PATHS.LOG_ERRORS, "utf8") : ""
    let firstF14Attempt = true
    detailedUrlVerdict = async () => {
        if (firstF14Attempt) {
            firstF14Attempt = false
            throw new Error("F14 synthetic interruption")
        }
        return { allow: true, verdict: "safe", reason: "virustotal" }
    }
    sendGuard.guardCustomerReply = (chatId, text, run) => run()
    try {
        await handler.onMessage(retryMessage)
        check("early failure releases the in-memory processed ID", !state.processed.has(retryId))
        await new Promise(resolve => setTimeout(resolve, 150)) // let the legacy async append reach disk
        tracking._resetProcessedForTests()
        tracking.loadProcessedIds()
        check("failed ID remains retryable after a restart", !state.processed.has(retryId))
        await handler.onMessage(retryMessage)
        check("the same message succeeds on redelivery", retryReplies.length === 1)
        await handler.onMessage(retryMessage)
        check("a successful redelivery still suppresses duplicate replies", retryReplies.length === 1)
        await new Promise(resolve => setTimeout(resolve, 100)) // drain the successful ID append before restore
        const f14Errors = fs.readFileSync(PATHS.LOG_ERRORS, "utf8").slice(errorsBeforeF14.length)
        check("handler failure reaches the persistent error log",
            f14Errors.includes("handler.onMessage") && f14Errors.includes("F14 synthetic interruption"))
    } finally {
        sendGuard.guardCustomerReply = originalGuardCustomerReply
        detailedUrlVerdict = async () => ({ allow: true, verdict: "safe", reason: "virustotal" })
        try { convoDB.prepare("DELETE FROM conversations WHERE id > ? AND user = ?").run(f14FirstConvoId, TEST_USER) } catch { }
        try {
            if (f14ChatLogBefore === null) fs.removeSync(f14ChatLog)
            else fs.writeFileSync(f14ChatLog, f14ChatLogBefore)
        } catch { }
        try {
            if (errorsFileExistedBeforeF14) fs.writeFileSync(PATHS.LOG_ERRORS, errorsBeforeF14)
            else if (fs.existsSync(PATHS.LOG_ERRORS)) fs.removeSync(PATHS.LOG_ERRORS)
        } catch { }
    }

    // ── cleanup: restore project files ──
    console.log("── cleanup ──")
    state.settings.digestState = digestBefore
    saveJSON(PATHS.SETTINGS, state.settings)
    stripUserLines(PATHS.LOG_HN, "0000000000")
    stripUserLines(PATHS.LOG_ADMIN, "0000000000")
    stripUserLines(path.join(PATHS.LOG_CHATS, "0000000000.txt"), "x") // whole file is test-only
    for (const f of [
        path.join(PATHS.LOG_CHATS, "0000000000.txt"),
        path.join(PATHS.LLM_CTX_CHATS, "0000000000.txt"),
    ]) { try { fs.removeSync(f) } catch { } }
    try {
        const { convoDB } = require("../src/db")
        convoDB.prepare("DELETE FROM conversations WHERE user = ?").run(TEST_USER)
    } catch { }
    delete state.persistentMemory[TEST_USER]
    saveJSON(PATHS.MEMORY, state.persistentMemory)
    // remove the last ledger line (ours)
    try {
        const lines = fs.readFileSync(PATHS.LINKS_LEDGER, "utf8").trim().split("\n")
        lines.pop()
        fs.writeFileSync(PATHS.LINKS_LEDGER, lines.length ? lines.join("\n") + "\n" : "")
    } catch { }
    restoreFile(PATHS.PROCESSED_IDS, snapProcessedIds)   // F-batch hygiene: no stale test IDs
    restoreFile(PATHS.SETTINGS + ".bak", snapSettingsBak)   // hygiene
    restoreFile(PATHS.MEMORY + ".bak", snapMemoryBak)        // hygiene
    check("cleanup done", true)

    console.log("\n═══════════════════════════════")
    console.log(`HANDLER TEST: ${pass} passed, ${fail} failed`)
    process.exit(fail === 0 ? 0 : 1)
}

main().catch(e => { console.error("HANDLER TEST CRASHED:", e); process.exit(1) })
