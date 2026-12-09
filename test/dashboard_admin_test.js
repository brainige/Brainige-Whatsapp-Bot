"use strict"
/* Shared chat/dashboard admin behavior, isolated from all real bot files. */
const assert = require("assert/strict")
const fs = require("fs")
const os = require("os")
const path = require("path")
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
    } finally {
        if (db) { try { db.closeAllDatabases() } catch { } }
        try { process.chdir(projectRoot) } catch { }
        fs.rmSync(root, { recursive: true, force: true })
    }
    console.log(`\n${checks} dashboard admin checks passed.`)
}
main().catch(err => { console.error(err); process.exit(1) })
