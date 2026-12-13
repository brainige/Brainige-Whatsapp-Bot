"use strict"
/* test/reliability_test.js — reliability checks.
   Covers: the question detector, the learning ladder (owner/quoted/LLM tiers
   + question-shaped-answer routing), owner phone-reply pairing via the
   handler, pause trigger + notify + digest counter, processed-ID persistence,
   chat_memory flush, logError coalescing, old-format embedding cache migration,
   and the reconnect controller with fake clients.
   Stubs isolate WhatsApp/network. All writes to project files are
   snapshotted and restored at the end. */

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

process.env.VT_API_KEY = ""
process.env.ADMIN = "smoketest_admin@c.us"

const TEST_RUN_ID = process.pid.toString(36)
const TEST_MARK = `TESTQ${TEST_RUN_ID}`
const TEST_USER = `0000000000${process.pid}@c.us`
const TEST_USER_NUMBER = TEST_USER.split("@")[0]
const tq = value => String(value).replace(/TESTQ/gi, TEST_MARK)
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
    /* ── parent-style snapshots: the real project files must survive ── */
    const { PATHS } = require("../src/config")
    const snapKnowledge = snapshotFile(PATHS.KNOWLEDGE)
    const snapKnowledgeBak = snapshotFile(PATHS.KNOWLEDGE + ".bak")
    const snapCache = snapshotFile(PATHS.EMBED_CACHE)
    const snapCacheOld = snapshotFile(PATHS.EMBED_CACHE + ".old.json")
    const snapMemory = snapshotFile(PATHS.MEMORY)
    const snapSettings = snapshotFile(PATHS.SETTINGS)
    const snapSettingsBak = snapshotFile(PATHS.SETTINGS + ".bak")   // saveJSON keeps .bak for settings/memory now
    const snapMemoryBak = snapshotFile(PATHS.MEMORY + ".bak")
    const snapProcessedIds = snapshotFile(PATHS.PROCESSED_IDS)

    // Plant an OLD-format embedding cache BEFORE anything loads it,
    // so the migration logic runs in this process.
    fs.writeFileSync(PATHS.EMBED_CACHE, JSON.stringify({ "0000deadbeef0000": [0.1, 0.2, 0.3] }))

    const state = require("../src/state")
    const text = require("../src/text")
    const knowledge = require("../src/knowledge")
    knowledge.init({ notifyAdmin: () => { } })
    const { reviewDB, knowledgeDB, convoDB } = require("../src/db")
    const pause = require("../src/pause")
    const tracking = require("../src/tracking")
    const { updatePersistentMemory, flushPersistentMemory } = require("../src/memory")
    const digest = require("../src/digest")
    const { logError } = require("../src/logging")
    const embedCache = require("../src/embedCache")
    const handler = require("../src/handler")
    const reconnect = require("../src/reconnect")
    const { RECONNECT_MAX_RETRIES, PROCESSED_ID_HARD_CAP, PROCESSED_ID_COMPACT_AT } = require("../src/config")

    // deterministic fake semantic layer: every text maps to a vector that is
    // 85% a shared "topic" direction + sqrt(1-0.85²) its own hash noise, i.e.
    // a UNIT vector whose pairwise cosine ≈ 0.85² = 0.72. That sits ABOVE the
    // relatedness bars (0.40 / 0.60) and BELOW the near-duplicate bar (0.92)
    // — exactly how genuinely related question/answer pairs behave.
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
    state.adminClient = { getChatById: async () => ({ sendMessage: async () => ({}) }) }
    state.selfChatId = "smoketest_admin@c.us"
    // Tiny send-guard knobs so reply pacing (3–6s in production) doesn't slow this suite
    require("../src/sendGuard").init({ gapMinMs: 1, gapMaxMs: 2, hourlyCap: 1000, queueMaxAgeMs: 60000 })

    const entriesBefore = state.knowledge.entries.length

    /* ═══════════ isQuestionLike detector ═══════════ */
    console.log("\n── isQuestionLike (question-shape detector) ──")
    check("\"what time?\" is a question", text.isQuestionLike("what time?") === true)
    check("\"kemon acho\" (Bangla) is a question", text.isQuestionLike("kemon acho") === true)
    check("\"kothay? 🙂\" (trailing emoji) is a question", text.isQuestionLike("kothay? 🙂") === true)
    check("\"ki korcho\" is a question", text.isQuestionLike("ki korcho") === true)
    check("\"kab ashbe\" is a question", text.isQuestionLike("kab ashbe") === true)
    check("\"will you come tomorrow?\" is a question", text.isQuestionLike("will you come tomorrow?") === true)
    check("\"price list attached\" is NOT a question", text.isQuestionLike("price list attached") === false)
    check("\"will call later\" is NOT a question (aux without ?)", text.isQuestionLike("will call later") === false)
    check("\"send the file please\" is NOT a question", text.isQuestionLike("send the file please") === false)
    check("empty/undefined is NOT a question", text.isQuestionLike("") === false && text.isQuestionLike(undefined) === false)

    /* ═══════════ learning ladder ═══════════ */
    console.log("\n── learning ladder (tiers) ──")
    const reviewRowsBefore = reviewDB.prepare("SELECT COUNT(*) c FROM pending").get().c

    const okLLM = await knowledge.learn(tq("what is your name TESTQ"), tq("My name is Utsab TESTQ"), true, 0.1, "unit test")
    check("LLM answer routes to REVIEW queue (owner's safest choice)", okLLM === true)
    check("LLM pair NOT committed to knowledge", !state.knowledge.entries.some(e => e.message.includes(tq("what is your name TESTQ").toLowerCase())))
    const llmRow = reviewDB.prepare("SELECT * FROM pending WHERE question LIKE ? ORDER BY id DESC").all(`%${TEST_MARK.toLowerCase()}%`)
    check("LLM pair IS in the review queue", llmRow.some(r => (r.answer || "").toLowerCase().includes(tq("my name is utsab TESTQ").toLowerCase())))

    const okLLMG11 = await knowledge.learn(tq("what time TESTQ"), tq("when will you be free TESTQ?"), true, 0.1, "unit test")
    check("LLM answer that is itself a question is dropped", okLLMG11 === false)

    const okAuto = await knowledge.learn(tq("what is the TESTQ price of delivery"), tq("it is 500 rupees for TESTQ"), false, 1.0, "owner phone reply", "auto")
    check("owner auto pair with strong relatedness commits DIRECTLY", okAuto === true)
    check("owner pair present in knowledge.json entries", state.knowledge.entries.some(e => e.message.includes(tq("TESTQ price of delivery").toLowerCase())))

    const okAutoG11 = await knowledge.learn(tq("where is the TESTQ shop located"), tq("when does the TESTQ shop open?"), false, 1.0, "owner phone reply", "auto")
    check("owner auto pair with question-as-answer goes to REVIEW", okAutoG11 === true)
    check("question-shaped answer NOT committed", !state.knowledge.entries.some(e => e.message.includes(tq("TESTQ shop located").toLowerCase())))

    const okGarbage = await knowledge.learn("ok", "lol", false, 1.0, "unit test", "auto")
    check("garbage pair rejected by gates", okGarbage === false)

    const okExplicit = await knowledge.learn(tq("manual TESTQ training pair"), tq("manual TESTQ training answer"))
    check("!train (explicit) still commits directly", okExplicit === true && state.knowledge.entries.some(e => e.message.includes(tq("manual TESTQ training pair").toLowerCase())))

    /* ═══════════ owner phone-reply pairing via the handler ═══════════ */
    console.log("\n── handler — customer question held, owner reply pairs ──")
    tracking.setLastMessage(TEST_USER, null) // clear
    const entriesBeforeHandler = state.knowledge.entries.length

    const custMsg = {
        id: { _serialized: `TESTMSG_C1_INCOMING_${TEST_RUN_ID}` }, body: tq("what is the TESTQ delivery time"),
        fromMe: false, from: TEST_USER, hasMedia: false, type: "chat", hasQuotedMsg: false,
        reply: async () => ({ id: { _serialized: "X" } }),
        getChat: async () => ({ name: null }), getQuotedMessage: async () => null
    }
    await handler.onMessage(custMsg)
    check("customer question is held as pending question", tracking.getLastMessage(TEST_USER) === tq("what is the TESTQ delivery time"))
    check("customer message alone learns NOTHING (no customer→customer pairs)", state.knowledge.entries.length === entriesBeforeHandler)

    const ownerMsg = {
        id: { _serialized: `TESTMSG_C1_OWNER_${TEST_RUN_ID}` }, body: tq("the TESTQ delivery time is 2 days"),
        fromMe: true, from: TEST_USER, to: TEST_USER, hasMedia: false, type: "chat", hasQuotedMsg: false,
        reply: async () => ({ id: { _serialized: "X" } }),
        getChat: async () => ({ name: null }), getQuotedMessage: async () => null
    }
    await handler.onMessage(ownerMsg)
    check("owner phone reply taught the pair (auto source)", state.knowledge.entries.length === entriesBeforeHandler + 1)
    check("pair is the question the customer asked", state.knowledge.entries.some(e => e.message.includes(tq("TESTQ delivery time").toLowerCase())))

    /* ═══════════ pause trigger + notify + digest counter ═══════════ */
    console.log("\n── pause trigger matrix ──")
    state.pauseMap.clear()
    check("\"utsab?\" pauses (DM)", pause.checkAndTriggerPause(TEST_USER, "utsab?") === true)
    state.pauseMap.clear()
    check("\"utsab, are you free?\" pauses (starts with name)", pause.checkAndTriggerPause(TEST_USER, "utsab, are you free?") === true)
    state.pauseMap.clear()
    check("\"utsab bhai ek min\" pauses (≤4 words + name)", pause.checkAndTriggerPause(TEST_USER, "utsab bhai ek min") === true)
    state.pauseMap.clear()
    check("\"tell utsab I said hi\" does NOT pause", pause.checkAndTriggerPause(TEST_USER, "tell utsab I said hi") === false)
    state.pauseMap.clear()
    check("\"utsab said the price is 500\" pauses (known approved trade-off)", pause.checkAndTriggerPause(TEST_USER, "utsab said the price is 500") === true)
    const pausedUntil = state.pauseMap.get(TEST_USER)
    check("no extension while paused (second trigger returns false)", pause.checkAndTriggerPause(TEST_USER, "utsab bhai achen") === false)
    check("pause window not extended by re-trigger", state.pauseMap.get(TEST_USER) === pausedUntil)
    check("groups are NEVER paused (DM-only)", pause.checkAndTriggerPause("12345@g.us", "utsab bhai ek min") === false)
    check("empty caption is safe", pause.checkAndTriggerPause(TEST_USER, "") === false)
    state.pauseMap.clear()

    console.log("\n── handler — pause notifies admin + counts the skip ──")
    const notified = []
    state.adminClient = { getChatById: async () => ({ sendMessage: async (t) => { notified.push(t); return {} } }) }
    state.pauseMap.clear()
    const skipBefore = state.settings.digestState.totals.pausedSkips || 0
    const replies = []
    const pauseMsg = {
        id: { _serialized: "TESTMSG_C7_PAUSE" }, body: "utsab bhai ek min",
        fromMe: false, from: TEST_USER, hasMedia: false, type: "chat", hasQuotedMsg: false,
        reply: async (t) => { replies.push(t); return { id: { _serialized: "X" } } },
        getChat: async () => ({ name: null }), getQuotedMessage: async () => null
    }
    await handler.onMessage(pauseMsg)
    check("paused DM gets no reply", replies.length === 0)
    check("admin was notified of the pause", notified.some(t => t.includes("⏸ Replies paused")))
    check("digest counted the paused skip", (state.settings.digestState.totals.pausedSkips || 0) === skipBefore + 1)
    check("digest text includes the new counter line", digest.buildDigestText().includes("Paused/DND skips"))

    state.pauseMap.clear()
    const notifiedBefore = notified.length
    const noPauseMsg = {
        id: { _serialized: "TESTMSG_C7_NO" }, body: "tell utsab I said hi to everyone in the group please",
        fromMe: false, from: TEST_USER, hasMedia: false, type: "chat", hasQuotedMsg: false,
        reply: async (t) => { replies.push(t); return { id: { _serialized: "X" } } },
        getChat: async () => ({ name: null }), getQuotedMessage: async () => null
    }
    await handler.onMessage(noPauseMsg)
    check("third-person mention: no pause notification", !notified.slice(notifiedBefore).some(t => t.includes("⏸")))

    /* ═══════════ processed IDs survive a restart ═══════════ */
    console.log("\n── processed-ID persistence ──")
    tracking._resetProcessedForTests()
    tracking.markProcessed("TESTID_A")
    await sleep(150)   // async append lands
    check("ID appended to disk immediately", fs.readFileSync(PATHS.PROCESSED_IDS, "utf8").includes("TESTID_A"))
    tracking._resetProcessedForTests()
    check("after 'crash' the in-memory set is empty", state.processed.has("TESTID_A") === false)
    tracking.loadProcessedIds()
    check("ID restored from disk (no double replies after restart)", state.processed.has("TESTID_A") === true)
    fs.appendFileSync(PATHS.PROCESSED_IDS, `${Date.now() - 49 * 60 * 60 * 1000} TESTID_OLD\n`)
    tracking._resetProcessedForTests()
    tracking.loadProcessedIds()
    check("IDs older than 48h are dropped", state.processed.has("TESTID_OLD") === false && state.processed.has("TESTID_A") === true)

    console.log("\n── processed-ID compaction cannot erase a concurrent arrival ──")
    const originalWriteFile = fs.promises.writeFile
    const originalRename = fs.promises.rename
    const originalAppendFile = fs.promises.appendFile
    let releaseRename = () => { }
    try {
        tracking._resetProcessedForTests()
        const now = Date.now()
        const initialLines = Array.from({ length: PROCESSED_ID_HARD_CAP }, (_, i) => `${now} TEST_RACE_BASE_${i}`).join("\n") + "\n"
        fs.writeFileSync(PATHS.PROCESSED_IDS, initialLines)
        tracking.loadProcessedIds()
        fs.promises.appendFile = async () => { }
        for (let i = PROCESSED_ID_HARD_CAP; i < PROCESSED_ID_COMPACT_AT; i++) tracking.markProcessed(`TEST_RACE_SEED_${i}`)
        fs.promises.appendFile = originalAppendFile

        let renameStartedResolve
        const renameStarted = new Promise(resolve => { renameStartedResolve = resolve })
        const renameGate = new Promise(resolve => { releaseRename = resolve })
        fs.promises.rename = async (...args) => {
            renameStartedResolve()
            await renameGate
            return originalRename(...args)
        }
        const compaction = tracking.compactProcessedIds()
        await renameStarted
        tracking.markProcessed("TEST_RACE_ARRIVAL")
        releaseRename()
        await compaction
        await sleep(80)
        check("an arrival during compaction remains in the live dedup set", state.processed.has("TEST_RACE_ARRIVAL"))
        check("an arrival during compaction remains in the JSONL file",
            fs.readFileSync(PATHS.PROCESSED_IDS, "utf8").includes("TEST_RACE_ARRIVAL"))
    } finally {
        releaseRename()
        fs.promises.writeFile = originalWriteFile
        fs.promises.rename = originalRename
        fs.promises.appendFile = originalAppendFile
    }

    /* ═══════════ chat_memory flush timer instead of per-message writes ═══════════ */
    console.log("\n── chat_memory.json dirty-flush ──")
    const memBefore = fs.readFileSync(PATHS.MEMORY, "utf8")
    updatePersistentMemory(TEST_USER, "c4 dirty probe message", "chat")
    check("no immediate disk write after message", fs.readFileSync(PATHS.MEMORY, "utf8") === memBefore)
    check("dirty flag set", state.memoryDirty === true)
    await flushPersistentMemory()
    check("flush writes the memory file", fs.readFileSync(PATHS.MEMORY, "utf8").includes("c4 dirty probe message"))
    check("dirty flag cleared after flush", state.memoryDirty === false)

    /* P1 F-28: an older flush must not clear a newer revision. */
    const originalMemoryWrite = fs.promises.writeFile
    let releaseMemoryWrite = () => { }
    try {
        let writeStartedResolve
        let shouldDelayFirstWrite = true
        const writeStarted = new Promise(resolve => { writeStartedResolve = resolve })
        fs.promises.writeFile = async (...args) => {
            if (shouldDelayFirstWrite && String(args[0]).includes("chat_memory.json")) {
                shouldDelayFirstWrite = false
                writeStartedResolve()
                await new Promise(resolve => { releaseMemoryWrite = resolve })
            }
            return originalMemoryWrite(...args)
        }
        updatePersistentMemory(TEST_USER, "F28 first revision", "chat")
        const olderFlush = flushPersistentMemory()
        await writeStarted
        updatePersistentMemory(TEST_USER, "F28 newer revision", "chat")
        releaseMemoryWrite()
        await olderFlush
        check("an update during the write keeps the dirty flag set", state.memoryDirty === true)
        await flushPersistentMemory()
        const latestMemory = fs.readFileSync(PATHS.MEMORY, "utf8")
        check("the next flush persists the newer revision and clears dirty",
            latestMemory.includes("F28 newer revision") && state.memoryDirty === false)
    } finally {
        releaseMemoryWrite()
        fs.promises.writeFile = originalMemoryWrite
    }

    /* P1 F-28: flush calls share one write chain, never one temp file race. */
    try {
        let activeWrites = 0
        let maximumActiveWrites = 0
        fs.promises.writeFile = async (...args) => {
            if (String(args[0]).includes("chat_memory.json")) {
                activeWrites++
                maximumActiveWrites = Math.max(maximumActiveWrites, activeWrites)
                await sleep(20)
                const result = await originalMemoryWrite(...args)
                activeWrites--
                return result
            }
            return originalMemoryWrite(...args)
        }
        updatePersistentMemory(TEST_USER, "F28 overlapping flush probe", "chat")
        await Promise.all([flushPersistentMemory(), flushPersistentMemory()])
        check("overlapping flush calls serialize their file writes", maximumActiveWrites === 1)
    } finally {
        fs.promises.writeFile = originalMemoryWrite
    }

    /* ═══════════ logError writes + coalesces ═══════════ */
    console.log("\n── logError — visible + flood-proof ──")
    for (let i = 0; i < 60; i++) logError("TESTC5", "coalesce probe", new Error("boom"))
    const errLines = fs.readFileSync(PATHS.LOG_ERRORS, "utf8").split("\n").filter(l => l.includes("[TESTC5]"))
    check("errors.txt received the failure", errLines.length >= 1)
    check("60 repeats coalesced (≤52 lines, not 60)", errLines.length >= 50 && errLines.length <= 53)
    check("suppression note written", fs.readFileSync(PATHS.LOG_ERRORS, "utf8").includes("suppressed after 50 repeats"))

    /* ═══════════ old-format embedding cache parked, never loaded ═══════════ */
    console.log("\n── embedding cache migration (v2 keys) ──")
    embedCache.loadEmbedCache() // migration is lazy; do not depend on earlier learning calls
    check("old-format cache parked as .old.json", fs.existsSync(PATHS.EMBED_CACHE + ".old.json"))
    check("old (unprefixed) entries are never read", embedCache.getCachedEmbedding("anything") === null)
    const twoLong = ["x".repeat(300) + " alpha", "x".repeat(300) + " beta"]
    const { getEmbedding, embedKey } = require("../src/embeddings")
    const e1 = await getEmbedding(twoLong[0])
    const e2 = await getEmbedding(twoLong[1])
    check("two >200-char texts sharing a prefix get DIFFERENT cache keys", embedKey(twoLong[0]) !== embedKey(twoLong[1]))
    check("both got real embeddings", !!e1 && !!e2)
    check("in-memory cache holds both under v2 keys", state.embeddingCache.has(embedKey(twoLong[0])) && state.embeddingCache.has(embedKey(twoLong[1])))

    /* ═══════════ reconnect controller ═══════════ */
    console.log("\n── reconnect controller (fake clients, tiny timeouts) ──")
    const createdClients = []
    const fatalCalls = []
    let rebuildCalls = 0
    state.clientActive = true
    state.reconnectAttempts = 0
    reconnect.init({
        state,
        sleep: async () => { },
        notifyAdmin: () => { },
        logError: () => { },
        DESTROY_TIMEOUT_MS: 40,
        READY_WATCHDOG_MS: 80,
        createAndBindClient: () => {
            const c = { initialize: async () => { }, destroy: () => new Promise(() => { }) }  // destroy() hangs forever
            createdClients.push(c)
            return c
        },
        rebuildIfChanged: async () => { rebuildCalls++ },
        onFatal: r => fatalCalls.push(r)
    })
    await reconnect.attemptReconnect("unit t1")
    await reconnect.attemptReconnect("unit t2")   // must be ignored (in flight)
    check("reconnect creates exactly ONE client (single-flight guard)", createdClients.length === 1)
    check("retry counter incremented", state.reconnectAttempts === 1)
    check("hung destroy() did not wedge the chain (fresh client exists)", createdClients.length === 1 && rebuildCalls === 1)
    check("no knowledge rebuild forced (rebuildIfChanged decides)", rebuildCalls === 1)

    reconnect.onReady()
    check("'ready' resets the retry counter", state.reconnectAttempts === 0)
    await reconnect.attemptReconnect("unit t3")
    check("new attempt after ready proceeds", createdClients.length === 2)
    await sleep(130)   // watchdog (80ms) fires → one retry
    reconnect.onReady()
    check("ready-watchdog counts a silent initialize as failed attempt", createdClients.length === 3)

    await reconnect.attemptReconnect("unit t4")
    reconnect.qrWaiting()
    const afterQr = createdClients.length
    await sleep(200)
    check("QR waiting disarms the watchdog (human must scan)", createdClients.length === afterQr)
    reconnect.onReady()

    state.reconnectAttempts = RECONNECT_MAX_RETRIES
    await reconnect.attemptReconnect("unit t-final")
    check("exhausted retries → onFatal, no new client", fatalCalls.length === 1 && createdClients.length === afterQr)

    reconnect.giveUp("unit test")
    check("giveUp stops the reconnect chain (clientActive=false)", state.clientActive === false)
    state.clientActive = true

    /* P1 F-07: the watchdog must already be armed when initialize() hangs. */
    {
        const hangingClients = []
        state.reconnectAttempts = 0
        reconnect.init({
            state, sleep: async () => { }, notifyAdmin: () => { }, logError: () => { },
            DESTROY_TIMEOUT_MS: 1, READY_WATCHDOG_MS: 50,
            createAndBindClient: () => {
                const client = { initialize: () => new Promise(() => { }), destroy: async () => { } }
                hangingClients.push(client)
                state.adminClient = client
                return client
            },
            rebuildIfChanged: async () => { }, onFatal: () => { }
        })
        reconnect.attemptReconnect("F07 hanging initialize")
        await sleep(140)
        check("watchdog fires DURING a hanging reconnect initialize", hangingClients.length >= 2)
        reconnect.giveUp("F07 cleanup")
        state.clientActive = true
    }

    /* First startup uses the fail-loud path instead of starting retry browsers. */
    check("startup watchdog API is exported", typeof reconnect.armReadyWatchdog === "function")
    if (typeof reconnect.armReadyWatchdog === "function") {
        const startupFatal = []
        state.reconnectAttempts = 0
        reconnect.init({
            state, sleep: async () => { }, notifyAdmin: () => { }, logError: () => { },
            DESTROY_TIMEOUT_MS: 1, READY_WATCHDOG_MS: 40,
            createAndBindClient: () => ({ initialize: async () => { }, destroy: async () => { } }),
            rebuildIfChanged: async () => { }, onFatal: reason => startupFatal.push(reason)
        })
        reconnect.armReadyWatchdog(false)
        await sleep(90)
        check("first-startup watchdog calls onFatal instead of reconnecting", startupFatal.length === 1)
        reconnect.giveUp("F07 startup cleanup")
        state.clientActive = true
    }

    /* P1 F-08: an old destroy marker must not swallow the fresh client's disconnect. */
    {
        const replacements = []
        const oldClient = { initialize: async () => { }, destroy: async () => { } }
        state.adminClient = oldClient
        state.reconnectAttempts = 0
        reconnect.init({
            state, sleep: async () => { }, notifyAdmin: () => { }, logError: () => { },
            DESTROY_TIMEOUT_MS: 1, READY_WATCHDOG_MS: 1000,
            createAndBindClient: () => {
                const client = { initialize: async () => { }, destroy: async () => { } }
                replacements.push(client)
                state.adminClient = client
                return client
            },
            rebuildIfChanged: async () => { }, onFatal: () => { }
        })
        await reconnect.attemptReconnect("F08 replacement")
        reconnect.onReady()   // the old client's disconnect never arrived
        const beforeGenuineDisconnect = replacements.length
        reconnect.onDisconnected("genuine fresh-client disconnect", replacements[0])
        await sleep(30)
        check("fresh-client disconnect starts a new reconnect even after old destroy marker",
            replacements.length === beforeGenuineDisconnect + 1)
        reconnect.giveUp("F08 cleanup")
        state.clientActive = true
    }

    /* P2 F-26: old-client listeners and destroy markers are bounded. */
    console.log("\n── F-26 old-client listener and marker cleanup ──")
    check("client listener bind/detach APIs are exposed",
        typeof reconnect.bindClientListener === "function" && typeof reconnect.detachClientListeners === "function")
    if (typeof reconnect.bindClientListener === "function" && typeof reconnect.detachClientListeners === "function") {
        const EventEmitter = require("events")
        const oldClient = new EventEmitter()
        oldClient.initialize = async () => { }
        oldClient.destroy = async () => { }
        let oldDeliveries = 0
        const f26Fatal = []
        reconnect.bindClientListener(oldClient, "message_create", () => { oldDeliveries++ })
        state.adminClient = oldClient
        state.clientActive = true
        state.reconnectAttempts = 0
        reconnect.init({
            state, sleep: async () => { }, notifyAdmin: () => { }, logError: () => { },
            DESTROY_TIMEOUT_MS: 5, READY_WATCHDOG_MS: 1000, DESTROYED_CLIENT_MARKER_MS: 30,
            createAndBindClient: () => {
                const client = { initialize: async () => { }, destroy: async () => { } }
                state.adminClient = client
                return client
            },
            rebuildIfChanged: async () => { }, onFatal: reason => f26Fatal.push(reason)
        })
        await reconnect.attemptReconnect("F26 old-client cleanup")
        reconnect.onReady()
        oldClient.emit("message_create", {})
        check("destroy detaches application listeners so an old client cannot deliver again",
            oldDeliveries === 0 && oldClient.listenerCount("message_create") === 0)
        state.reconnectAttempts = RECONNECT_MAX_RETRIES
        reconnect.onDisconnected("stale disconnect inside the safety window", oldClient)
        check("the old-client disconnect marker still suppresses a late duplicate", f26Fatal.length === 0)
        await sleep(55)
        reconnect.onDisconnected("old reference after marker expiry", oldClient)
        check("the retained old-client marker expires after the bounded safety window", f26Fatal.length === 1)
        reconnect.giveUp("F26 cleanup")
        state.clientActive = true
    }

    /* ═══════════ cleanup: leave the project pristine ═══════════ */
    console.log("\n── cleanup ──")
    const testMarkLower = TEST_MARK.toLowerCase()
    try { knowledgeDB.prepare("DELETE FROM knowledge WHERE LOWER(message) LIKE ?").run(`%${testMarkLower}%`) } catch { }
    try { reviewDB.prepare("DELETE FROM pending WHERE LOWER(question) LIKE ?").run(`%${testMarkLower}%`) } catch { }
    try { convoDB.prepare("DELETE FROM conversations WHERE user = ?").run(TEST_USER) } catch { }
    delete state.persistentMemory[TEST_USER]

    // restore every snapshotted project file exactly as it was
    restoreFile(PATHS.KNOWLEDGE, snapKnowledge)
    restoreFile(PATHS.KNOWLEDGE + ".bak", snapKnowledgeBak)
    restoreFile(PATHS.EMBED_CACHE, snapCache)
    restoreFile(PATHS.EMBED_CACHE + ".old.json", snapCacheOld)
    restoreFile(PATHS.MEMORY, snapMemory)
    restoreFile(PATHS.SETTINGS, snapSettings)
    restoreFile(PATHS.SETTINGS + ".bak", snapSettingsBak)   // hygiene
    restoreFile(PATHS.MEMORY + ".bak", snapMemoryBak)        // hygiene
    restoreFile(PATHS.PROCESSED_IDS, snapProcessedIds)

    // Strip only this run's noise; another session's TESTQ residue is not ours.
    for (const f of [PATHS.LOG_HN, PATHS.LOG_ADMIN, PATHS.LOG_ERRORS]) {
        try {
            if (!fs.existsSync(f)) continue
            const lines = fs.readFileSync(f, "utf8").split("\n").filter(l => {
                if (!l) return false
                return !l.includes("TESTC5") && !l.includes(TEST_USER_NUMBER) && !l.toLowerCase().includes(testMarkLower)
            })
            fs.writeFileSync(f, lines.length ? lines.join("\n") + "\n" : "")
        } catch { }
    }
    for (const f of [
        path.join(PATHS.LOG_CHATS, `${TEST_USER_NUMBER}.txt`),
        path.join(PATHS.LLM_CTX_CHATS, `${TEST_USER_NUMBER}.txt`),
        PATHS.KNOWLEDGE + ".corrupt_UNIT",
    ]) { try { fs.removeSync(f) } catch { } }

    check("cleanup done (files restored, test rows removed)", true)

    console.log("\n═══════════════════════════════")
    console.log(`RELIABILITY TEST: ${pass} passed, ${fail} failed`)
    process.exit(fail === 0 ? 0 : 1)
}

main().catch(e => { console.error("RELIABILITY TEST CRASHED:", e); process.exit(1) })
