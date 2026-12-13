"use strict"

const assert = require("assert/strict")
const path = require("path")
const Database = require("better-sqlite3")

const expectedArch = process.env.EXPECTED_NODE_ARCH
const expectedPlatform = process.env.EXPECTED_NODE_PLATFORM
if (expectedArch) assert.equal(process.arch, expectedArch, "Node architecture does not match the CI matrix label")
if (expectedPlatform) assert.equal(process.platform, expectedPlatform, "Node platform does not match the CI matrix label")

const db = new Database(":memory:")
db.exec("CREATE TABLE native_check(id INTEGER PRIMARY KEY, value TEXT)")
db.prepare("INSERT INTO native_check(value) VALUES (?)").run("native-ok")
assert.equal(db.prepare("SELECT value FROM native_check WHERE id = 1").get().value, "native-ok")
db.close()

const sharedObjects = process.report.getReport().sharedObjects
const nativeBinding = sharedObjects.find(file => file.toLowerCase().includes("better-sqlite3") && file.toLowerCase().endsWith(".node"))
assert.ok(nativeBinding, "The loaded better-sqlite3 native binding was not reported")
assert.equal(path.isAbsolute(nativeBinding), true)

console.log(`PLATFORM TEST: ${process.platform}/${process.arch}; native addon loaded and queried successfully`)
console.log(`NATIVE BINDING: ${nativeBinding}`)
console.log("PLATFORM TEST: 3 passed, 0 failed")
