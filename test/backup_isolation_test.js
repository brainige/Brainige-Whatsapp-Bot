"use strict"

const assert = require("assert/strict")
const fs = require("fs")
const os = require("os")
const path = require("path")

let backupTools = null
try { backupTools = require("./helpers/prestartBackups") } catch { }
let passed = 0
let failed = 0
function test(name, fn) {
    try {
        fn()
        passed++
        console.log(`ok ${passed + failed} - ${name}`)
    } catch (err) {
        failed++
        console.error(`not ok ${passed + failed} - ${name}: ${err.message}`)
    }
}

test("F-13 a sentinel backup survives byte-exact and generated files are removed", () => {
    assert.equal(!!backupTools, true)
    const scratch = process.env.TMPDIR || os.tmpdir()
    const root = fs.mkdtempSync(path.join(scratch, "brainige-backup-isolation-"))
    try {
        const sentinel = path.join(root, "knowledge_prestart_sentinel.json")
        const original = Buffer.from([0, 1, 2, 10, 13, 255, 128, 42])
        fs.writeFileSync(sentinel, original)
        const snapshot = backupTools.snapshotPrestartBackups(root)
        fs.writeFileSync(sentinel, "damaged")
        fs.writeFileSync(path.join(root, "knowledge_prestart_generated.json"), "test")
        assert.equal(backupTools.restorePrestartBackups(snapshot), true)
        assert.deepEqual(fs.readFileSync(sentinel), original)
        assert.equal(fs.existsSync(path.join(root, "knowledge_prestart_generated.json")), false)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test("F-13 workflow test uses the shared exact-restore helper", () => {
    const source = fs.readFileSync(path.join(__dirname, "workflow_test.js"), "utf8")
    assert.equal(source.includes("snapshotPrestartBackups"), true)
    assert.equal(source.includes("restorePrestartBackups"), true)
})

console.log(`\nBACKUP ISOLATION TEST: ${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1
