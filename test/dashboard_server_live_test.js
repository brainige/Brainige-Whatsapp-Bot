"use strict"
/* Full live HTTP/SSE contract against isolated data and a loopback server. */
const assert = require("assert/strict")
const fs = require("fs")
const http = require("http")
const os = require("os")
const path = require("path")
const crypto = require("crypto")
const freePort = require("./helpers/freePort")
const projectRoot = process.cwd()
const root = fs.mkdtempSync(path.join(os.tmpdir(), "brainige-dashboard-server-"))
const TOKEN = "synthetic-dashboard-token"
let db
let server
let checks = 0
const loggedErrors = []
const sentMedia = []
function test(name, fn) { fn(); checks++; console.log(`ok ${checks} - ${name}`) }
async function testAsync(name, fn) { await fn(); checks++; console.log(`ok ${checks} - ${name}`) }
function request(port, pathname, options = {}) {
    const method = options.method || "GET"
    const headers = { ...(options.headers || {}) }
    if (options.auth !== false) headers.Authorization = `Bearer ${TOKEN}`
    let body = null
    if (options.json !== undefined) {
        body = JSON.stringify(options.json)
        headers["Content-Type"] = "application/json"
        headers["Content-Length"] = Buffer.byteLength(body)
    } else if (options.body !== undefined) {
        body = options.body
        headers["Content-Type"] = options.contentType || "application/json"
        headers["Content-Length"] = Buffer.byteLength(body)
    }
    return new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path: pathname, method, headers, agent: false }, res => {
            let text = ""
            res.setEncoding("utf8")
            res.on("data", chunk => { text += chunk })
            res.on("end", () => {
                let json = null
                try { json = JSON.parse(text) } catch { }
                resolve({ status: res.statusCode, headers: res.headers, body: text, json })
            })
        })
        req.on("error", reject)
        req.setTimeout(4000, () => req.destroy(new Error("request timeout")))
        if (body) req.write(body)
        req.end()
    })
}
function chunkedRequest(port, pathname, body, contentType) {
    const headers = { Authorization: `Bearer ${TOKEN}` }
    if (contentType !== undefined) headers["Content-Type"] = contentType
    return new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path: pathname, method: "POST", headers, agent: false }, res => {
            let text = ""
            res.setEncoding("utf8")
            res.on("data", chunk => { text += chunk })
            res.on("end", () => {
                let json = null
                try { json = JSON.parse(text) } catch { }
                resolve({ status: res.statusCode, json, body: text })
            })
        })
        req.on("error", reject)
        req.setTimeout(4000, () => req.destroy(new Error("request timeout")))
        req.write(body)
        req.end()
    })
}
function splitJsonRequest(port, pathname, payload) {
    const body = Buffer.from(JSON.stringify(payload), "utf8")
    const emoji = Buffer.from("😀")
    const splitAt = body.indexOf(emoji) + 1 // deliberately inside its four-byte UTF-8 sequence
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: "127.0.0.1", port, path: pathname, method: "POST", agent: false,
            headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "Content-Length": body.length }
        }, res => {
            let text = ""
            res.on("data", chunk => { text += chunk })
            res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(text) }))
        })
        req.on("error", reject)
        req.write(body.subarray(0, splitAt))
        setTimeout(() => { req.write(body.subarray(splitAt)); req.end() }, 10)
    })
}
function sha(file) { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") }
function openSse(port, ticket, onEvent) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: "127.0.0.1", port, path: `/events?ticket=${encodeURIComponent(ticket)}`, agent: false }, res => {
            if (res.statusCode !== 200) { reject(new Error(`SSE status ${res.statusCode}`)); return }
            let buffer = ""
            res.on("data", chunk => {
                buffer += chunk.toString("utf8")
                let split
                while ((split = buffer.indexOf("\n\n")) >= 0) {
                    const block = buffer.slice(0, split)
                    buffer = buffer.slice(split + 2)
                    if (block.startsWith("event:")) onEvent(block, req)
                }
            })
            resolve(req)
        })
        req.on("error", reject)
        req.setTimeout(4000, () => req.destroy(new Error("SSE timeout")))
    })
}
async function main() {
    try {
        process.chdir(root)
        const config = require(path.join(projectRoot, "src/config"))
        const state = require(path.join(projectRoot, "src/state"))
        db = require(path.join(projectRoot, "src/db"))
        const admin = require(path.join(projectRoot, "src/admin"))
        const logging = require(path.join(projectRoot, "src/logging"))
        logging.setDashboardSecretProvider(() => TOKEN)
        const security = require(path.join(projectRoot, "src/security"))
        const dashboardData = require(path.join(projectRoot, "src/dashboardData"))
        const { bus, publish } = require(path.join(projectRoot, "src/eventBus"))
        const dashboard = require(path.join(projectRoot, "src/dashboard"))
        const learned = []
        admin.init({
            knowledgeDB: db.knowledgeDB, convoDB: db.convoDB, reviewDB: db.reviewDB,
            reviewNext: db.reviewNext, reviewQueueCount: db.reviewQueueCount, reviewDelete: db.reviewDelete,
            learn: async (q, a) => { learned.push([q, a]); return true },
            commitKnowledge: async q => !String(q).includes("duplicate"),
            commitKnowledgeResult: async q => String(q).includes("duplicate")
                ? { ok: false, reason: "duplicate" }
                : String(q).includes("persistence")
                    ? { ok: false, reason: "persistence" }
                    : { ok: true },
            buildDigestText: () => "Synthetic digest", saveKnowledgeJSON: () => { },
            refreshKnowledgeCache: () => { }, refreshKnowledgeCacheEmbeddings: () => { },
            isGarbage: () => false, isFiller: () => false, hasMinimumMeaningfulContent: () => true,
            sendMediaFile: async (...args) => { sentMedia.push(args) }
        })
        state.selfChatId = "owner@c.us"
        state.knowledgeCache = []
        state.persistentMemory = {}
        state.settings.groupNames = { "group-one@g.us": "Synthetic Group" }
        db.convoDB.prepare("INSERT INTO conversations(user,message,direction,timestamp) VALUES(?,?,?,?)").run("1234567890@c.us", "Synthetic DM", "in", 1000)
        db.convoDB.prepare("INSERT INTO conversations(user,message,direction,timestamp) VALUES(?,?,?,?)").run("group-one@g.us", "Synthetic group", "in", 2000)
        fs.writeFileSync(path.join(config.PATHS.LOG_CHATS, "1234567890.txt"), "7/12/2026, 10:00:00 am  [THEM → YOU ]  Synthetic DM\n")
        fs.writeFileSync(path.join(config.PATHS.LOG_GROUPS, "Synthetic Group.txt"), "7/12/2026, 10:01:00 am  [THEM → YOU ]  Synthetic group\n")
        logging.logError("synthetic", "synthetic log line", null, { quiet: true })
        fs.writeFileSync(config.PATHS.LINKS_LEDGER, JSON.stringify({ ts: new Date().toISOString(), from: "1234", chat: "dm", url: "https://synthetic.invalid", verdict: "safe" }) + "\n")
        const reviewOne = db.reviewAdd("synthetic pending one", "answer one", "test").id
        const duplicateId = db.reviewAdd("synthetic duplicate", "answer two", "test").id
        const distDir = path.join(root, "dist")
        fs.mkdirSync(path.join(distDir, "assets"), { recursive: true })
        fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html><body>Synthetic login app</body></html>")
        fs.writeFileSync(path.join(distDir, "assets", "app.js"), "console.log('synthetic')")
        const deps = {
            paths: config.PATHS, state,
            collectStats: admin.collectStats, collectContexts: admin.collectContexts, collectHandoffs: admin.collectHandoffs,
            executeDashboardCommand: admin.executeDashboardCommand, approveRowById: admin.approveRowById,
            rejectRowById: admin.rejectRowById, reviewDelete: db.reviewDelete, reviewQueueCount: db.reviewQueueCount,
            buildDigestText: () => "Synthetic digest", topMisses: require(path.join(projectRoot, "src/misses")).topMisses,
            logAdminActivity: logging.logAdminActivity
        }
        const port = await freePort()
        server = dashboard.init({ getToken: () => TOKEN, getPort: () => port, logError: (...args) => loggedErrors.push(args), distDir, deps, graceMs: 100, ticketTtlMs: 60, heartbeatMs: 20, statsTickMs: 0 })
        const started = await server.start()

        await testAsync("static login and assets are public but health stays private", async () => {
            const index = await request(port, "/", { auth: false })
            const asset = await request(port, "/assets/app.js", { auth: false })
            const health = await request(port, "/health", { auth: false })
            assert.equal(index.status, 200)
            assert.equal(asset.status, 200)
            assert.equal(health.status, 401)
            assert.equal(index.headers["content-security-policy"].includes("default-src 'self'"), true)
        })
        await testAsync("static traversal never serves a file outside dist", async () => {
            const result = await request(port, "/assets/%2e%2e/secret.txt", { auth: false })
            assert.notEqual(result.status, 200)
            assert.equal(result.body.includes("synthetic pending"), false)
        })
        await testAsync("read routes expose real isolated stores with bounded shapes", async () => {
            const stats = await request(port, "/stats")
            const review = await request(port, "/review")
            const chats = await request(port, "/chats?limit=10")
            const logs = await request(port, "/logs?file=errors.txt&limit=10")
            const vt = await request(port, "/vt?limit=10")
            const misses = await request(port, "/misses?limit=5")
            assert.equal(stats.status, 200)
            assert.equal(stats.json.digest_text, "Synthetic digest")
            assert.equal(review.json.count, 2)
            const reviewPage = await request(port, "/review?limit=1")
            assert.equal(reviewPage.json.pending.length, 1)
            assert.equal(reviewPage.json.count, 2)
            assert.equal(reviewPage.json.has_more, true)
            assert.equal(chats.json.rows.length, 2)
            assert.equal(chats.body.includes("1234567890"), false)
            assert.equal(logs.json.rows.length, 1)
            assert.equal(vt.json.rows.length, 1)
            assert.equal(misses.status, 200)
        })
        await testAsync("chat history uses an opaque existing-chat id", async () => {
            const chats = await request(port, "/chats?limit=10")
            const dm = chats.json.rows.find(row => row.kind === "dm")
            const history = await request(port, `/chats/${dm.id}?limit=80`)
            assert.equal(history.status, 200)
            assert.equal(history.json.conversation.messages[0].body, "Synthetic DM")
            assert.equal((await request(port, "/chats/../secret")).status, 404) // URL normalizes this to an unknown route, never a file read
            assert.equal((await request(port, "/chats/not-a-chat")).status, 400)
        })
        await testAsync("invalid limits, methods, JSON and body sizes fail closed", async () => {
            assert.equal((await request(port, "/misses?limit=26")).status, 400)
            assert.equal((await request(port, "/stats", { method: "POST", json: {} })).status, 405)
            assert.equal((await request(port, "/cmd/learning", { method: "POST", body: "{bad" })).status, 400)
            assert.equal((await request(port, "/cmd/learning", { method: "POST", body: "x".repeat(70000) })).status, 413)
        })
        await testAsync("chunked mutations require JSON Content-Type before any state change", async () => {
            const body = JSON.stringify({ on: true })
            const valid = await chunkedRequest(port, "/cmd/learning", body, "application/json; charset=utf-8")
            assert.equal(valid.status, 200)
            assert.equal(state.settings.learning, true)

            state.settings.learning = false
            const missing = await chunkedRequest(port, "/cmd/learning", body)
            const learningAfterMissing = state.settings.learning
            const wrong = await chunkedRequest(port, "/cmd/learning", body, "text/plain")
            const learningAfterWrong = state.settings.learning
            assert.deepEqual({
                missingStatus: missing.status,
                missingError: missing.json && missing.json.error,
                learningAfterMissing,
                wrongStatus: wrong.status,
                wrongError: wrong.json && wrong.json.error,
                learningAfterWrong
            }, {
                missingStatus: 415,
                missingError: "unsupported_media_type",
                learningAfterMissing: false,
                wrongStatus: 415,
                wrongError: "unsupported_media_type",
                learningAfterWrong: false
            })
        })
        await testAsync("every read-only GET leaves the source databases byte-identical", async () => {
            const files = [config.PATHS.CONVO_DB, config.PATHS.REVIEW_DB, config.PATHS.KNOW_DB]
            const before = files.map(sha)
            for (const route of ["/stats", "/review", "/misses", "/chats", "/logs?file=errors.txt", "/vt"])
                assert.equal((await request(port, route)).status, 200)
            assert.deepEqual(files.map(sha), before)
        })
        await testAsync("review approve, duplicate, reject, missing, and batch rules hold", async () => {
            const approved = await request(port, `/review/approve/${reviewOne}`, { method: "POST", json: {} })
            assert.equal(approved.status, 200)
            assert.equal(approved.json.ok, true)
            const duplicate = await request(port, `/review/approve/${duplicateId}`, { method: "POST", json: {} })
            assert.equal(duplicate.status, 409)
            assert.equal(duplicate.json.ok, false)
            assert.equal(db.reviewQueueCount(), 1)
            const rejected = await request(port, `/review/reject/${duplicateId}`, { method: "POST", json: {} })
            assert.equal(rejected.status, 200)
            assert.equal(rejected.json.rejected_id, duplicateId)
            assert.equal(Object.prototype.hasOwnProperty.call(rejected.json, "rejectd_id"), false)
            assert.equal((await request(port, `/review/reject/${duplicateId}`, { method: "POST", json: {} })).status, 404)
            const a = db.reviewAdd("batch a", "answer a", "test").id
            const b = db.reviewAdd("batch b", "answer b", "test").id
            const batch = await request(port, "/review/reject-batch", { method: "POST", json: { ids: [a, b] } })
            assert.equal(batch.status, 200)
            assert.equal(batch.json.results.every(row => row.ok), true)
            assert.equal((await request(port, "/review/approve/999999", { method: "POST", json: {} })).status, 404)
        })
        await testAsync("review partial deletion is a loud 500 with ID-level audit", async () => {
            const inserted = db.reviewAdd("server delete failure", "answer", "test").id
            const original = deps.approveRowById
            deps.approveRowById = async () => ({ ok: false, committed: true, delete_failed: true })
            let result
            try { result = await request(port, `/review/approve/${inserted}`, { method: "POST", json: {} }) }
            finally { deps.approveRowById = original }
            assert.equal(result.status, 500)
            assert.equal(result.json.error, "committed_delete_failed")
            assert.equal(result.json.committed, true)
            assert.equal(db.reviewDB.prepare("SELECT id FROM pending WHERE id = ?").get(inserted).id, inserted)
            const audit = fs.readFileSync(config.PATHS.LOG_ADMIN, "utf8")
            assert.equal(audit.includes(`review approve id=${inserted} result=committed_delete_failed`), true)
            db.reviewDelete(inserted)
        })
        await testAsync("review persistence failure is a loud 500 and retains the pending row", async () => {
            const inserted = db.reviewAdd("server persistence failure", "answer", "test").id
            const result = await request(port, `/review/approve/${inserted}`, { method: "POST", json: {} })
            assert.equal(result.status, 500)
            assert.equal(result.json.error, "commit_failed_persistence")
            assert.equal(result.json.committed, undefined)
            assert.equal(result.json.remaining, 1)
            assert.equal(db.reviewDB.prepare("SELECT id FROM pending WHERE id = ?").get(inserted).id, inserted)
            const audit = fs.readFileSync(config.PATHS.LOG_ADMIN, "utf8")
            assert.equal(audit.includes(`review approve id=${inserted} result=commit_failed_persistence`), true)
            db.reviewDelete(inserted)
        })
        await testAsync("review batches preserve success, duplicate, persistence, and missing outcomes", async () => {
            const success = db.reviewAdd("batch success", "answer", "test").id
            const duplicate = db.reviewAdd("batch duplicate", "answer", "test").id
            const persistence = db.reviewAdd("batch persistence", "answer", "test").id
            const result = await request(port, "/review/approve-batch", { method: "POST", json: { ids: [success, duplicate, persistence, 999998] } })
            assert.equal(result.status, 200)
            assert.deepEqual(result.json.results.map(row => row.ok ? "committed" : row.reason), [
                "committed", "commit_failed_duplicate", "commit_failed_persistence", "not_found"
            ])
            assert.equal(result.json.committed, 1)
            assert.equal(result.json.remaining, 2)
            assert.equal(db.reviewDB.prepare("SELECT id FROM pending WHERE id = ?").get(success), undefined)
            assert.equal(db.reviewDB.prepare("SELECT id FROM pending WHERE id = ?").get(duplicate).id, duplicate)
            assert.equal(db.reviewDB.prepare("SELECT id FROM pending WHERE id = ?").get(persistence).id, persistence)
        })
        await testAsync("admin routes execute shared behavior and require valid fields", async () => {
            const learning = await request(port, "/cmd/learning", { method: "POST", json: { on: true } })
            assert.equal(learning.status, 200)
            assert.equal(state.settings.learning, true)
            const trained = await request(port, "/kb/train", { method: "POST", json: { q: "synthetic train", a: "synthetic answer" } })
            assert.equal(trained.status, 200)
            assert.equal(learned.length, 1)
            assert.equal((await request(port, "/kb/clean", { method: "POST", json: {} })).status, 400)
            assert.equal((await request(port, "/misses/clear", { method: "POST", json: {} })).status, 400)
            assert.equal((await request(port, "/lists/groups", { method: "POST", json: { id: "group-one@g.us", action: "allow" } })).status, 200)
            assert.equal(state.settings.groupWhitelist.includes("group-one@g.us"), true)
            assert.equal((await request(port, "/media/send", { method: "POST", json: { chatId: "bad", filePath: "x" } })).status, 400)
            assert.equal((await request(port, "/cmd/learning", { method: "POST", json: { on: true, extra: true } })).status, 400)
            const audit = fs.readFileSync(config.PATHS.LOG_ADMIN, "utf8")
            assert.equal(audit.includes("[DASHBOARD] !learning on"), true)
        })
        await testAsync("mutations reject and redact the configured dashboard token", async () => {
            const before = learned.length
            const rejected = await request(port, "/kb/train", { method: "POST", json: { q: TOKEN, a: "safe answer" } })
            assert.equal(rejected.status, 400)
            assert.equal(rejected.json.error, "secret_in_input")
            assert.equal(learned.length, before)
            logging.logAdminActivity(`synthetic token probe ${TOKEN}`)
            const original = deps.executeDashboardCommand
            deps.executeDashboardCommand = async () => ({ handled: true, command: `!train ${TOKEN}|x`, reply: `reply ${TOKEN}`, replies: [`message ${TOKEN}`] })
            let result
            try { result = await request(port, "/cmd/help", { method: "POST", json: {} }) }
            finally { deps.executeDashboardCommand = original }
            assert.equal(result.status, 200)
            assert.equal(result.body.includes(TOKEN), false)
            assert.equal(result.body.includes("[redacted]"), true)
            const audit = fs.readFileSync(config.PATHS.LOG_ADMIN, "utf8")
            assert.equal(audit.includes(TOKEN), false)
            assert.equal(audit.includes("synthetic token probe [redacted]"), true)
        })
        await testAsync("split UTF-8 chunks preserve Bengali and emoji exactly", async () => {
            const payload = { q: "Bengali কি 😀", a: "উত্তর 😀" }
            const result = await splitJsonRequest(port, "/kb/train", payload)
            assert.equal(result.status, 200)
            assert.deepEqual(learned.at(-1), [payload.q, payload.a])
        })
        await testAsync("media success reaches the fake sender without WhatsApp", async () => {
            const file = path.join(root, "synthetic.pdf")
            fs.writeFileSync(file, "synthetic media")
            const result = await request(port, "/media/send", {
                method: "POST", json: { chatId: "1234567890@c.us", filePath: file, caption: "Caption 😀" }
            })
            assert.equal(result.status, 200)
            assert.equal(sentMedia.length, 1)
            assert.equal(sentMedia[0][1], "1234567890@c.us")
            assert.equal(sentMedia[0][2], file)
            assert.equal(sentMedia[0][3], "Caption 😀")
        })
        await testAsync("unexpected backend exceptions become logged generic 500s", async () => {
            const original = deps.topMisses
            const before = loggedErrors.length
            deps.topMisses = () => { throw new Error("synthetic SQLite failure") }
            let result
            try { result = await request(port, "/misses") }
            finally { deps.topMisses = original }
            assert.equal(result.status, 500)
            assert.equal(result.json.error, "internal_error")
            assert.equal(loggedErrors.length > before, true)
        })
        await testAsync("SSE tickets are single-use and chat events arrive live", async () => {
            assert.equal((await request(port, "/events?ticket=wrong", { auth: false })).status, 401)
            const ticket = await request(port, "/events/ticket", { method: "POST", json: {} })
            assert.equal(ticket.status, 200)
            const seen = []
            const req = await openSse(port, ticket.json.ticket, block => seen.push(block))
            logging.logIncoming("1234567890@c.us", "Synthetic SSE", null, null, null)
            await new Promise(resolve => setTimeout(resolve, 80))
            req.destroy()
            const block = seen.find(row => row.includes("event: chat") && row.includes("Synthetic SSE"))
            assert.equal(!!block, true)
            const eventPayload = JSON.parse(block.split("\n").find(row => row.startsWith("data:")).slice(5).trim())
            const chats = await request(port, "/chats?limit=10")
            const dm = chats.json.rows.find(row => row.kind === "dm")
            const history = await request(port, `/chats/${dm.id}?limit=80`)
            const stored = history.json.conversation.messages.find(row => row.body === "Synthetic SSE")
            assert.equal(eventPayload.message.id, stored.id)
            logging.logIncoming("1234567890@c.us", "Another synthetic SSE", null, null, null)
            const refreshed = await request(port, `/chats/${dm.id}?limit=80`)
            assert.equal(refreshed.json.conversation.messages.find(row => row.body === "Synthetic SSE").id, stored.id)
            assert.equal((await request(port, `/events?ticket=${encodeURIComponent(ticket.json.ticket)}`, { auth: false })).status, 401)
        })
        await testAsync("SSE tickets expire and are never audited", async () => {
            const ticket = await request(port, "/events/ticket", { method: "POST", json: {} })
            await new Promise(resolve => setTimeout(resolve, 90))
            assert.equal((await request(port, `/events?ticket=${encodeURIComponent(ticket.json.ticket)}`, { auth: false })).status, 401)
            assert.equal(fs.readFileSync(config.PATHS.LOG_ADMIN, "utf8").includes(ticket.json.ticket), false)
        })
        await testAsync("log and VT writer offsets match HTTP source IDs", async () => {
            let rawLog
            bus.once("log:errors", payload => { rawLog = payload })
            logging.logError("synthetic-offset", "synthetic stable log", null, { quiet: true })
            const expectedLogId = dashboardData.sourceId("log:errors.txt", rawLog.sourceOffset, rawLog.line)
            const logs = await request(port, "/logs?file=errors.txt&limit=500")
            assert.equal(logs.json.rows.find(row => row.message === rawLog.line).id, expectedLogId)
            let rawVt
            bus.once("vt", payload => { rawVt = payload })
            security.appendLinkLedger(security.buildLinkEntry("https://offset.invalid", "1234", "Synthetic", "dm", "", "safe"))
            const expectedVtId = dashboardData.sourceId("vt", rawVt.sourceOffset, rawVt.line)
            const vt = await request(port, "/vt?limit=500")
            assert.equal(vt.json.rows.find(row => row.url === "https://offset.invalid").id, expectedVtId)
        })
        await testAsync("slow or throwing SSE clients are isolated and disconnected", async () => {
            const makeRes = behavior => ({
                writableLength: 0, writableEnded: false, destroyed: false, writes: [], ended: false,
                write(chunk) { this.writes.push(chunk); if (behavior === "throw") throw new Error("synthetic write"); return behavior !== "slow" },
                end() { this.ended = true; this.writableEnded = true }
            })
            const slow = makeRes("slow")
            const healthy = makeRes("healthy")
            const throwing = makeRes("throw")
            const ctx = { streams: new Set([slow, healthy, throwing]), deps: { state: { settings: {} } } }
            assert.doesNotThrow(() => dashboard.broadcast(ctx, "stats_tick", { ts: "synthetic" }))
            assert.equal(slow.ended, true)
            assert.equal(throwing.ended, true)
            assert.equal(ctx.streams.has(slow), false)
            assert.equal(ctx.streams.has(throwing), false)
            assert.equal(ctx.streams.has(healthy), true)
            assert.equal(healthy.writes.length > 0, true)
            assert.equal(dashboard.writeSse(makeRes("throw"), "stats_tick", {}), "error")
        })
        await testAsync("admin route builder covers all 32 non-review command forms", async () => {
            const cases = [
                ["/cmd/help", {}, "!help"], ["/cmd/pause", {}, "!pause"], ["/cmd/resume", {}, "!resume"],
                ["/cmd/learning", { on: true }, "!learning on"], ["/cmd/learning", { on: false }, "!learning off"],
                ["/cmd/debug", { on: true }, "!debug on"], ["/cmd/debug", { on: false }, "!debug off"],
                ["/cmd/dryrun", { on: true }, "!dryrun on"], ["/cmd/dryrun", { on: false }, "!dryrun off"],
                ["/cmd/quiet", { on: true }, "!quiet on"], ["/cmd/quiet", { on: false }, "!quiet off"],
                ["/cmd/digest", {}, "!digest"], ["/cmd/stats", {}, "!stats"], ["/cmd/context", {}, "!context"],
                ["/kb/train", { q: "q", a: "a" }, "!train q|a"], ["/kb/forget", { q: "q" }, "!forget q"],
                ["/kb/correct", { old: "old", new: "new" }, "!correct old|new"],
                ["/kb/export", {}, "!export_kb"], ["/kb/backup", {}, "!backup"],
                ["/kb/clean", { confirm: "CLEAN" }, "!clean_knowledge"],
                ["/lists/blacklist", { target: "123@c.us", action: "add" }, "!blacklist 123@c.us"],
                ["/lists/blacklist", { target: "123@c.us", action: "remove" }, "!whitelist 123@c.us"],
                ["/lists/learnblock", { target: "123@c.us", action: "add" }, "!learn_block 123@c.us"],
                ["/lists/learnblock", { target: "123@c.us", action: "remove" }, "!learn_allow 123@c.us"],
                ["/lists/groups", { id: "group@g.us", action: "allow" }, "!group_allow group@g.us"],
                ["/lists/groups", { id: "group@g.us", action: "block" }, "!group_block group@g.us"],
                ["/cmd/changet", { target: "global", seconds: 300 }, "!changet global 300"],
                ["/cmd/dnd", { start: "23:00", end: "07:00" }, "!dnd_set 23:00 07:00"],
                ["/cmd/dnd_off", {}, "!dnd_off"], ["/cmd/misses", {}, "!misses"],
                ["/misses/clear", { confirm: "CLEAR" }, "!misses clear"],
                ["/media/send", { chatId: "123@c.us", filePath: "file.pdf", caption: "caption" }, "!sendmedia 123@c.us file.pdf caption"]
            ]
            assert.equal(dashboard.ADMIN_ROUTE_COUNT, 32)
            assert.equal(cases.length, 32)
            for (const [route, body, expected] of cases) assert.equal(dashboard.buildAdminCommand(route, body), expected, `${route} ${expected}`)
        })
        await testAsync("shutdown lets a slow in-flight body finish before DB close", async () => {
            const body = Buffer.from(JSON.stringify({ on: true }))
            let responseStatus = 0
            const response = new Promise((resolve, reject) => {
                const req = http.request({
                    host: "127.0.0.1", port, path: "/cmd/learning", method: "POST", agent: false,
                    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "Content-Length": body.length }
                }, res => { res.resume(); res.on("end", () => { responseStatus = res.statusCode; resolve() }) })
                req.on("error", reject)
                req.write(body.subarray(0, 3))
                setTimeout(() => { req.write(body.subarray(3)); req.end() }, 40)
            })
            await new Promise(resolve => setTimeout(resolve, 10))
            const stopping = server.stop()
            await Promise.all([response, stopping])
            assert.equal(responseStatus, 200)
        })
        console.log(`\n${checks} live dashboard server checks passed.`)
    } finally {
        if (server) { try { await server.stop() } catch { } }
        if (db) { try { db.closeAllDatabases() } catch { } }
        try { process.chdir(projectRoot) } catch { }
        fs.rmSync(root, { recursive: true, force: true })
    }
}
main().catch(err => { console.error(err); process.exit(1) })
