"use strict"

const assert = require("assert/strict")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { execFileSync } = require("child_process")
const { suites, selectSuites } = require("./suite_manifest.cjs")

let runner = null
const tests = []
function test(name, run) { tests.push({ name, run }) }
function temporaryDirectory(label) {
    return fs.mkdtempSync(path.join(os.tmpdir(), `brainige-${label}-`))
}
function removeDirectory(directory) {
    fs.rmSync(directory, { recursive: true, force: true })
}
function requireRunner() {
    assert.ok(runner, "test/run_isolated.cjs must be loadable")
    return runner
}

test("every discovered test is assigned exactly once and only performance is manual", () => {
    const discovered = fs.readdirSync(__dirname)
        .filter(name => name.endsWith("_test.js") || name.endsWith("_test.cjs") || name.endsWith("_test.mjs"))
        .sort()
    const assigned = suites.map(row => row.file).sort()
    assert.deepEqual(assigned, discovered)
    assert.equal(new Set(assigned).size, assigned.length)
    assert.deepEqual(suites.filter(row => row.channel === "performance").map(row => row.file), ["dashboard_frontend_performance_test.mjs"])
    assert.deepEqual(selectSuites("default").suites.some(row => row.channel !== "default"), false)
    assert.equal(selectSuites("browser").build, true)
    assert.equal(selectSuites("browser-only").build, false)
    assert.equal(selectSuites("all").suites.some(row => row.channel === "performance"), false)
})

test("every package test script uses the isolated runner", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"))
    const checked = []
    for (const [name, command] of Object.entries(pkg.scripts)) {
        if (!name.startsWith("test")) continue
        checked.push(name)
        assert.match(command, /^node test\/run_isolated\.cjs /, `${name}: ${command}`)
    }
    assert.equal(checked.includes("test"), true)
    assert.equal(checked.includes("test:os"), true)
    assert.equal(checked.includes("test:browser"), true)
})

test("the isolated runner exposes its testable safety boundary", () => {
    runner = require("./run_isolated.cjs")
    for (const name of ["copyPublicProject", "buildTestEnvironment", "runCommand", "withWorkspace"]) {
        assert.equal(typeof runner[name], "function", name)
    }
})

test("public copying excludes private inputs and rejects directory links", () => {
    const tools = requireRunner()
    const fixture = temporaryDirectory("copy-fixture")
    const source = path.join(fixture, "source")
    try {
        fs.mkdirSync(path.join(source, "src"), { recursive: true })
        fs.mkdirSync(path.join(source, "test"), { recursive: true })
        for (const name of ["package.json", "bun.lock", "bot.js", ".env.example", ".gitignore", "knowledge.example.json", "README.md", "CHANGELOG.md", "CODE_OF_CONDUCT.md", "DESIGN.md", "SECURITY.md", "eslint.config.mjs", ".prettierrc.json", ".htmlvalidate.json", ".stylelintrc.json"]) {
            fs.writeFileSync(path.join(source, name), name === "package.json" ? "{}" : "public fixture")
        }
        fs.mkdirSync(path.join(source, "scripts"), { recursive: true })
        fs.mkdirSync(path.join(source, "security"), { recursive: true })
        fs.writeFileSync(path.join(source, "scripts", "format_scope.mjs"), "// public formatter fixture\n")
        fs.writeFileSync(path.join(source, "security", "format-baseline.json"), "{\"version\":1,\"legacyUnformatted\":[]}\n")
        fs.writeFileSync(path.join(source, "src", "module.js"), "module.exports = true\n")
        fs.writeFileSync(path.join(source, "test", "example_test.js"), "// fixture\n")
        for (const name of ["memory", "logs", "media", "llm_context", ".wwebjs_auth", "node_modules"]) {
            fs.mkdirSync(path.join(source, name), { recursive: true })
            fs.writeFileSync(path.join(source, name, "private.txt"), "test-only sentinel")
        }
        fs.writeFileSync(path.join(source, ".env"), "test-only sentinel")
        const copied = path.join(fixture, "copied")
        tools.copyPublicProject(source, copied)
        for (const name of ["package.json", "bun.lock", "bot.js", ".env.example", ".gitignore", "knowledge.example.json", "README.md", "CHANGELOG.md", "CODE_OF_CONDUCT.md", "DESIGN.md", "SECURITY.md", "eslint.config.mjs", ".prettierrc.json", ".htmlvalidate.json", ".stylelintrc.json", "scripts/format_scope.mjs", "security/format-baseline.json", "src/module.js", "test/example_test.js"]) {
            assert.equal(fs.existsSync(path.join(copied, name)), true, name)
        }
        for (const name of [".env", "memory", "logs", "media", "llm_context", ".wwebjs_auth", "node_modules"]) {
            assert.equal(fs.existsSync(path.join(copied, name)), false, name)
        }
        execFileSync(process.execPath, [
            path.join(__dirname, "fixtures", "make_link.cjs"),
            path.join(source, "memory"),
            path.join(source, "src", "private-link"),
        ], { env: { ...process.env, NODE_OPTIONS: "" }, stdio: "pipe" })
        assert.throws(() => tools.copyPublicProject(source, path.join(fixture, "copied-with-link")), /link|reparse/i)
    } finally {
        removeDirectory(fixture)
    }
})

test("Node file permissions deny outside reads/writes in parent and child processes", () => {
    const tools = requireRunner()
    const fixture = temporaryDirectory("permission-fixture")
    const workspace = path.join(fixture, "workspace")
    const fixtures = path.join(workspace, "test", "fixtures")
    try {
        fs.mkdirSync(fixtures, { recursive: true })
        fs.mkdirSync(path.join(fixture, "outside"), { recursive: true })
        fs.copyFileSync(path.join(__dirname, "env_guard.cjs"), path.join(workspace, "test", "env_guard.cjs"))
        for (const name of ["permission_probe.cjs", "permission_child.cjs"]) {
            fs.copyFileSync(path.join(__dirname, "fixtures", name), path.join(fixtures, name))
        }
        const env = tools.buildTestEnvironment({
            workspaceRoot: workspace,
            chromePath: null,
            baseEnv: process.env,
            extraReadPaths: [path.join(__dirname, "..", "node_modules")],
        })
        const output = execFileSync(process.execPath, [path.join(fixtures, "permission_probe.cjs")], {
            cwd: workspace, env, encoding: "utf8", timeout: 20000,
        })
        assert.deepEqual(JSON.parse(output), {
            permissionApi: true,
            outsideReadDenied: true,
            outsideWriteDenied: true,
            insideWrite: true,
            insideCopy: true,
            insideRename: true,
            insideReadDir: true,
            insideExtraCopy: true,
            insideExtraMove: true,
            insideRelativeCopy: true,
            insideRelativeMove: true,
            selfCopyDenied: true,
            childDenied: true,
        })
    } finally {
        removeDirectory(fixture)
    }
})

test("a failing child returns its real non-zero status", () => {
    const tools = requireRunner()
    const result = tools.runCommand({
        command: process.execPath,
        args: [path.join(__dirname, "fixtures", "failing_child.cjs")],
        cwd: path.join(__dirname, ".."),
        env: process.env,
        stdio: "pipe",
        timeoutMs: 15000,
    })
    assert.equal(result.status, 7)
})

test("temporary workspaces resolve linked temp roots to their real paths", async () => {
    const tools = requireRunner()
    const fixture = temporaryDirectory("canonical-workspace")
    const target = path.join(fixture, "target")
    const alias = path.join(fixture, "alias")
    const originalTmpdir = os.tmpdir
    try {
        fs.mkdirSync(target, { recursive: true })
        execFileSync(process.execPath, [
            path.join(__dirname, "fixtures", "make_link.cjs"),
            target,
            alias,
        ], { env: { ...process.env, NODE_OPTIONS: "" }, stdio: "pipe" })
        os.tmpdir = () => alias
        await tools.withWorkspace(async workspace => {
            // macOS normally exposes /var/... while the real path is
            // /private/var/.... Permission grants and module loading must use
            // the same canonical path on every platform.
            assert.equal(workspace, fs.realpathSync(workspace))
            assert.equal(workspace.startsWith(fs.realpathSync(target) + path.sep), true)
        })
    } finally {
        os.tmpdir = originalTmpdir
        removeDirectory(fixture)
    }
})

test("temporary workspaces are removed after success and failure", async () => {
    const tools = requireRunner()
    let successfulRoot = null
    await tools.withWorkspace(async workspace => {
        successfulRoot = workspace
        fs.writeFileSync(path.join(workspace, "synthetic.txt"), "safe")
        assert.equal(fs.existsSync(workspace), true)
    })
    assert.equal(fs.existsSync(successfulRoot), false)
    let failedRoot = null
    await assert.rejects(tools.withWorkspace(async workspace => {
        failedRoot = workspace
        throw new Error("intentional cleanup probe")
    }), /intentional cleanup probe/)
    assert.equal(fs.existsSync(failedRoot), false)
})

let passed = 0
let failed = 0
async function main() {
    for (const { name, run } of tests) {
        try {
            await run()
            passed += 1
            console.log(`ok ${passed + failed} - ${name}`)
        } catch (error) {
            failed += 1
            console.error(`not ok ${passed + failed} - ${name}: ${error.stack || error.message}`)
        }
    }
    console.log(`\nISOLATED RUNNER TEST: ${passed} passed, ${failed} failed`)
    if (failed) process.exitCode = 1
}

main().catch(error => {
    console.error(error)
    process.exitCode = 1
})
