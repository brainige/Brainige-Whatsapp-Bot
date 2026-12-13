"use strict"
/* Settings durability under injected single filesystem faults. Every admin
   settings command runs through chat + dashboard before/after replacement.
   Isolated temporary project only: no real data, .env, network, or WhatsApp. */
const assert = require("assert/strict")
const fs = require("fs-extra")
const os = require("os")
const path = require("path")
const projectRoot = process.cwd()
const root = fs.mkdtempSync(path.join(os.tmpdir(), "brainige-settings-durability-"))
let db
let checks = 0
function test(name, fn) { fn(); checks++; console.log(`ok ${checks} - ${name}`) }
async function testAsync(name, fn) { await fn(); checks++; console.log(`ok ${checks} - ${name}`) }

const COMMANDS = [
    { name: "blacklist", command: "!blacklist 123@c.us", verify: s => s.settings.blacklist.includes("123@c.us") },
    { name: "whitelist", command: "!whitelist existing@c.us", setup: s => { s.settings.blacklist = ["existing@c.us"] }, verify: s => !s.settings.blacklist.includes("existing@c.us") },
    { name: "learn block", command: "!learn_block 123@c.us", verify: s => s.settings.learnBlock.includes("123@c.us") },
    { name: "learn allow", command: "!learn_allow existing@c.us", setup: s => { s.settings.learnBlock = ["existing@c.us"] }, verify: s => !s.settings.learnBlock.includes("existing@c.us") },
    { name: "learning on", command: "!learning on", setup: s => { s.settings.learning = false }, verify: s => s.settings.learning === true },
    { name: "learning off", command: "!learning off", verify: s => s.settings.learning === false },
    { name: "group allow", command: "!group_allow group@g.us", setup: s => { s.settings.groupBlacklist = ["group@g.us"] }, verify: s => s.settings.groupWhitelist.includes("group@g.us") && !s.settings.groupBlacklist.includes("group@g.us") },
    { name: "group block", command: "!group_block group@g.us", setup: s => { s.settings.groupWhitelist = ["group@g.us"] }, verify: s => s.settings.groupBlacklist.includes("group@g.us") && !s.settings.groupWhitelist.includes("group@g.us") },
    { name: "global pause duration", command: "!changet global 300", verify: s => s.settings.globalPauseDuration === 300 },
    { name: "custom pause duration", command: "!changet 123@c.us 120", verify: s => s.settings.customPauseDurations["123@c.us"] === 120 },
    { name: "zero custom pause duration", command: "!changet 123@c.us 0", verify: s => s.settings.customPauseDurations["123@c.us"] === 0 },
    { name: "DND set", command: "!dnd_set 23:00 07:00", verify: s => s.settings.dndSchedule.enabled === true && s.settings.dndSchedule.start === "23:00" && s.settings.dndSchedule.end === "07:00" },
    { name: "DND off", command: "!dnd_off", setup: s => { s.settings.dndSchedule = { enabled: true, start: "22:00", end: "06:00" } }, verify: s => s.settings.dndSchedule.enabled === false && s.settings.dndSchedule.start === "22:00" && s.settings.dndSchedule.end === "06:00" },
    { name: "debug on", command: "!debug on", verify: s => s.settings.debug === true },
    { name: "debug off", command: "!debug off", setup: s => { s.settings.debug = true }, verify: s => s.settings.debug === false },
    { name: "dry-run on", command: "!dryrun on", verify: s => s.settings.dryRun === true },
    { name: "dry-run off", command: "!dryrun off", setup: s => { s.settings.dryRun = true }, verify: s => s.settings.dryRun === false },
    { name: "quiet on", command: "!quiet on", verify: s => s.settings.quiet === true },
    { name: "quiet off", command: "!quiet off", setup: s => { s.settings.quiet = true }, verify: s => s.settings.quiet === false },
    { name: "global pause", command: "!pause", verify: s => s.settings.globalPauseUntil > Date.now() && s.globalPauseUntil === s.settings.globalPauseUntil },
    { name: "global resume", command: "!resume", setup: s => { const until = Date.now() + 600000; s.settings.globalPauseUntil = until; s.globalPauseUntil = until }, verify: s => s.settings.globalPauseUntil === 0 && s.globalPauseUntil === 0 },
]

async function main() {
    process.chdir(root)
    process.env.ADMIN = "owner@c.us"
    const config = require(path.join(projectRoot, "src/config"))
    const state = require(path.join(projectRoot, "src/state"))
    db = require(path.join(projectRoot, "src/db"))
    const realSaveSettings = config.saveSettings
    let legacyPauseSaveCalls = 0
    config.saveSettings = () => { legacyPauseSaveCalls++; return true }
    const pause = require(path.join(projectRoot, "src/pause"))
    const admin = require(path.join(projectRoot, "src/admin"))
    admin.init({
        knowledgeDB: db.knowledgeDB, convoDB: db.convoDB, reviewDB: db.reviewDB,
        reviewNext: db.reviewNext, reviewQueueCount: db.reviewQueueCount, reviewDelete: db.reviewDelete,
        learn: async () => true, commitKnowledge: async () => true, commitKnowledgeResult: async () => ({ ok: true }),
        buildDigestText: () => "Synthetic digest", saveKnowledgeJSON: () => true,
        refreshKnowledgeCache: () => { }, refreshKnowledgeCacheEmbeddings: () => { },
        isGarbage: () => false, isFiller: () => false, hasMinimumMeaningfulContent: () => true,
        sendMediaFile: async () => true
    })
    state.selfChatId = "owner@c.us"
    state.adminClient = { fake: true }
    state.embedReady = false
    state.persistentMemory = {}
    state.knowledge.entries = []
    state.knowledgeCache = []

    function defaults() {
        return {
            learning: true,
            blacklist: [], whitelist: [], groupWhitelist: [], groupBlacklist: [], learnBlock: [],
            globalPauseUntil: 0, globalPauseDuration: 600, customPauseDurations: {},
            dndSchedule: { enabled: false, start: "23:00", end: "07:00" },
            debug: false, dryRun: false, quiet: false,
            groupNames: { "existing@g.us": "Old Group" },
            digestState: {
                totals: { messages: 7, kbReplies: 2, llmReplies: 1, quickReplies: 1, pausedSkips: 3 },
                hnCategories: { media: 2 }, newContacts: ["existing-contact"], lastDigestISO: "synthetic"
            },
            unrelatedSetting: "keep me"
        }
    }
    function resetFixture(commandCase) {
        state.settings = defaults()
        state.globalPauseUntil = 0
        if (commandCase && commandCase.setup) commandCase.setup(state)
        const raw = Buffer.from(String.fromCharCode(13, 10) + JSON.stringify(state.settings, null, 2) + String.fromCharCode(13, 10), "utf8")
        fs.writeFileSync(config.PATHS.SETTINGS, raw)
        return {
            raw,
            root: state.settings,
            snapshot: structuredClone(state.settings),
            globalPauseUntil: state.globalPauseUntil,
        }
    }
    async function runCommand(adapter, command) {
        if (adapter === "dashboard") {
            const result = await admin.executeDashboardCommand(command)
            assert.equal(result.handled, true)
            return result.reply
        }
        const replies = []
        const message = { fromMe: true, from: "owner@c.us", to: "owner@c.us", reply: async text => { replies.push(text) } }
        assert.equal(await admin.handleCommand(message, "owner@c.us", command), true)
        return replies.join(" ")
    }
    function failSettingsMove(afterReplacement) {
        const original = fs.moveSync
        let first = true
        fs.moveSync = function (source, destination, ...args) {
            if (path.resolve(destination) === path.resolve(config.PATHS.SETTINGS)) {
                if (first) {
                    first = false
                    if (afterReplacement) original.call(this, source, destination, ...args)
                    throw new Error(afterReplacement ? "synthetic post-replacement failure" : "synthetic pre-replacement failure")
                }
            }
            return original.call(this, source, destination, ...args)
        }
        return () => { fs.moveSync = original }
    }
    function countSettingsMoves() {
        const original = fs.moveSync
        let count = 0
        fs.moveSync = function (source, destination, ...args) {
            const result = original.call(this, source, destination, ...args)
            if (path.resolve(destination) === path.resolve(config.PATHS.SETTINGS)) count++
            return result
        }
        return { count: () => count, restore: () => { fs.moveSync = original } }
    }
    function failSettingsWrite() {
        const original = fs.writeFileSync
        fs.writeFileSync = function (file, ...args) {
            if (path.resolve(file) === path.resolve(config.PATHS.SETTINGS + ".tmp")) throw new Error("synthetic settings temp-write failure")
            return original.call(this, file, ...args)
        }
        return () => { fs.writeFileSync = original }
    }

    for (const commandCase of COMMANDS) {
        for (const adapter of ["chat", "dashboard"]) {
            for (const afterReplacement of [false, true]) {
                await testAsync(`${commandCase.name}: ${adapter}, ${afterReplacement ? "post" : "pre"}-replacement failure then retry`, async () => {
                    const before = resetFixture(commandCase)
                    const restoreFault = failSettingsMove(afterReplacement)
                    let reply
                    try { reply = await runCommand(adapter, commandCase.command) } finally { restoreFault() }
                    assert.equal(reply.includes("not saved"), true)
                    assert.equal(state.settings, before.root)
                    assert.deepEqual(state.settings, before.snapshot)
                    assert.equal(state.globalPauseUntil, before.globalPauseUntil)
                    assert.deepEqual(fs.readFileSync(config.PATHS.SETTINGS), before.raw)
                    assert.equal(fs.readFileSync(config.PATHS.LOG_ERRORS, "utf8").includes("config.saveJSONResult"), true)
                    const counter = countSettingsMoves()
                    let retry
                    try { retry = await runCommand(adapter, commandCase.command) } finally { counter.restore() }
                    assert.equal(retry.includes("not saved"), false)
                    assert.equal(commandCase.verify(state), true)
                    assert.deepEqual(JSON.parse(fs.readFileSync(config.PATHS.SETTINGS, "utf8")), state.settings)
                    assert.deepEqual(fs.readFileSync(config.PATHS.SETTINGS), Buffer.from(JSON.stringify(state.settings, null, 2), "utf8"))
                    assert.equal(counter.count(), 1)
                })
            }
        }
    }

    await testAsync("save API and boolean wrappers report real success", () => {
        resetFixture()
        assert.deepEqual(config.saveJSONResult(config.PATHS.SETTINGS, state.settings), { ok: true, rollbackFailed: false })
        assert.deepEqual(config.saveSettingsResult(), { ok: true, rollbackFailed: false })
        assert.equal(config.saveJSON(config.PATHS.SETTINGS, state.settings), true)
        assert.equal(realSaveSettings(), true)
    })

    await testAsync("temporary-write and snapshot-read failures preserve exact bytes", () => {
        const before = resetFixture()
        const restoreWrite = failSettingsWrite()
        let writeResult
        try { writeResult = config.saveJSONResult(config.PATHS.SETTINGS, state.settings) } finally { restoreWrite() }
        assert.deepEqual(writeResult, { ok: false, rollbackFailed: false })
        assert.deepEqual(fs.readFileSync(config.PATHS.SETTINGS), before.raw)
        const originalRead = fs.readFileSync
        fs.readFileSync = function (file, ...args) {
            if (path.resolve(file) === path.resolve(config.PATHS.SETTINGS)) throw new Error("synthetic snapshot-read failure")
            return originalRead.call(this, file, ...args)
        }
        let readResult
        try { readResult = config.saveJSONResult(config.PATHS.SETTINGS, state.settings) } finally { fs.readFileSync = originalRead }
        assert.deepEqual(readResult, { ok: false, rollbackFailed: false })
        assert.deepEqual(fs.readFileSync(config.PATHS.SETTINGS), before.raw)
    })

    await testAsync("circular and BigInt serialization failures are handled before writes", () => {
        const before = resetFixture()
        const circular = {}; circular.self = circular
        assert.deepEqual(config.saveJSONResult(config.PATHS.SETTINGS, circular), { ok: false, rollbackFailed: false })
        assert.deepEqual(config.saveJSONResult(config.PATHS.SETTINGS, { value: 1n }), { ok: false, rollbackFailed: false })
        assert.deepEqual(fs.readFileSync(config.PATHS.SETTINGS), before.raw)
    })

    await testAsync("absent-original rollback removes a candidate after replacement", () => {
        resetFixture()
        fs.removeSync(config.PATHS.SETTINGS)
        const restoreFault = failSettingsMove(true)
        let result
        try { result = config.saveJSONResult(config.PATHS.SETTINGS, { created: true }) } finally { restoreFault() }
        assert.deepEqual(result, { ok: false, rollbackFailed: false })
        assert.equal(fs.existsSync(config.PATHS.SETTINGS), false)
    })

    await testAsync("rollback failure is loud and does not report intact disk state", async () => {
        const before = resetFixture(COMMANDS[0])
        const original = fs.moveSync
        let attempts = 0
        fs.moveSync = function (source, destination, ...args) {
            if (path.resolve(destination) === path.resolve(config.PATHS.SETTINGS)) {
                attempts++
                if (attempts === 1) original.call(this, source, destination, ...args)
                throw new Error(attempts === 1 ? "synthetic candidate failure" : "synthetic rollback failure")
            }
            return original.call(this, source, destination, ...args)
        }
        let reply
        try { reply = await runCommand("dashboard", COMMANDS[0].command) } finally { fs.moveSync = original }
        assert.equal(reply.includes("recovery is required"), true)
        assert.deepEqual(state.settings, before.snapshot)
        assert.equal(reply.includes("Previous data is intact"), false)
    })

    await testAsync("unexpected current bytes are preserved instead of overwritten", () => {
        resetFixture()
        const unexpected = Buffer.from("unexpected concurrent bytes", "utf8")
        const original = fs.moveSync
        let first = true
        fs.moveSync = function (source, destination, ...args) {
            if (path.resolve(destination) === path.resolve(config.PATHS.SETTINGS)) {
                if (first) {
                    first = false
                    original.call(this, source, destination, ...args)
                    fs.writeFileSync(config.PATHS.SETTINGS, unexpected)
                    throw new Error("synthetic concurrent-edit failure")
                }
            }
            return original.call(this, source, destination, ...args)
        }
        let result
        try { result = config.saveJSONResult(config.PATHS.SETTINGS, { candidate: true }) } finally { fs.moveSync = original }
        assert.deepEqual(result, { ok: false, rollbackFailed: true })
        assert.deepEqual(fs.readFileSync(config.PATHS.SETTINGS), unexpected)
    })

    await testAsync("pause persist default writes once and persist=false writes zero", () => {
        resetFixture()
        legacyPauseSaveCalls = 0
        pause.setGlobalPause(123456)
        assert.equal(legacyPauseSaveCalls, 1)
        assert.equal(state.globalPauseUntil, 123456)
        assert.equal(state.settings.globalPauseUntil, 123456)
        pause.setGlobalPause(234567, false)
        assert.equal(legacyPauseSaveCalls, 1)
        assert.equal(state.globalPauseUntil, 234567)
        assert.equal(state.settings.globalPauseUntil, 234567)
    })

    await testAsync("zero custom pause duration is honored", () => {
        resetFixture()
        state.settings.customPauseDurations["123@c.us"] = 0
        assert.equal(pause.getPauseDuration("123@c.us"), 0)
    })

    await testAsync("zero custom pause never creates a pause entry or logs a pause", () => {
        resetFixture()
        state.settings.customPauseDurations["123@c.us"] = 0
        state.pauseMap.clear()
        pause.setPauseNamesForTests(["utsab"])
        const lines = []
        const originalLog = console.log
        let triggered
        let pauseEntryCreated
        try {
            console.log = (...args) => lines.push(args.join(" "))
            triggered = pause.checkAndTriggerPause("123@c.us", "utsab?")
            pauseEntryCreated = state.pauseMap.has("123@c.us")
        } finally {
            console.log = originalLog
            pause.setPauseNamesForTests(null)
            state.pauseMap.clear()
        }
        assert.equal(triggered, false)
        assert.equal(pauseEntryCreated, false)
        assert.equal(lines.some(line => line.includes("Replies paused")), false)
    })

    await testAsync("custom pause durations reject invalid and inherited values", () => {
        resetFixture()
        state.settings.customPauseDurations["123@c.us"] = 2.5
        assert.equal(pause.getPauseDuration("123@c.us"), 2500)
        assert.equal(pause.getPauseDuration("missing@c.us"), 60000)
        for (const invalid of [NaN, Infinity, -1, null, "bad"]) {
            state.settings.customPauseDurations["123@c.us"] = invalid
            assert.equal(pause.getPauseDuration("123@c.us"), 60000)
        }
        state.settings.customPauseDurations = Object.create({ "123@c.us": 15 })
        assert.equal(pause.getPauseDuration("123@c.us"), 60000)
        state.pauseMap.clear()
    })

    await testAsync("an unrelated unsaved digest counter survives admin rollback", async () => {
        const before = resetFixture(COMMANDS[0])
        state.settings.digestState.totals.messages++
        const runtimeSnapshot = structuredClone(state.settings)
        const restoreFault = failSettingsMove(false)
        let reply
        try { reply = await runCommand("dashboard", COMMANDS[0].command) } finally { restoreFault() }
        assert.equal(reply.includes("not saved"), true)
        assert.deepEqual(state.settings, runtimeSnapshot)
        assert.equal(state.settings.digestState.totals.messages, before.snapshot.digestState.totals.messages + 1)
        assert.deepEqual(fs.readFileSync(config.PATHS.SETTINGS), before.raw)
    })

    await testAsync("duplicate add commands skip saves while remove commands retain legacy writes", async () => {
        resetFixture()
        state.settings.blacklist = ["123@c.us"]
        state.settings.learnBlock = ["123@c.us"]
        state.settings.groupWhitelist = ["group@g.us"]
        state.settings.groupBlacklist = ["group@g.us"]
        const counter = countSettingsMoves()
        try {
            await runCommand("dashboard", "!blacklist 123@c.us")
            await runCommand("dashboard", "!learn_block 123@c.us")
            await runCommand("dashboard", "!group_allow group@g.us")
            await runCommand("dashboard", "!group_block group@g.us")
            assert.equal(counter.count(), 0)
            await runCommand("dashboard", "!whitelist absent@c.us")
            await runCommand("dashboard", "!learn_allow absent@c.us")
            assert.equal(counter.count(), 2)
        } finally { counter.restore() }
    })
}

main().catch(err => { console.error(err); process.exitCode = 1 }).finally(async () => {
    if (db) { try { db.closeAllDatabases() } catch { } }
    try { process.chdir(projectRoot) } catch { }
    fs.rmSync(root, { recursive: true, force: true })
    console.log(`\n${checks} settings durability checks passed.`)
})
