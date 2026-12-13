"use strict"
/* F-19/F-20/F-21 resource regressions. Synthetic files/DBs only; no project
   runtime data, real .env, WhatsApp, external service, or network target. */
const assert = require("assert/strict")
const fs = require("fs")
const os = require("os")
const path = require("path")
const Database = require("better-sqlite3")
const data = require("../src/dashboardData")
const dashboard = require("../src/dashboard")
const { publish } = require("../src/eventBus")
const freePort = require("./helpers/freePort")

const TOKEN = "synthetic-dashboard-resource-token"
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let passed = 0
let failed = 0
async function test(name, fn) {
    try {
        await fn()
        passed++
        console.log(`ok ${passed + failed} - ${name}`)
    } catch (err) {
        failed++
        console.error(`not ok ${passed + failed} - ${name}: ${err.message}`)
    }
}
function makePaths(root) {
    const logs = path.join(root, "logs")
    const memory = path.join(root, "memory")
    fs.mkdirSync(path.join(logs, "chats"), { recursive: true })
    fs.mkdirSync(path.join(logs, "groups"), { recursive: true })
    fs.mkdirSync(memory, { recursive: true })
    return {
        LOG_ERRORS: path.join(logs, "errors.txt"),
        LOG_ADMIN: path.join(logs, "admin.txt"),
        LOG_HN: path.join(logs, "human_needed.txt"),
        LOG_CHATS: path.join(logs, "chats"),
        LOG_GROUPS: path.join(logs, "groups"),
        LINKS_LEDGER: path.join(memory, "links.jsonl"),
        CONVO_DB: path.join(memory, "conversations.db"),
        REVIEW_DB: path.join(memory, "review.db"),
        KNOW_DB: path.join(memory, "knowledge.db")
    }
}
function seedDbs(paths) {
    const convo = new Database(paths.CONVO_DB)
    convo.exec("CREATE TABLE conversations(id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT, message TEXT, direction TEXT DEFAULT 'in', timestamp INTEGER)")
    convo.exec("CREATE INDEX idx_convo_user_ts ON conversations(user, timestamp)")
    const add = convo.prepare("INSERT INTO conversations(user,message,direction,timestamp) VALUES(?,?,?,?)")
    add.run("1000000001@c.us", "older DM", "in", 1000)
    add.run("1000000001@c.us", "latest DM", "out", 3000)
    add.run("1000000002@c.us", "second DM", "in", 2000)
    add.run("group-one@g.us", "latest group", "in", 4000)
    convo.close()
    const review = new Database(paths.REVIEW_DB)
    review.exec("CREATE TABLE pending(id INTEGER PRIMARY KEY AUTOINCREMENT, question TEXT, answer TEXT, context TEXT, timestamp INTEGER)")
    review.close()
    const knowledge = new Database(paths.KNOW_DB)
    knowledge.exec("CREATE TABLE knowledge(id INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT UNIQUE, reply TEXT, vector TEXT, embedding BLOB, uses INTEGER DEFAULT 0)")
    knowledge.close()
}
async function api(port, route) {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        headers: { Authorization: `Bearer ${TOKEN}` }
    })
    return { status: response.status, body: await response.json() }
}
async function withStatsServer(paths, options, fn) {
    let collectCalls = 0
    const port = await freePort()
    const instance = dashboard.init({
        getToken: () => TOKEN,
        getPort: () => port,
        statsCacheMs: options.statsCacheMs,
        heartbeatMs: 0,
        statsTickMs: 0,
        logError: () => { },
        deps: {
            paths,
            state: { settings: { groupNames: {} }, hasEverReady: false, clientActive: false },
            collectStats(readDbs) {
                collectCalls++
                return {
                    collectCalls,
                    conversations: readDbs.convoDB.prepare("SELECT COUNT(*) AS c FROM conversations").get().c
                }
            },
            buildDigestText: () => "synthetic digest",
            collectContexts: () => [],
            collectHandoffs: () => [],
            reviewQueueCount: () => 0,
            topMisses: () => [],
            logAdminActivity: () => { },
            executeDashboardCommand: async () => ({ handled: false, replies: [] })
        }
    })
    const started = await instance.start()
    assert.equal(started.started, true)
    try { await fn(started.port, () => collectCalls) }
    finally { await instance.stop() }
}
function countedDb(db, counter) {
    return {
        prepare(sql) {
            const statement = db.prepare(sql)
            return {
                all(...args) { counter.reads++; return statement.all(...args) },
                get(...args) { counter.reads++; return statement.get(...args) }
            }
        }
    }
}

async function main() {
    const scratch = process.env.TMPDIR || os.tmpdir()
    const root = fs.mkdtempSync(path.join(scratch, "brainige-dashboard-resource-"))
    const paths = makePaths(root)
    let convo
    try {
        seedDbs(paths)
        fs.writeFileSync(paths.LOG_ERRORS, "2026-12-07T00:00:00.000Z  [test]  old line\n2026-12-07T00:01:00.000Z  [test]  newest ERROR line\n")
        fs.writeFileSync(paths.LINKS_LEDGER,
            JSON.stringify({ ts: "2026-12-07T00:00:00.000Z", from: "1234", chat: "dm", url: "https://safe.invalid", verdict: "safe" }) + "\n" +
            JSON.stringify({ ts: "2026-12-07T00:01:00.000Z", from: "1234", chat: "group", url: "https://bad.invalid", verdict: "malicious" }) + "\n")
        fs.writeFileSync(path.join(paths.LOG_CHATS, "1000000001.txt"),
            "7/12/2026, 10:00:00 am  [THEM → YOU ]  older DM\n7/12/2026, 10:00:05 am  [BOT  → THEM]  latest DM\n")

        await test("F-19 unchanged Status refreshes reuse one stats collection", async () => {
            await withStatsServer(paths, { statsCacheMs: 1000 }, async (port, calls) => {
                const first = await api(port, "/stats")
                const second = await api(port, "/stats")
                assert.equal(first.status, 200)
                assert.equal(second.status, 200)
                assert.equal(calls(), 1)
                assert.equal(second.body.stats_cache.cached, true)
                assert.equal(second.body.stats_cache.ttl_ms, 1000)
            })
        })
        await test("F-19 a relevant event invalidates the cached stats immediately", async () => {
            await withStatsServer(paths, { statsCacheMs: 1000 }, async (port, calls) => {
                await api(port, "/stats")
                publish("review", { action: "added", id: 123, deduped: false })
                const refreshed = await api(port, "/stats")
                assert.equal(calls(), 2)
                assert.equal(refreshed.body.stats_cache.cached, false)
            })
        })
        await test("F-19 the explicit freshness limit expires cleanly", async () => {
            await withStatsServer(paths, { statsCacheMs: 40 }, async (port, calls) => {
                await api(port, "/stats")
                await sleep(70)
                const refreshed = await api(port, "/stats")
                assert.equal(calls(), 2)
                assert.equal(refreshed.body.stats_cache.cached, false)
                assert.equal(refreshed.body.stats_cache.ttl_ms, 40)
            })
        })

        await test("F-20 HTTP log and chat-history routes do not need synchronous tail reads", async () => {
            await withStatsServer(paths, { statsCacheMs: 1000 }, async port => {
                const list = await api(port, "/chats?limit=5")
                const dm = list.body.rows.find(row => row.kind === "dm")
                const originalOpenSync = fs.openSync
                let logResponse
                let historyResponse
                try {
                    fs.openSync = () => { throw new Error("synchronous tail read blocked") }
                    logResponse = await api(port, "/logs?file=errors.txt&limit=1")
                    historyResponse = await api(port, `/chats/${dm.id}?limit=2`)
                } finally { fs.openSync = originalOpenSync }
                assert.equal(logResponse.status, 200)
                assert.equal(logResponse.body.rows[0].message.includes("newest ERROR line"), true)
                assert.equal(historyResponse.status, 200)
                assert.equal(historyResponse.body.conversation.messages.length, 2)
            })
        })
        await test("F-20 async log and VT results match the legacy readers", async () => {
            assert.equal(typeof data.readLogAsync, "function")
            assert.equal(typeof data.readVtAsync, "function")
            const [log, vt] = await Promise.all([data.readLogAsync(paths, "errors.txt", 1), data.readVtAsync(paths, 2)])
            assert.deepEqual(log, data.readLog(paths, "errors.txt", 1))
            assert.deepEqual(vt, data.readVt(paths, 2))
        })
        await test("F-20 identical in-flight tail reads coalesce and yield the event loop", async () => {
            assert.equal(typeof data.readTailEntriesAsync, "function")
            const file = path.join(root, "large.log")
            fs.writeFileSync(file, Array.from({ length: 200 }, (_, i) => `line-${i}`).join("\n") + "\n")
            const originalOpen = fs.promises.open
            let opens = 0
            let yielded = false
            let first
            let second
            try {
                fs.promises.open = async (...args) => {
                    opens++
                    await sleep(20)
                    return originalOpen(...args)
                }
                first = data.readTailEntriesAsync(file, 10)
                second = data.readTailEntriesAsync(file, 10)
                await new Promise(resolve => setImmediate(() => { yielded = true; resolve() }))
            } finally { fs.promises.open = originalOpen }
            const [a, b] = await Promise.all([first, second])
            assert.equal(yielded, true)
            assert.equal(opens, 1)
            assert.deepEqual(a, b)
            assert.equal(a[0].line, "line-199")
        })

        await test("F-21 chat previews, counts, and since filtering stay correct", async () => {
            convo = new Database(paths.CONVO_DB, { readonly: true })
            const all = data.listChats(convo, { paths, groupNames: { "group-one@g.us": "Group One" }, limit: 10 })
            const dm = all.rows.find(row => row.name.startsWith("DM"))
            assert.equal(dm.preview, "latest DM")
            assert.equal(dm.direction, "you")
            assert.equal(dm.messageCount, 2)
            assert.equal(all.rows[0].preview, "latest group")
            const filtered = data.listChats(convo, { paths, since: 2500, limit: 10 })
            assert.equal(filtered.rows.length, 2)
            assert.equal(filtered.rows.every(row => row.timestamp > 2500), true)
        })
        await test("F-21 one set-based statement replaces the per-chat query pattern", async () => {
            const counter = { reads: 0 }
            const result = data.listChats(countedDb(convo, counter), { paths, limit: 10 })
            assert.equal(result.rows.length, 3)
            assert.equal(counter.reads, 1)
        })
        await test("F-21 large synthetic chat pages keep one read and report real p95", async () => {
            const writable = new Database(paths.CONVO_DB)
            const add = writable.prepare("INSERT INTO conversations(user,message,direction,timestamp) VALUES(?,?,?,?)")
            writable.transaction(() => {
                for (let chat = 0; chat < 100; chat++) {
                    for (let msg = 0; msg < 50; msg++) add.run(`${2000000000 + chat}@c.us`, `message-${msg}`, msg % 2 ? "out" : "in", 10000 + chat * 100 + msg)
                }
            })()
            writable.close()
            const timings = []
            for (let run = 0; run < 9; run++) {
                const counter = { reads: 0 }
                const started = process.hrtime.bigint()
                const result = data.listChats(countedDb(convo, counter), { paths, limit: 100 })
                timings.push(Number(process.hrtime.bigint() - started) / 1000000)
                assert.equal(result.rows.length, 100)
                assert.equal(counter.reads, 1)
            }
            timings.sort((a, b) => a - b)
            const p95 = timings[Math.min(timings.length - 1, Math.ceil(timings.length * 0.95) - 1)]
            console.log(`  synthetic /chats p95: ${p95.toFixed(2)} ms (5,004 messages, 100-chat page)`)
            assert.equal(Number.isFinite(p95) && p95 < 1000, true)
        })
    } finally {
        if (convo) { try { convo.close() } catch { } }
        fs.rmSync(root, { recursive: true, force: true })
    }
    console.log(`\nDASHBOARD RESOURCE TEST: ${passed} passed, ${failed} failed`)
    if (failed) process.exitCode = 1
}

main().catch(err => { console.error(err); process.exitCode = 1 })
