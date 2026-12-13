"use strict"
/* Consistent, fail-closed backups using better-sqlite3's documented online
   backup API. Isolated temporary stores only; no real data or WhatsApp. */
const assert = require("assert/strict")
const fs = require("fs-extra")
const os = require("os")
const path = require("path")
const projectRoot = process.cwd()
const root = fs.mkdtempSync(path.join(os.tmpdir(), "brainige-backup-durability-"))
let db
let checks = 0
async function testAsync(name, fn) { await fn(); checks++; console.log(`ok ${checks} - ${name}`) }

async function main() {
    process.chdir(root)
    process.env.ADMIN = "owner@c.us"
    const config = require(path.join(projectRoot, "src/config"))
    const state = require(path.join(projectRoot, "src/state"))
    db = require(path.join(projectRoot, "src/db"))
    const Database = require(path.join(projectRoot, "node_modules/better-sqlite3"))
    const admin = require(path.join(projectRoot, "src/admin"))
    admin.init({
        knowledgeDB: db.knowledgeDB, convoDB: db.convoDB, reviewDB: db.reviewDB,
        reviewNext: db.reviewNext, reviewQueueCount: db.reviewQueueCount, reviewDelete: db.reviewDelete,
        learn: async () => true, commitKnowledge: async () => true, commitKnowledgeResult: async () => ({ ok: true }),
        buildDigestText: () => "Synthetic digest", saveKnowledgeJSON: () => true,
        refreshKnowledgeCache: () => { }, refreshKnowledgeCacheEmbeddings: () => { },
        isGarbage: () => false, isFiller: () => false, hasMinimumMeaningfulContent: () => true
    })
    state.selfChatId = "owner@c.us"
    state.adminClient = { fake: true }
    state.embedReady = false
    state.persistentMemory = {}
    state.knowledge.entries = []
    state.knowledgeCache = []

    function resetFixture() {
        for (const entry of fs.readdirSync(config.PATHS.LOG_BACKUPS)) fs.removeSync(path.join(config.PATHS.LOG_BACKUPS, entry))
        db.convoDB.prepare("DELETE FROM conversations").run()
    }
    function backupEntries() { return fs.readdirSync(config.PATHS.LOG_BACKUPS).sort() }
    function insertConversation(marker) {
        db.convoDB.prepare("INSERT INTO conversations(user,message,direction,timestamp) VALUES(?,?,?,?)").run(
            "123@c.us", marker, "in", Date.now()
        )
    }
    function assertBackupContains(marker) {
        const entries = backupEntries()
        assert.equal(entries.length, 1)
        assert.equal(entries[0].endsWith(".tmp"), false)
        const dir = path.join(config.PATHS.LOG_BACKUPS, entries[0])
        assert.deepEqual(fs.readdirSync(dir).sort(), ["conversations.db", "knowledge.json", "settings.json"])
        const copy = new Database(path.join(dir, "conversations.db"), { readonly: true, fileMustExist: true })
        try {
            assert.equal(copy.prepare("SELECT message FROM conversations WHERE message = ?").get(marker).message, marker)
        } finally { copy.close() }
    }
    async function runCommand(adapter) {
        if (adapter === "dashboard") {
            const result = await admin.executeDashboardCommand("!backup")
            assert.equal(result.handled, true)
            return result.reply
        }
        const replies = []
        const message = { fromMe: true, from: "owner@c.us", to: "owner@c.us", reply: async text => { replies.push(text) } }
        assert.equal(await admin.handleCommand(message, "owner@c.us", "!backup"), true)
        return replies.join(" ")
    }

    for (const adapter of ["chat", "dashboard"]) {
        await testAsync(`${adapter}: online backup includes a row behind a held WAL reader`, async () => {
            resetFixture()
            const reader = new Database(config.PATHS.CONVO_DB, { readonly: true, fileMustExist: true })
            try {
                reader.exec("BEGIN")
                reader.prepare("SELECT COUNT(*) AS c FROM conversations").get()
                const marker = `latest WAL row through ${adapter}`
                insertConversation(marker)
                const reply = await runCommand(adapter)
                assert.equal(reply.includes("Backed up"), true)
                assertBackupContains(marker)
            } finally {
                try { reader.close() } catch { }
            }
        })
    }

    await testAsync("online-backup rejection is loud and leaves no complete-looking folder", async () => {
        resetFixture()
        insertConversation("source row survives backup failure")
        const original = db.convoDB.backup
        db.convoDB.backup = async () => { throw new Error("synthetic online-backup failure") }
        let reply
        try { reply = await runCommand("dashboard") } finally { db.convoDB.backup = original }
        assert.equal(reply.includes("Backup failed"), true)
        assert.equal(reply.includes("Backed up"), false)
        assert.deepEqual(backupEntries(), [])
        assert.equal(db.convoDB.prepare("SELECT message FROM conversations WHERE message = ?").get("source row survives backup failure").message, "source row survives backup failure")
        assert.equal(fs.readFileSync(config.PATHS.LOG_ERRORS, "utf8").includes("admin.backup"), true)
    })

    await testAsync("file-copy failure is handled and cleans the staging folder", async () => {
        resetFixture()
        const original = fs.copySync
        fs.copySync = function (source, ...args) {
            if (path.resolve(source) === path.resolve(config.PATHS.KNOWLEDGE)) throw new Error("synthetic backup copy failure")
            return original.call(this, source, ...args)
        }
        let reply
        try { reply = await runCommand("dashboard") } finally { fs.copySync = original }
        assert.equal(reply.includes("Backup failed"), true)
        assert.deepEqual(backupEntries(), [])
    })

    await testAsync("final-rename failure removes staging and never claims success", async () => {
        resetFixture()
        const original = fs.moveSync
        fs.moveSync = function (source, destination, ...args) {
            if (path.resolve(destination).startsWith(path.resolve(config.PATHS.LOG_BACKUPS) + path.sep) && String(source).endsWith(".tmp")) {
                throw new Error("synthetic final-backup rename failure")
            }
            return original.call(this, source, destination, ...args)
        }
        let reply
        try { reply = await runCommand("dashboard") } finally { fs.moveSync = original }
        assert.equal(reply.includes("Backup failed"), true)
        assert.deepEqual(backupEntries(), [])
    })
}

main().catch(err => { console.error(err); process.exitCode = 1 }).finally(async () => {
    if (db) { try { db.closeAllDatabases() } catch { } }
    try { process.chdir(projectRoot) } catch { }
    fs.rmSync(root, { recursive: true, force: true })
    console.log(`\n${checks} backup durability checks passed.`)
})
