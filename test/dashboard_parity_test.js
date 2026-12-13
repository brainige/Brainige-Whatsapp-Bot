"use strict"
/* Differential proof: every non-review command is run in TWO fresh isolated
   stores, once through chat and once through the dashboard executor. */
const assert = require("assert/strict")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { spawnSync } = require("child_process")

const CASES = [
    "!help", "!pause", "!resume", "!learning on", "!learning off", "!debug on", "!debug off",
    "!dryrun on", "!dryrun off", "!quiet on", "!quiet off", "!digest", "!stats", "!context",
    "!train q|a", "!forget existing question", "!correct existing question|new answer",
    "!export_kb", "!backup", "!clean_knowledge", "!blacklist 123@c.us", "!whitelist existing@c.us",
    "!learn_block 123@c.us", "!learn_allow existing@c.us", "!group_allow new@g.us", "!group_block new@g.us",
    "!changet global 300", "!dnd_set 23:00 07:00", "!dnd_off", "!misses", "!misses clear",
    "!sendmedia 123@c.us $MEDIA caption",
    // Failure paths use the same shared executor too.
    "!train bad|answer", "!forget missing question", "!correct missing question|new answer",
    "!blacklist existing@c.us", "!learn_block existing@c.us", "!group_allow existing@g.us",
    "!changet global -1", "!dnd_set 99:00 07:00", "!sendmedia 123@c.us missing.pdf"
]
let checks = 0
function normalize(value, root) {
    if (typeof value === "string") return value
        .replaceAll(root, "<ROOT>")
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z/g, "<STAMP>")
        .replace(/\d+s ago/g, "<AGE> ago")
    if (Array.isArray(value)) return value.map(item => normalize(item, root))
    if (value && typeof value === "object") {
        const out = {}
        for (const [key, item] of Object.entries(value)) {
            if (["globalPauseUntil", "audit"].includes(key)) continue
            out[key] = normalize(item, root)
        }
        return out
    }
    return value
}
function run(source, command) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `brainige-parity-${source}-`))
    const resultFile = path.join(root, "result.json")
    try {
        const child = spawnSync(process.execPath, [path.join(process.cwd(), "test/dashboard_parity_child.js"), root, source, command, resultFile], {
            cwd: process.cwd(), encoding: "utf8", timeout: 20000, env: { ...process.env, ADMIN: "owner@c.us" }
        })
        assert.equal(child.status, 0, `${source} ${command}\n${child.stdout}\n${child.stderr}`)
        const result = JSON.parse(fs.readFileSync(resultFile, "utf8"))
        result.auditPrefix = result.audit.includes(source === "chat" ? "[CMD]" : "[DASHBOARD]")
        return normalize(result, root)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
}
for (const command of CASES) {
    const chat = run("chat", command)
    const dashboard = run("dashboard", command)
    assert.deepEqual(dashboard, chat, `chat/dashboard mismatch: ${command}`)
    assert.equal(chat.auditPrefix, true)
    checks++
    console.log(`ok ${checks} - chat and dashboard match: ${command}`)
}
console.log(`\n${checks} differential admin command checks passed.`)
