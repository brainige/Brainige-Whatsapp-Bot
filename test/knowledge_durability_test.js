"use strict"
/* Knowledge commit/approval durability under injected single filesystem faults.
   Uses one isolated temporary project. No real data, network, model, or WhatsApp. */
const assert = require("assert/strict")
const fs = require("fs-extra")
const os = require("os")
const path = require("path")
const projectRoot = process.cwd()
const root = fs.mkdtempSync(path.join(os.tmpdir(), "brainige-knowledge-durability-"))
let db
let checks = 0
function test(name, fn) { fn(); checks++; console.log(`ok ${checks} - ${name}`) }
async function testAsync(name, fn) { await fn(); checks++; console.log(`ok ${checks} - ${name}`) }

async function main() {
    process.chdir(root)
    const config = require(path.join(projectRoot, "src/config"))
    const state = require(path.join(projectRoot, "src/state"))
    const embeddings = require(path.join(projectRoot, "src/embeddings"))
    const embedCache = require(path.join(projectRoot, "src/embedCache"))
    let embeddingEnabled = false
    let persistentCacheWrites = 0
    let throwPersistentCache = false
    embeddings.getEmbedding = async () => embeddingEnabled ? Float32Array.from([0.25, 0.5, 0.75]) : null
    embedCache.getCachedEmbedding = () => null
    embedCache.setCachedEmbedding = () => {
        persistentCacheWrites++
        if (throwPersistentCache) throw new Error("synthetic persistent embedding-cache failure")
    }
    db = require(path.join(projectRoot, "src/db"))
    const knowledge = require(path.join(projectRoot, "src/knowledge"))
    const admin = require(path.join(projectRoot, "src/admin"))
    admin.init({
        knowledgeDB: db.knowledgeDB, convoDB: db.convoDB, reviewDB: db.reviewDB,
        reviewNext: db.reviewNext, reviewQueueCount: db.reviewQueueCount, reviewDelete: db.reviewDelete,
        learn: knowledge.learn, commitKnowledge: knowledge.commitKnowledge,
        commitKnowledgeResult: knowledge.commitKnowledgeResult,
        knowledgeBytes: knowledge.knowledgeBytes,
        restoreKnowledgeBytes: knowledge.restoreKnowledgeBytes,
        serializeKnowledgeJSON: knowledge.serializeKnowledgeJSON,
        buildDigestText: () => "Synthetic digest", saveKnowledgeJSON: knowledge.saveKnowledgeJSON,
        refreshKnowledgeCache: knowledge.refreshKnowledgeCache,
        refreshKnowledgeCacheEmbeddings: knowledge.refreshKnowledgeCacheEmbeddings,
        isGarbage: knowledge.isGarbage, isFiller: knowledge.isFiller,
        hasMinimumMeaningfulContent: knowledge.hasMinimumMeaningfulContent
    })
    state.embedReady = false
    state.embedReadyPromise = Promise.resolve(false)
    state.persistentMemory = {}
    state.settings.learning = true

    function resetFixture() {
        embeddingEnabled = false
        persistentCacheWrites = 0
        throwPersistentCache = false
        db.knowledgeDB.prepare("DELETE FROM knowledge").run()
        db.reviewDB.prepare("DELETE FROM pending").run()
        state.knowledge.entries = []
        state.knowledgeCache = []
        state.normalizedMsgIndex.clear()
        state.knowledgeCacheById.clear()
        state.knowledgeWordIndex.clear()
        knowledge.saveKnowledgeJSON(state.knowledge)
        return fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8")
    }
    function entryCount() {
        return db.knowledgeDB.prepare("SELECT COUNT(*) AS c FROM knowledge").get().c
    }
    function assertUnchanged(raw) {
        assert.equal(entryCount(), 0)
        assert.equal(fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8"), raw)
        assert.equal(state.knowledge.entries.length, 0)
        assert.equal(state.knowledgeCache.length, 0)
        assert.equal(state.normalizedMsgIndex.size, 0)
        assert.equal(state.knowledgeCacheById.size, 0)
        assert.equal(state.knowledgeWordIndex.size, 0)
        assert.equal(persistentCacheWrites, 0)
    }
    function failWrite() {
        const original = fs.writeFileSync
        fs.writeFileSync = function (file, ...args) {
            if (path.resolve(file) === path.resolve(config.PATHS.KNOWLEDGE + ".tmp")) throw new Error("synthetic JSON write failure")
            return original.call(this, file, ...args)
        }
        return () => { fs.writeFileSync = original }
    }
    function failMove(afterMove) {
        const original = fs.moveSync
        fs.moveSync = function (source, destination, ...args) {
            if (path.resolve(destination) === path.resolve(config.PATHS.KNOWLEDGE)) {
                if (afterMove) original.call(this, source, destination, ...args)
                throw new Error("synthetic JSON move failure")
            }
            return original.call(this, source, destination, ...args)
        }
        return () => { fs.moveSync = original }
    }
    function failRestoreAfterCandidateWrite() {
        const original = fs.moveSync
        let attempts = 0
        fs.moveSync = function (source, destination, ...args) {
            if (path.resolve(destination) === path.resolve(config.PATHS.KNOWLEDGE)) {
                attempts++
                if (attempts === 1) original.call(this, source, destination, ...args)
                throw new Error(attempts === 1 ? "synthetic post-save failure" : "synthetic rollback failure")
            }
            return original.call(this, source, destination, ...args)
        }
        return () => { fs.moveSync = original }
    }

    await testAsync("saveKnowledgeJSON reports a successful durable replacement", async () => {
        resetFixture()
        assert.equal(knowledge.saveKnowledgeJSON({ entries: [{ message: "saved pair", reply: "saved answer" }] }), true)
        assert.equal(JSON.parse(fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8")).entries.length, 1)
    })

    await testAsync("temporary-write failure rolls back approval and retry survives a rebuild", async () => {
        const raw = resetFixture()
        const id = db.reviewAdd("Durable write question", "Durable write answer", "test").id
        const restore = failWrite()
        let failed
        try { failed = await admin.approveRowById(id) } finally { restore() }
        assert.equal(failed.ok, false)
        assert.equal(failed.save_failed, true)
        assert.equal(failed.rollbackFailed, false)
        assertUnchanged(raw)
        assert.equal(db.reviewDB.prepare("SELECT id FROM pending WHERE id = ?").get(id).id, id)
        const approved = await admin.approveRowById(id)
        assert.equal(approved.ok, true)
        assert.equal(entryCount(), 1)
        assert.equal(state.knowledge.entries.length, 1)
        assert.equal(state.knowledgeCache.length, 1)
        assert.equal(db.reviewDB.prepare("SELECT id FROM pending WHERE id = ?").get(id), undefined)
        await knowledge.buildKnowledgeDB()
        assert.equal(entryCount(), 1)
        assert.equal(state.knowledgeCache.length, 1)
    })

    await testAsync("move failure leaves DB, exact JSON bytes, live entries, and indexes unchanged", async () => {
        const raw = resetFixture()
        const restore = failMove(false)
        let result
        try { result = await knowledge.commitKnowledgeResult("Durable move question", "Durable move answer") } finally { restore() }
        assert.equal(result.ok, false)
        assert.equal(result.reason, "persistence")
        assert.equal(result.rollbackFailed, false)
        assertUnchanged(raw)
    })

    await testAsync("a throw after JSON replacement restores exact bytes before retry", async () => {
        const raw = resetFixture()
        const restore = failMove(true)
        let failed
        try { failed = await knowledge.commitKnowledgeResult("Post save question", "Post save answer") } finally { restore() }
        assert.equal(failed.ok, false)
        assert.equal(failed.reason, "persistence")
        assert.equal(failed.rollbackFailed, false)
        assertUnchanged(raw)
        const saved = await knowledge.commitKnowledgeResult("Post save question", "Post save answer")
        assert.equal(saved.ok, true)
        assert.equal(entryCount(), 1)
        assert.equal(JSON.parse(fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8")).entries.length, 1)
    })

    await testAsync("DB prepare failure never rewrites the JSON source", async () => {
        const raw = resetFixture()
        const original = db.knowledgeDB.prepare
        db.knowledgeDB.prepare = function (sql, ...args) {
            if (String(sql).includes("INSERT OR IGNORE INTO knowledge")) throw new Error("synthetic DB prepare failure")
            return original.call(this, sql, ...args)
        }
        let result
        try { result = await knowledge.commitKnowledgeResult("DB failure question", "DB failure answer") }
        finally { db.knowledgeDB.prepare = original }
        assert.equal(result.ok, false)
        assert.equal(result.reason, "persistence")
        assertUnchanged(raw)
    })

    await testAsync("duplicate normalization keeps the old answer and boolean wrapper contract", async () => {
        resetFixture()
        assert.equal(await knowledge.commitKnowledge("Duplicate seed question", "Duplicate seed answer"), true)
        const raw = fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8")
        const detailed = await knowledge.commitKnowledgeResult("Duplicate seed question", "Replacement answer")
        assert.deepEqual(detailed, { ok: false, reason: "duplicate" })
        assert.equal(await knowledge.commitKnowledge("Duplicate seed question", "Replacement answer"), false)
        assert.equal(entryCount(), 1)
        assert.equal(fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8"), raw)
        assert.equal(state.knowledge.entries[0].reply, "Duplicate seed answer")
    })

    await testAsync("rollback failure is loud recovery_required and invalidates the stamp", async () => {
        resetFixture()
        const restore = failRestoreAfterCandidateWrite()
        let result
        try { result = await knowledge.commitKnowledgeResult("Recovery question", "Recovery answer") } finally { restore() }
        assert.equal(result.ok, false)
        assert.equal(result.reason, "recovery_required")
        assert.equal(result.rollbackFailed, true)
        assert.equal(entryCount(), 0)
        assert.equal(knowledge.knowledgeJsonChanged(), true)
    })

    await testAsync("post-commit embedding-cache failure cannot reclassify durable approval", async () => {
        resetFixture()
        embeddingEnabled = true
        throwPersistentCache = true
        const id = db.reviewAdd("Cache failure question", "Cache failure answer", "test").id
        const result = await admin.approveRowById(id)
        assert.equal(result.ok, true)
        assert.equal(entryCount(), 1)
        assert.equal(state.knowledge.entries.length, 1)
        assert.equal(state.knowledgeCache.length, 1)
        assert.equal(db.reviewDB.prepare("SELECT id FROM pending WHERE id = ?").get(id), undefined)
    })

    await testAsync("forget save failure keeps the old entry and retry removes it once", async () => {
        resetFixture()
        assert.equal(await knowledge.commitKnowledge("Forget durable question", "Forget durable answer"), true)
        const raw = fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8")
        const restore = failMove(false)
        let failed
        try { failed = await admin.executeDashboardCommand("!forget Forget durable question") } finally { restore() }
        assert.equal(failed.handled, true)
        assert.equal(failed.reply.includes("not saved"), true)
        assert.equal(entryCount(), 1)
        assert.equal(fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8"), raw)
        assert.equal(state.knowledge.entries.length, 1)
        assert.equal(state.knowledgeCache.length, 1)
        const removed = await admin.executeDashboardCommand("!forget Forget durable question")
        assert.equal(removed.reply.includes("Removed 1"), true)
        assert.equal(entryCount(), 0)
        assert.equal(JSON.parse(fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8")).entries.length, 0)
    })

    await testAsync("correct save failure keeps the old answer and retry updates it once", async () => {
        resetFixture()
        assert.equal(await knowledge.commitKnowledge("Correct durable question", "Original durable answer"), true)
        const raw = fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8")
        const restore = failMove(false)
        let failed
        try { failed = await admin.executeDashboardCommand("!correct Correct durable question|Corrected durable answer") } finally { restore() }
        assert.equal(failed.handled, true)
        assert.equal(failed.reply.includes("not saved"), true)
        assert.equal(entryCount(), 1)
        assert.equal(fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8"), raw)
        assert.equal(state.knowledge.entries[0].reply, "Original durable answer")
        assert.equal(db.knowledgeDB.prepare("SELECT reply FROM knowledge").get().reply, "Original durable answer")
        assert.equal(state.knowledgeCache[0].reply, "Original durable answer")
        const corrected = await admin.executeDashboardCommand("!correct Correct durable question|Corrected durable answer")
        assert.equal(corrected.reply.includes("Corrected"), true)
        assert.equal(db.knowledgeDB.prepare("SELECT reply FROM knowledge").get().reply, "Corrected durable answer")
        assert.equal(JSON.parse(fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8")).entries[0].reply, "Corrected durable answer")
    })

    await testAsync("clean save failure keeps the rejected entry and retry removes it once", async () => {
        resetFixture()
        assert.equal(await knowledge.commitKnowledge("x", "y"), true)
        const raw = fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8")
        const restore = failMove(false)
        let failed
        try { failed = await admin.executeDashboardCommand("!clean_knowledge") } finally { restore() }
        assert.equal(failed.handled, true)
        assert.equal(failed.reply.includes("not saved"), true)
        assert.equal(entryCount(), 1)
        assert.equal(fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8"), raw)
        assert.equal(state.knowledge.entries.length, 1)
        assert.equal(state.knowledgeCache.length, 1)
        const cleaned = await admin.executeDashboardCommand("!clean_knowledge")
        assert.equal(cleaned.reply.includes("Cleaned"), true)
        assert.equal(entryCount(), 0)
        assert.equal(JSON.parse(fs.readFileSync(config.PATHS.KNOWLEDGE, "utf8")).entries.length, 0)
    })
}

main().catch(err => { console.error(err); process.exitCode = 1 }).finally(async () => {
    if (db) { try { db.closeAllDatabases() } catch { } }
    try { process.chdir(projectRoot) } catch { }
    fs.rmSync(root, { recursive: true, force: true })
    console.log(`\n${checks} knowledge durability checks passed.`)
})
