"use strict"
/* Writer-hook contract, run against an isolated cwd. No real project data,
   environment files, network, or WhatsApp client is touched. */
const assert = require("assert/strict")
const fs = require("fs")
const os = require("os")
const path = require("path")
const projectRoot = process.cwd()
const root = fs.mkdtempSync(path.join(os.tmpdir(), "brainige-dashboard-events-"))
let checks = 0
let db = null
function test(name, fn) { fn(); checks++; console.log(`ok ${checks} - ${name}`) }
function once(bus, type, fn) {
    const seen = []
    const listener = payload => { seen.push(payload); if (fn) fn(payload) }
    bus.on(type, listener)
    return { seen, off: () => bus.off(type, listener) }
}
try {
    process.chdir(root)
    const { bus, publish } = require(path.join(projectRoot, "src/eventBus"))
    const logging = require(path.join(projectRoot, "src/logging"))
    const security = require(path.join(projectRoot, "src/security"))
    db = require(path.join(projectRoot, "src/db"))
    const config = require(path.join(projectRoot, "src/config"))

    test("publish with no listeners is a harmless no-op", () => {
        assert.equal(publish("nothing-listens", { synthetic: true }), false)
    })
    test("a throwing observer cannot break a bot writer", () => {
        bus.once("chat", () => { throw new Error("synthetic observer failure") })
        assert.doesNotThrow(() => logging.logOutgoing("123@c.us", "synthetic", null))
    })
    test("chat writer emits exactly one structured event after appending", () => {
        const capture = once(bus, "chat")
        logging.logIncoming("123@c.us", "synthetic question", "synthetic.pdf", null, "synthetic quote")
        assert.equal(capture.seen.length, 1)
        assert.equal(capture.seen[0].direction, "IN")
        assert.equal(capture.seen[0].mediaNote, "synthetic.pdf")
        assert.equal(fs.readFileSync(path.join(config.PATHS.LOG_CHATS, "123.txt"), "utf8").includes("synthetic question"), true)
        capture.off()
    })
    test("admin, human, miss, and error writers emit their own log types", () => {
        const types = ["log:admin", "log:human-needed", "log:misses", "log:errors"]
        const captures = types.map(type => once(bus, type))
        logging.logAdminActivity("synthetic admin")
        logging.logHumanNeeded("123@c.us", "synthetic human", "synthetic reason")
        logging.logMiss("123@c.us", "synthetic miss", "synthetic")
        logging.logError("synthetic", "synthetic error", null, { quiet: true })
        captures.forEach((capture, index) => { assert.equal(capture.seen.length, 1, types[index]); capture.off() })
    })
    test("link ledger emits one VT event only after a real append", () => {
        const capture = once(bus, "vt")
        const entry = security.buildLinkEntry("https://synthetic.invalid", "123@c.us", "Synthetic", "dm", "", "safe")
        security.appendLinkLedger(entry)
        assert.equal(capture.seen.length, 1)
        assert.equal(capture.seen[0].verdict, "safe")
        assert.equal(fs.readFileSync(config.PATHS.LINKS_LEDGER, "utf8").includes("synthetic.invalid"), true)
        capture.off()
    })
    test("misses rollups reuse an unchanged file and invalidate on append/clear", () => {
        const misses = require(path.join(projectRoot, "src/misses"))
        const fsExtra = require("fs-extra")
        let reads = 0
        const originalRead = fsExtra.readFileSync
        fsExtra.readFileSync = function (file, ...args) {
            if (String(file) === misses.MISSES_LOG) reads++
            return originalRead.call(this, file, ...args)
        }
        try {
            misses.clearMisses()
            logging.logMiss("123@c.us", "cached miss", "synthetic")
            misses.topMisses(5)
            misses.topMisses(5)
            assert.equal(reads, 1)
            logging.logMiss("123@c.us", "another cached miss", "synthetic")
            misses.topMisses(5)
            assert.equal(reads, 2)
            misses.clearMisses()
            assert.deepEqual(misses.topMisses(5), [])
        } finally { fsExtra.readFileSync = originalRead }
    })
    test("review insertion emits and duplicate review deletion reports false", () => {
        const capture = once(bus, "review")
        const inserted = db.reviewAdd("synthetic review question", "synthetic answer", "test")
        assert.equal(inserted.deduped, false)
        assert.equal(db.reviewDelete(inserted.id), true)
        assert.equal(db.reviewDelete(inserted.id), false)
        assert.equal(capture.seen.length, 2)
        assert.equal(capture.seen[0].action, "added")
        assert.equal(capture.seen[1].action, "deleted")
        capture.off()
    })
} finally {
    if (db) { try { db.closeAllDatabases() } catch { } }
    try { process.chdir(projectRoot) } catch { }
    fs.rmSync(root, { recursive: true, force: true })
}
console.log(`\n${checks} dashboard event checks passed.`)
