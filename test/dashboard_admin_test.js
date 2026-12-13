"use strict"
/* Shared chat/dashboard admin behavior, isolated from all real bot files. */
const assert = require("assert/strict")
const fs = require("fs")
const os = require("os")
const path = require("path")
const freePort = require("./helpers/freePort")
const projectRoot = process.cwd()
const root = fs.mkdtempSync(path.join(os.tmpdir(), "brainige-dashboard-admin-"))
let db
let checks = 0
function test(name, fn) { fn(); checks++; console.log(`ok ${checks} - ${name}`) }
async function testAsync(name, fn) { await fn(); checks++; console.log(`ok ${checks} - ${name}`) }
async function main() {
    try {
        process.chdir(root)
        const config = require(path.join(projectRoot, "src/config"))
        const state = require(path.join(projectRoot, "src/state"))
        db = require(path.join(projectRoot, "src/db"))
        const admin = require(path.join(projectRoot, "src/admin"))
        const learned = []
        admin.init({
            knowledgeDB: db.knowledgeDB, convoDB: db.convoDB, reviewDB: db.reviewDB,
            reviewNext: db.reviewNext, reviewQueueCount: db.reviewQueueCount, reviewDelete: db.reviewDelete,
            learn: async (q, a) => { learned.push([q, a]); return true },
            commitKnowledge: async () => true,
            buildDigestText: () => "Synthetic digest",
            saveKnowledgeJSON: () => { }, refreshKnowledgeCache: () => { }, refreshKnowledgeCacheEmbeddings: () => { },
            isGarbage: () => false, isFiller: () => false, hasMinimumMeaningfulContent: () => true
        })
        state.selfChatId = "owner@c.us"
        state.knowledgeCache = []
        state.persistentMemory = {}
        db.convoDB.prepare("INSERT INTO conversations(user,message,direction,timestamp) VALUES(?,?,?,?)").run("123@c.us", "synthetic", "in", 1000)
        db.knowledgeDB.prepare("INSERT INTO knowledge(message,reply,uses) VALUES(?,?,?)").run("synthetic question", "synthetic answer", 3)

        test("dashboard command executor is exposed", () => {
            assert.equal(typeof admin.executeDashboardCommand, "function")
            assert.equal(typeof admin.collectStats, "function")
        })
        await testAsync("dashboard and chat share persisted settings behavior", async () => {
            const result = await admin.executeDashboardCommand("!learning on")
            assert.equal(result.handled, true)
            assert.equal(state.settings.learning, true)
            assert.equal(result.reply.includes("Learning enabled"), true)
            const replies = []
            const message = { fromMe: true, from: "owner@c.us", to: "owner@c.us", reply: async text => { replies.push(text) } }
            assert.equal(await admin.handleCommand(message, "owner@c.us", "!learning off"), true)
            assert.equal(state.settings.learning, false)
            assert.equal(replies.length, 1)
            const audit = fs.readFileSync(config.PATHS.LOG_ADMIN, "utf8")
            assert.equal(audit.includes("[DASHBOARD] !learning on"), true)
            assert.equal(audit.includes("[CMD] !learning off"), true)
        })
        await testAsync("dashboard group commands require an explicit target", async () => {
            const result = await admin.executeDashboardCommand("!group_allow")
            assert.equal(result.handled, true)
            assert.equal(result.reply.includes("Specify a group ID"), true)
        })
        await testAsync("dashboard media commands cannot use a quoted-message fallback", async () => {
            const result = await admin.executeDashboardCommand("!sendmedia synthetic.pdf")
            assert.equal(result.handled, true)
            assert.equal(result.reply.includes("No target chat"), true)
        })
        await testAsync("stats use the same helper with injectable read-only databases", async () => {
            const stats = admin.collectStats({ convoDB: db.convoDB, knowledgeDB: db.knowledgeDB, reviewDB: db.reviewDB })
            assert.equal(stats.dm_messages, 1)
            assert.equal(stats.group_messages, 0)
            assert.equal(stats.pending_review, 0)
            assert.equal(stats.top_used[0].uses, 3)
            const result = await admin.executeDashboardCommand("!stats", { convoDB: db.convoDB, knowledgeDB: db.knowledgeDB, reviewDB: db.reviewDB })
            assert.equal(result.reply.includes("DM messages        : 1"), true)
        })
        await testAsync("review approval uses the existing commit-then-delete order", async () => {
            const inserted = db.reviewAdd("synthetic pending", "synthetic answer", "test")
            const result = await admin.approveRowById(inserted.id)
            assert.equal(result.ok, true)
            assert.equal(db.reviewNext(), null)
            assert.equal((await admin.approveRowById(inserted.id)).gone, true)
        })
        await testAsync("chat rejection keeps its legacy already-missing-row behavior", async () => {
            const first = db.reviewAdd("chat missing a", "answer a", "test")
            const second = db.reviewAdd("chat missing b", "answer b", "test")
            const replies = []
            const message = { fromMe: true, from: "owner@c.us", to: "owner@c.us", reply: async text => { replies.push(text) } }
            await admin.handleCommand(message, "owner@c.us", "!review 2")
            assert.equal(db.reviewDelete(first.id), true) // disappears between listing and rejection
            await admin.handleCommand(message, "owner@c.us", "!reject 1")
            assert.equal(replies.at(-1).includes("Rejected 1"), true)
            db.reviewDelete(second.id)
        })
        await testAsync("commit success plus delete failure is surfaced as a partial mutation", async () => {
            const inserted = db.reviewAdd("delete failure probe", "answer", "test")
            admin.init({
                knowledgeDB: db.knowledgeDB, convoDB: db.convoDB, reviewDB: db.reviewDB,
                reviewNext: db.reviewNext, reviewQueueCount: db.reviewQueueCount, reviewDelete: () => false,
                learn: async () => true, commitKnowledge: async () => true,
                buildDigestText: () => "Synthetic digest", saveKnowledgeJSON: () => { },
                refreshKnowledgeCache: () => { }, refreshKnowledgeCacheEmbeddings: () => { },
                isGarbage: () => false, isFiller: () => false, hasMinimumMeaningfulContent: () => true
            })
            const result = await admin.approveRowById(inserted.id)
            assert.equal(result.committed, true)
            assert.equal(result.delete_failed, true)
            assert.equal(result.ok, false)
            assert.equal(db.reviewNext().id, inserted.id)
        })
        await testAsync("approve and reject share a per-ID mutation lock", async () => {
            const inserted = db.reviewAdd("deferred race probe", "answer", "test")
            let release
            const gate = new Promise(resolve => { release = resolve })
            let commits = 0
            admin.init({
                knowledgeDB: db.knowledgeDB, convoDB: db.convoDB, reviewDB: db.reviewDB,
                reviewNext: db.reviewNext, reviewQueueCount: db.reviewQueueCount, reviewDelete: db.reviewDelete,
                learn: async () => true, commitKnowledge: async () => { commits++; return gate },
                buildDigestText: () => "Synthetic digest", saveKnowledgeJSON: () => { },
                refreshKnowledgeCache: () => { }, refreshKnowledgeCacheEmbeddings: () => { },
                isGarbage: () => false, isFiller: () => false, hasMinimumMeaningfulContent: () => true
            })
            const approving = admin.approveRowById(inserted.id)
            await new Promise(resolve => setImmediate(resolve))
            const conflict = await admin.rejectRowById(inserted.id)
            assert.equal(conflict.busy, true)
            assert.equal(commits, 1)
            release(true)
            const approved = await approving
            assert.equal(approved.ok, true)
            assert.equal(db.reviewDB.prepare("SELECT id FROM pending WHERE id = ?").get(inserted.id), undefined)
            const second = db.reviewAdd("reverse race probe", "answer", "test")
            assert.equal((await admin.rejectRowById(second.id)).ok, true)
            const afterReject = await admin.approveRowById(second.id)
            assert.equal(afterReject.gone, true)
            assert.equal(commits, 1)
        })
        await testAsync("detailed persistence failure takes precedence over a legacy success mock", async () => {
            const inserted = db.reviewAdd("detailed failure precedence", "answer", "test")
            admin.init({
                knowledgeDB: db.knowledgeDB, convoDB: db.convoDB, reviewDB: db.reviewDB,
                reviewNext: db.reviewNext, reviewQueueCount: db.reviewQueueCount, reviewDelete: db.reviewDelete,
                learn: async () => true, commitKnowledge: async () => true,
                commitKnowledgeResult: async () => ({ ok: false, reason: "persistence" }),
                buildDigestText: () => "Synthetic digest", saveKnowledgeJSON: () => { },
                refreshKnowledgeCache: () => { }, refreshKnowledgeCacheEmbeddings: () => { },
                isGarbage: () => false, isFiller: () => false, hasMinimumMeaningfulContent: () => true
            })
            const result = await admin.approveRowById(inserted.id)
            assert.equal(result.ok, false)
            assert.equal(result.save_failed, true)
            assert.equal(db.reviewDB.prepare("SELECT id FROM pending WHERE id = ?").get(inserted.id).id, inserted.id)
            db.reviewDelete(inserted.id)
        })
        await testAsync("legacy boolean false retains pending without claiming a storage distinction", async () => {
            const inserted = db.reviewAdd("legacy failure compatibility", "answer", "test")
            admin.init({
                knowledgeDB: db.knowledgeDB, convoDB: db.convoDB, reviewDB: db.reviewDB,
                reviewNext: db.reviewNext, reviewQueueCount: db.reviewQueueCount, reviewDelete: db.reviewDelete,
                learn: async () => true, commitKnowledge: async () => false,
                buildDigestText: () => "Synthetic digest", saveKnowledgeJSON: () => { },
                refreshKnowledgeCache: () => { }, refreshKnowledgeCacheEmbeddings: () => { },
                isGarbage: () => false, isFiller: () => false, hasMinimumMeaningfulContent: () => true
            })
            const result = await admin.approveRowById(inserted.id)
            assert.equal(result.ok, false)
            assert.equal(result.save_failed, undefined)
            assert.equal(db.reviewDB.prepare("SELECT id FROM pending WHERE id = ?").get(inserted.id).id, inserted.id)
            db.reviewDelete(inserted.id)
        })
        await testAsync("failed training uses a not-saved warning instead of blaming only quality filters", async () => {
            admin.init({
                knowledgeDB: db.knowledgeDB, convoDB: db.convoDB, reviewDB: db.reviewDB,
                reviewNext: db.reviewNext, reviewQueueCount: db.reviewQueueCount, reviewDelete: db.reviewDelete,
                learn: async () => false, commitKnowledge: async () => true,
                buildDigestText: () => "Synthetic digest", saveKnowledgeJSON: () => { },
                refreshKnowledgeCache: () => { }, refreshKnowledgeCacheEmbeddings: () => { },
                isGarbage: () => false, isFiller: () => false, hasMinimumMeaningfulContent: () => true
            })
            const result = await admin.executeDashboardCommand("!train durable question|durable answer")
            assert.equal(result.handled, true)
            assert.equal(result.reply.includes("not saved"), true)
            assert.equal(result.reply.includes("knowledge.json could not be written"), true)
            assert.equal(result.reply === "⚠️ Entry rejected by quality filters.", false)
        })
        await testAsync("miss-log delete failure warns, preserves the file, and allows a real retry", async () => {
            const { MISSES_LOG } = require("../src/misses")
            require("../src/logging").logMiss("123@c.us", "synthetic retained miss", "test")
            const fsExtra = require("fs-extra")
            const original = fsExtra.removeSync
            fsExtra.removeSync = function (file, ...args) {
                if (path.resolve(file) === path.resolve(MISSES_LOG)) throw new Error("synthetic miss delete failure")
                return original.call(this, file, ...args)
            }
            let failed
            try { failed = await admin.executeDashboardCommand("!misses clear") } finally { fsExtra.removeSync = original }
            assert.equal(failed.reply.includes("not cleared"), true)
            assert.equal(fs.existsSync(MISSES_LOG), true)
            assert.equal(fs.readFileSync(config.PATHS.LOG_ERRORS, "utf8").includes("misses.clearMisses"), true)
            const cleared = await admin.executeDashboardCommand("!misses clear")
            assert.equal(cleared.reply.includes("Miss log cleared"), true)
            assert.equal(fs.existsSync(MISSES_LOG), false)
        })
        await testAsync("F-15 review write failures are typed and visible", async () => {
            assert.equal(typeof db.reviewAddResult, "function")
            const errorsBefore = fs.existsSync(config.PATHS.LOG_ERRORS) ? fs.readFileSync(config.PATHS.LOG_ERRORS, "utf8") : ""
            db.reviewDB.exec("ALTER TABLE pending RENAME TO pending_before_f15")
            db.reviewDB.exec(`CREATE TABLE pending(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                question TEXT CHECK(question NOT LIKE 'F15_FAIL%'),
                answer TEXT,
                context TEXT,
                timestamp INTEGER
            )`)
            try {
                const result = db.reviewAddResult("F15_FAIL direct", "synthetic answer", "test")
                assert.equal(result.ok, false)
                assert.equal(result.code, "review_store_unavailable")
                const notices = []
                const knowledge = require(path.join(projectRoot, "src/knowledge"))
                knowledge.init({ notifyAdmin: () => { }, notifyAdminBatched: (category, text) => notices.push(text) })
                const queued = await knowledge.queueForReview("F15_FAIL queued question", "F15 meaningful answer", "test")
                assert.equal(queued, false)
                assert.equal(notices.some(text => text.includes("not queued")), true)
                const errors = fs.readFileSync(config.PATHS.LOG_ERRORS, "utf8").slice(errorsBefore.length)
                assert.equal(errors.includes("db.reviewAdd"), true)
            } finally {
                db.reviewDB.exec("DROP TABLE pending")
                db.reviewDB.exec("ALTER TABLE pending_before_f15 RENAME TO pending")
            }
        })
        await testAsync("F-15 a closed review store never looks like an empty queue", async () => {
            db.reviewDB.close()
            const results = [
                db.reviewQueueCountResult(), db.reviewNextResult(),
                db.reviewAddResult("closed store", "answer", "test"), db.reviewDeleteResult(1)
            ]
            for (const result of results) {
                assert.equal(result.ok, false)
                assert.equal(result.code, "review_store_unavailable")
            }
            admin.init({
                knowledgeDB: db.knowledgeDB, convoDB: db.convoDB, reviewDB: db.reviewDB,
                reviewNext: db.reviewNext, reviewQueueCount: db.reviewQueueCount, reviewDelete: db.reviewDelete,
                reviewNextResult: db.reviewNextResult, reviewQueueCountResult: db.reviewQueueCountResult,
                reviewDeleteResult: db.reviewDeleteResult,
                learn: async () => true, commitKnowledge: async () => true,
                buildDigestText: () => "Synthetic digest", saveKnowledgeJSON: () => { },
                refreshKnowledgeCache: () => { }, refreshKnowledgeCacheEmbeddings: () => { },
                isGarbage: () => false, isFiller: () => false, hasMinimumMeaningfulContent: () => true
            })
            const replies = []
            const message = { fromMe: true, from: "owner@c.us", to: "owner@c.us", reply: async text => { replies.push(text) } }
            await admin.handleCommand(message, "owner@c.us", "!review")
            assert.equal(replies.at(-1).includes("unavailable"), true)
            assert.equal(replies.at(-1).includes("empty"), false)
            const stats = admin.collectStats()
            assert.equal(stats.pending_review, null)
            assert.equal(stats.review_store_available, false)
            const errors = fs.readFileSync(config.PATHS.LOG_ERRORS, "utf8")
            for (const operation of ["db.reviewQueueCount", "db.reviewNext", "db.reviewAdd", "db.reviewDelete"]) {
                assert.equal(errors.includes(operation), true)
            }
        })
        await testAsync("F-15 dashboard responses expose an unavailable remaining count", async () => {
            const dashboard = require(path.join(projectRoot, "src/dashboard"))
            const port = await freePort()
            const server = dashboard.init({
                getToken: () => "synthetic-f15-token", getPort: () => port, graceMs: 20,
                logError: () => { }, distDir: path.join(projectRoot, "src/dashboard/dist"),
                deps: {
                    paths: config.PATHS, state,
                    collectStats: admin.collectStats, collectContexts: admin.collectContexts, collectHandoffs: admin.collectHandoffs,
                    executeDashboardCommand: admin.executeDashboardCommand,
                    approveRowById: async id => ({ ok: true, id }), rejectRowById: async id => ({ ok: true, id }),
                    reviewDelete: db.reviewDelete, reviewQueueCount: db.reviewQueueCount,
                    reviewDeleteResult: db.reviewDeleteResult, reviewQueueCountResult: db.reviewQueueCountResult,
                    buildDigestText: () => "Synthetic digest", topMisses: () => [], logAdminActivity: () => { }
                }
            })
            try {
                const started = await server.start()
                const response = await fetch(`http://127.0.0.1:${started.port}/review/approve/1`, {
                    method: "POST",
                    headers: { Authorization: "Bearer synthetic-f15-token", "Content-Type": "application/json" },
                    body: "{}"
                })
                const payload = await response.json()
                assert.equal(response.status, 200)
                assert.equal(payload.ok, true)
                assert.equal(payload.remaining, null)
                assert.equal(payload.remaining_error, "review_store_unavailable")
                assert.notEqual(payload.remaining, 0)
            } finally {
                await server.stop()
            }
        })
    } finally {
        if (db) { try { db.closeAllDatabases() } catch { } }
        try { process.chdir(projectRoot) } catch { }
        fs.rmSync(root, { recursive: true, force: true })
    }
    console.log(`\n${checks} dashboard admin checks passed.`)
}
main().catch(err => { console.error(err); process.exit(1) })
