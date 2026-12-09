"use strict"
/* Read-only dashboard data helpers. Uses isolated temporary databases/files;
   never opens the project's real memory, logs, .env, or WhatsApp session. */
const assert = require("assert/strict")
const fs = require("fs")
const os = require("os")
const path = require("path")
const Database = require("better-sqlite3")
const data = require("../src/dashboardData")

let checks = 0
function test(name, fn) {
    fn()
    checks++
    console.log(`ok ${checks} - ${name}`)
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
    const add = convo.prepare("INSERT INTO conversations(user,message,direction,timestamp) VALUES(?,?,?,?)")
    add.run("1234567890@c.us", "First synthetic question", "in", 1000)
    add.run("1234567890@c.us", "Synthetic bot answer", "out", 2000)
    add.run("group-one@g.us", "Synthetic group question", "in", 3000)
    convo.close()
    const review = new Database(paths.REVIEW_DB)
    review.exec("CREATE TABLE pending(id INTEGER PRIMARY KEY AUTOINCREMENT, question TEXT, answer TEXT, context TEXT, timestamp INTEGER)")
    review.prepare("INSERT INTO pending(question,answer,context,timestamp) VALUES(?,?,?,?)").run("Second oldest", "Answer two", "ctx", 200)
    review.prepare("INSERT INTO pending(question,answer,context,timestamp) VALUES(?,?,?,?)").run("Oldest", "Answer one", "ctx", 100)
    review.close()
    const knowledge = new Database(paths.KNOW_DB)
    knowledge.exec("CREATE TABLE knowledge(id INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT UNIQUE, reply TEXT, vector TEXT, embedding BLOB, uses INTEGER DEFAULT 0)")
    knowledge.close()
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "brainige-dashboard-data-"))
const paths = makePaths(root)
let readDbs
try {
    seedDbs(paths)
    fs.writeFileSync(path.join(paths.LOG_CHATS, "1234567890.txt"),
        "7/12/2026, 10:00:00 am  [THEM → YOU ]  First synthetic question\n" +
        "7/12/2026, 10:00:05 am  [BOT  → THEM]  Synthetic bot answer   [MEDIA: synthetic.pdf]\n")
    fs.writeFileSync(path.join(paths.LOG_GROUPS, "Test Group.txt"),
        "7/12/2026, 10:01:00 am  [THEM → YOU ]  Synthetic group question\n")
    fs.writeFileSync(paths.LOG_ERRORS,
        "2026-12-07T00:00:00.000Z  [test]  old line\n" +
        "2026-12-07T00:01:00.000Z  [test]  newest ERROR line\n")
    fs.writeFileSync(paths.LINKS_LEDGER,
        JSON.stringify({ ts: "2026-12-07T00:00:00.000Z", from: "1234", chat: "dm", url: "https://safe.invalid", verdict: "safe" }) + "\n" +
        "not-json\n" +
        JSON.stringify({ ts: "2026-12-07T00:01:00.000Z", from: "1234", chat: "group", url: "https://bad.invalid", verdict: "malicious" }) + "\n")

    readDbs = data.openReadOnlyDbs(paths)
    test("read-only connections reject writes", () => {
        assert.throws(() => readDbs.reviewDB.prepare("DELETE FROM pending").run(), /readonly/)
    })
    test("review rows are oldest first with the full queue count", () => {
        const result = data.listReview(readDbs.reviewDB)
        assert.equal(result.count, 2)
        assert.equal(result.pending[0].question, "Second oldest")
        assert.equal(result.next_id, result.pending[0].id)
        assert.equal(typeof result.pending[0].createdAt, "string")
    })
    test("chat ids are opaque and displayed numbers are masked", () => {
        const result = data.listChats(readDbs.convoDB, { paths, groupNames: { "group-one@g.us": "Test Group" } })
        assert.equal(result.rows.length, 2)
        const serialized = JSON.stringify(result)
        assert.equal(serialized.includes("1234567890@c.us"), false)
        assert.equal(serialized.includes("1234567890"), false)
        assert.equal(result.rows.some(row => row.kind === "group" && row.name === "Test Group"), true)
    })
    test("chat history keeps THEM/BOT/YOU labels and media notes", () => {
        const list = data.listChats(readDbs.convoDB, { paths, groupNames: { "group-one@g.us": "Test Group" } })
        const dm = list.rows.find(row => row.kind === "dm")
        const history = data.getChatHistory(readDbs.convoDB, dm.id, { paths, groupNames: {} })
        assert.equal(history.conversation.messages.length, 2)
        assert.equal(history.conversation.messageCount, 2)
        assert.deepEqual(history.conversation.messages.map(row => row.direction), ["them", "bot"])
        assert.equal(history.conversation.messages[1].media, "synthetic.pdf")
    })
    test("group history resolves the registered folder name", () => {
        const list = data.listChats(readDbs.convoDB, { paths, groupNames: { "group-one@g.us": "Test Group" } })
        const group = list.rows.find(row => row.kind === "group")
        const history = data.getChatHistory(readDbs.convoDB, group.id, { paths, groupNames: { "group-one@g.us": "Test Group" } })
        assert.equal(history.conversation.messages[0].body, "Synthetic group question")
    })
    test("unknown or malformed chat ids cannot select a file", () => {
        assert.throws(() => data.getChatHistory(readDbs.convoDB, "../secret", { paths, groupNames: {} }), /not_found|invalid/)
        assert.throws(() => data.getChatHistory(readDbs.convoDB, Buffer.from("missing@c.us").toString("base64url"), { paths, groupNames: {} }), /not_found/)
    })
    test("chat suffix parsing stays linear without a closing bracket", () => {
        const hostile = `7/12/2026, 10:00:00 am  [THEM → YOU ]  ${" [MEDIA: x".repeat(5000)}`.slice(0, 65536)
        const started = process.hrtime.bigint()
        const parsed = data.parseChatLine(hostile, 0)
        const elapsedMs = Number(process.hrtime.bigint() - started) / 1000000
        assert.equal(parsed.body.includes("[MEDIA:"), true)
        assert.equal(parsed.media, null)
        assert.equal(elapsedMs < 500, true, `suffix parser took ${elapsedMs}ms`)
    })
    test("log reader returns newest first and classifies levels", () => {
        const result = data.readLog(paths, "errors.txt", 1)
        assert.equal(result.rows.length, 1)
        assert.equal(result.rows[0].message.includes("newest ERROR line"), true)
        assert.equal(result.rows[0].level, "ERROR")
    })
    test("log allowlist rejects traversal and unapproved names", () => {
        for (const name of ["../settings.json", "settings.json", "chats/1234567890.txt", "errors.txt.."])
            assert.throws(() => data.readLog(paths, name, 10), /invalid_log_file/)
    })
    test("VT rows ignore junk and pin malicious before safe rows", () => {
        const result = data.readVt(paths, 10)
        assert.equal(result.rows.length, 2)
        assert.equal(result.rows[0].verdict, "malicious")
        assert.equal(result.rows[1].verdict, "safe")
    })
    test("bounded integer parsing rejects fractional and oversized limits", () => {
        assert.equal(data.boundedLimit(undefined, 5, 25), 5)
        assert.equal(data.boundedLimit("25", 5, 25), 25)
        assert.throws(() => data.boundedLimit("1.5", 5, 25), /invalid_limit/)
        assert.throws(() => data.boundedLimit("26", 5, 25), /invalid_limit/)
        assert.throws(() => data.boundedLimit("0", 5, 25), /invalid_limit/)
    })
    test("review pages are bounded and cursors keep a separate total", () => {
        const before = data.listReview(readDbs.reviewDB).count
        // Read-only handles cannot seed; use a separate writable connection.
        const writable = new Database(paths.REVIEW_DB)
        const add = writable.prepare("INSERT INTO pending(question,answer,context,timestamp) VALUES(?,?,?,?)")
        writable.transaction(() => { for (let i = 0; i < 105; i++) add.run(`page-${i}`, "answer", "test", i + 300) })()
        writable.close()
        const first = data.listReview(readDbs.reviewDB, { limit: 100 })
        assert.equal(first.pending.length, 100)
        assert.equal(first.count, before + 105)
        assert.equal(first.has_more, true)
        assert.equal(first.next_id, 1)
        const second = data.listReview(readDbs.reviewDB, { limit: 100, cursor: first.next_cursor })
        assert.equal(second.pending.length, 7)
        assert.equal(second.has_more, false)
        assert.equal(second.pending.every(row => row.id > first.next_cursor), true)
        assert.throws(() => data.listReview(readDbs.reviewDB, { cursor: "1.5" }), /invalid_cursor/)
    })
    test("file-offset IDs are stable across reads and distinct for duplicate lines", () => {
        const file = path.join(root, "duplicates.txt")
        fs.writeFileSync(file, "same line\nsame line\n")
        const first = data.readTailEntries(file, 10)
        const second = data.readTailEntries(file, 10)
        const ids = first.map(entry => data.sourceId("duplicate", entry.offset, entry.rawLine))
        assert.deepEqual(ids, second.map(entry => data.sourceId("duplicate", entry.offset, entry.rawLine)))
        assert.equal(new Set(ids).size, 2)
        assert.equal(first[0].offset !== first[1].offset, true)
    })
} finally {
    if (readDbs) readDbs.close()
    fs.rmSync(root, { recursive: true, force: true })
}
console.log(`\n${checks} dashboard data checks passed.`)
