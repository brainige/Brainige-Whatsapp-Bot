"use strict"
/* src/db.js — SQLite databases: conversations, knowledge, review queue. */

const Database = require("better-sqlite3")
const { PATHS } = require("./config")
const { logError } = require("./logging")
const { publish } = require("./eventBus")

const convoDB = new Database(PATHS.CONVO_DB)
convoDB.prepare(`
  CREATE TABLE IF NOT EXISTS conversations(
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    user      TEXT,
    message   TEXT,
    direction TEXT DEFAULT 'in',
    timestamp INTEGER
  )
`).run()
convoDB.prepare("CREATE INDEX IF NOT EXISTS idx_convo_user_ts ON conversations(user, timestamp)").run()
// Durable pending admin alerts. Rows are deleted only after a real delivery;
// bounded category/id reads keep pending volume on disk instead of in RAM.
convoDB.prepare(`
  CREATE TABLE IF NOT EXISTS notification_queue(
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,
    text     TEXT NOT NULL,
    ts       INTEGER NOT NULL
  )
`).run()
convoDB.prepare("CREATE INDEX IF NOT EXISTS idx_notification_queue_category_id ON notification_queue(category, id)").run()

let _knowledgeNeedsRebuild = true
const knowledgeDB = (() => {
    // V6.4 full-rebuild strategy: knowledge.db is emptied at startup and
    // rebuilt from knowledge.json (the editable source of truth).
    //
    // The old code DELETED the file. On Windows an antivirus/indexer/second
    // instance can hold it (EBUSY — 3 real occurrences in logs/errors.txt),
    // the delete failed quietly, the OLD database was then opened, and
    // INSERT OR IGNORE merged STALE rows back in: !forget-ed or edited answers
    // kept replying to customers. Now the file is OPENED and the table EMPTIED
    // with SQL — no file deletion required — and the empty state is VERIFIED
    // before the rebuild.
    // Fail-closed: if the table cannot be emptied, the bot REFUSES TO START
    // rather than serve a mixed brain. knowledge.json is never touched, so
    // nothing is lost — restart once the lock clears.
    //
    // Hash + row count are ONLY a conservative pre-wipe check. A mismatch
    // wipes early; a match keeps the rows until buildKnowledgeDB() verifies
    // the source-owned message/reply/vector projection. Hash + count alone
    // never proves equality, so uses/embedding-only changes stay cheap while
    // same-count source tampering is repaired before the warm skip.
    const fs = require("fs-extra")
    const { sha256File } = require("./util")
    const fatal = (e) => {
        const msg =
            "\n🚨 STARTUP REFUSED: knowledge.db could not be emptied for the fresh rebuild.\n" +
            "   Another program (antivirus, a DB viewer, or a second bot instance) is holding the file.\n" +
            "   Close it and start the bot again — knowledge.json is NOT affected, nothing is lost.\n" +
            `   Reason: ${e && e.message ? e.message : e}\n`
        try { logError("db.knowledgeDB", "knowledge.db wipe failed — refusing to start (stale rows would merge back)", e) } catch { }
        console.error(msg)
        process.exit(1)
    }
    let db
    try {
        db = new Database(PATHS.KNOW_DB)
    } catch (e) {
        // File exists but is not a valid SQLite database → remove + retry once.
        try { fs.unlinkSync(PATHS.KNOW_DB) } catch { }
        try { db = new Database(PATHS.KNOW_DB) } catch (e2) { fatal(e2) }
    }
    db.prepare(`
      CREATE TABLE IF NOT EXISTS knowledge(
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        message   TEXT UNIQUE,
        reply     TEXT,
        vector    TEXT,
        embedding BLOB,
        uses      INTEGER DEFAULT 0
      )
    `).run()
    db.prepare("CREATE INDEX IF NOT EXISTS idx_know_uses ON knowledge(uses DESC)").run()
    db.prepare("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)").run()
    try {
        const fileHash = sha256File(PATHS.KNOWLEDGE)
        const metaHash = db.prepare("SELECT value FROM meta WHERE key = 'build_hash'").get()
        const metaCount = db.prepare("SELECT value FROM meta WHERE key = 'build_count'").get()
        const rows = db.prepare("SELECT COUNT(*) as c FROM knowledge").get().c
        _knowledgeNeedsRebuild =
            !metaHash || !metaCount || metaHash.value !== fileHash || Number(metaCount.value) !== rows
    } catch { _knowledgeNeedsRebuild = true }
    if (_knowledgeNeedsRebuild) {
        try {
            db.prepare("DELETE FROM knowledge").run()
        } catch (e) { fatal(e) }
        const remaining = db.prepare("SELECT COUNT(*) as c FROM knowledge").get().c
        if (remaining !== 0) fatal(new Error(`table still holds ${remaining} rows after DELETE`))
    }
    return db
})()
function getKnowledgeNeedsRebuild() { return _knowledgeNeedsRebuild }

const reviewDB = new Database(PATHS.REVIEW_DB)
reviewDB.prepare(`
  CREATE TABLE IF NOT EXISTS pending(
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    question  TEXT,
    answer    TEXT,
    context   TEXT,
    timestamp INTEGER
  )
`).run()

// WAL journal mode + NORMAL sync for all three databases — no disk-fsync on
// every message insert. Creates transient -wal/-shm sidecar files
// (checkpointed on clean close; !backup uses SQLite's consistent online backup API).
// Crash-safety is preserved: SQLite recovers the WAL on open.
for (const dbw of [convoDB, knowledgeDB, reviewDB]) {
    try { dbw.pragma("journal_mode = WAL"); dbw.pragma("synchronous = NORMAL") } catch { }
}

// Frequent writes are prepared once per database handle, not once per message.
const insertConversationStmt = convoDB.prepare(
    "INSERT INTO conversations(user, message, direction, timestamp) VALUES(?, ?, ?, ?)"
)
const reviewFindByQuestionStmt = reviewDB.prepare("SELECT id FROM pending WHERE question = ?")
const reviewInsertStmt = reviewDB.prepare(
    "INSERT INTO pending(question, answer, context, timestamp) VALUES(?, ?, ?, ?)"
)
const notificationAddStmt = convoDB.prepare("INSERT INTO notification_queue(category, text, ts) VALUES(?, ?, ?)")
const notificationCategoriesStmt = convoDB.prepare("SELECT DISTINCT category FROM notification_queue ORDER BY category")
const notificationNextStmt = convoDB.prepare("SELECT id, category, text, ts FROM notification_queue WHERE category = ? ORDER BY id ASC LIMIT ?")
const notificationDeleteStmt = convoDB.prepare("DELETE FROM notification_queue WHERE id = ?")
const notificationCountAllStmt = convoDB.prepare("SELECT COUNT(*) AS c FROM notification_queue")
const notificationCountCategoryStmt = convoDB.prepare("SELECT COUNT(*) AS c FROM notification_queue WHERE category = ?")

function notificationAdd(category, text) {
    const value = String(text == null ? "" : text)
    if (!value.trim()) return null
    return notificationAddStmt.run(String(category || "General"), value, Date.now()).lastInsertRowid
}
function notificationCategories() {
    return notificationCategoriesStmt.all().map(row => row.category)
}
function notificationNext(category, limit) {
    const bounded = Math.max(1, Math.min(50, Number.isInteger(limit) ? limit : 50))
    return notificationNextStmt.all(category, bounded)
}
function notificationDelete(ids) {
    const unique = [...new Set((ids || []).filter(id => Number.isSafeInteger(id) && id > 0))]
    if (!unique.length) return 0
    const tx = convoDB.transaction(() => {
        let removed = 0
        for (const id of unique) removed += notificationDeleteStmt.run(id).changes
        return removed
    })
    return tx()
}
function notificationPendingCount(category) {
    return category === undefined
        ? notificationCountAllStmt.get().c
        : notificationCountCategoryStmt.get(category).c
}

const REVIEW_STORE_UNAVAILABLE = "review_store_unavailable"
function reviewStoreFailure(operation, error) {
    logError(`db.${operation}`, "review queue storage operation failed", error)
    return { ok: false, code: REVIEW_STORE_UNAVAILABLE }
}
function reviewQueueCountResult() {
    try { return { ok: true, value: reviewDB.prepare("SELECT COUNT(*) as c FROM pending").get().c } }
    catch (e) { return reviewStoreFailure("reviewQueueCount", e) }
}
function reviewNextResult() {
    try { return { ok: true, value: reviewDB.prepare("SELECT * FROM pending ORDER BY id ASC LIMIT 1").get() || null } }
    catch (e) { return reviewStoreFailure("reviewNext", e) }
}
function reviewAddResult(q, a, ctx) {
    try {
        // Duplicate suppression — the same question pending
        // twice never creates a second row (was: 10 asks = 10 rows + 10 notifications).
        const dup = reviewFindByQuestionStmt.get(q)
        if (dup) return { ok: true, value: { id: dup.id, deduped: true } }
        const info = reviewInsertStmt.run(q, a, ctx || "", Date.now())
        const value = { id: info.lastInsertRowid, deduped: false }
        publish("review", { action: "added", id: value.id, deduped: false })
        return { ok: true, value }
    } catch (e) { return reviewStoreFailure("reviewAdd", e) }
}
function reviewDeleteResult(id) {
    try {
        const info = reviewDB.prepare("DELETE FROM pending WHERE id = ?").run(id)
        const removed = info.changes > 0
        if (removed) publish("review", { action: "deleted", id })
        return { ok: true, value: removed }
    } catch (e) { return reviewStoreFailure("reviewDelete", e) }
}

// Legacy shapes remain for compatibility, but failures are now logged and all
// active operator paths use the typed results above instead of false-empty values.
function reviewQueueCount() { const result = reviewQueueCountResult(); return result.ok ? result.value : 0 }
function reviewNext() { const result = reviewNextResult(); return result.ok ? result.value : null }
function reviewAdd(q, a, ctx) { const result = reviewAddResult(q, a, ctx); return result.ok ? result.value : null }
function reviewDelete(id) { const result = reviewDeleteResult(id); return result.ok ? result.value : false }

function saveConversation(user, msg, direction) {
    try {
        insertConversationStmt.run(user, msg, direction || "in", Date.now())
    } catch (e) { logError("db.saveConversation", "conversation insert failed", e) }
}

function closeAllDatabases() {
    for (const [name, db] of [["conversations", convoDB], ["knowledge", knowledgeDB], ["review", reviewDB]]) {
        try { db.close() } catch (e) { console.error(`⚠️  Failed to close ${name}.db:`, e.message) }
    }
}

module.exports = {
    convoDB, knowledgeDB, reviewDB,
    getKnowledgeNeedsRebuild,
    reviewQueueCount, reviewNext, reviewAdd, reviewDelete,
    reviewQueueCountResult, reviewNextResult, reviewAddResult, reviewDeleteResult,
    notificationAdd, notificationCategories, notificationNext, notificationDelete, notificationPendingCount,
    saveConversation, closeAllDatabases
}
