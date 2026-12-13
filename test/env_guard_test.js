"use strict"

const assert = require("assert/strict")
const fs = require("fs")
const path = require("path")
const { execFileSync } = require("child_process")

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

test("F-12 guard stubs dotenv, blocks external hosts, and reaches grandchildren", () => {
    const guard = path.join(__dirname, "env_guard.cjs")
    const fixture = path.join(__dirname, "fixtures", "env_guard_child.cjs")
    const output = execFileSync(process.execPath, ["--require", guard, fixture], {
        env: { ...process.env, NODE_OPTIONS: "" }, encoding: "utf8", timeout: 15000
    })
    const result = JSON.parse(output)
    assert.deepEqual(result, {
        guarded: true,
        inherited: true,
        dotenvNoop: true,
        externalBlocked: true,
        loopbackAllowed: true
    })
})

test("F-12 every package test script enters through the guarded isolated runner", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"))
    const checked = []
    for (const [name, command] of Object.entries(pkg.scripts)) {
        if (!name.startsWith("test")) continue
        checked.push(name)
        assert.match(command, /^node test\/run_isolated\.cjs /, `${name}: ${command}`)
    }
    assert.equal(checked.length > 0, true)
})

console.log(`\nENV GUARD TEST: ${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1
