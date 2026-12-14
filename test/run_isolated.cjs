"use strict"

/* Data-isolated test workspace for trusted project tests. This is not claimed
   as a security boundary for hostile non-Node programs. GitHub-hosted VMs are
   the CI isolation boundary; Node's permission model prevents accidental file
   access outside this workspace in parent and child Node test processes. */
const fs = require("fs")
const os = require("os")
const path = require("path")
const { spawnSync } = require("child_process")
const { selectSuites } = require("./suite_manifest.cjs")

const PUBLIC_FILES = [
    "package.json", "bun.lock", "bot.js", ".env.example", ".gitignore", "knowledge.example.json",
    "README.md", "CHANGELOG.md", "CODE_OF_CONDUCT.md", "DESIGN.md", "SECURITY.md",
    "eslint.config.mjs", ".prettierrc.json", ".htmlvalidate.json", ".stylelintrc.json",
]
const PUBLIC_DIRECTORIES = ["src", "test", "scripts", "security"]
const INHERITED_ENV = [
    "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "SystemDrive", "WINDIR", "windir",
    "ComSpec", "COMSPEC", "OS", "NUMBER_OF_PROCESSORS", "LANG", "LC_ALL", "TZ", "CI",
    "EXPECTED_NODE_ARCH", "EXPECTED_NODE_PLATFORM",
]

function copyTreeWithoutLinks(source, destination) {
    const info = fs.lstatSync(source)
    if (info.isSymbolicLink()) throw new Error(`Links/reparse points are not allowed in test inputs: ${source}`)
    if (info.isDirectory()) {
        fs.mkdirSync(destination, { recursive: true })
        for (const name of fs.readdirSync(source)) {
            copyTreeWithoutLinks(path.join(source, name), path.join(destination, name))
        }
        return
    }
    if (!info.isFile()) throw new Error(`Only regular files/directories are allowed in test inputs: ${source}`)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.copyFileSync(source, destination)
}

function copyPublicProject(projectRoot, workspaceRoot) {
    fs.mkdirSync(workspaceRoot, { recursive: true })
    for (const name of PUBLIC_FILES) copyTreeWithoutLinks(path.join(projectRoot, name), path.join(workspaceRoot, name))
    for (const name of PUBLIC_DIRECTORIES) copyTreeWithoutLinks(path.join(projectRoot, name), path.join(workspaceRoot, name))
}

async function withWorkspace(run) {
    // Keep cwd, permission grants, and Node's realpath-based module loader on
    // the same path (notably /var vs /private/var on macOS).
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "brainige-isolated-")))
    const workspace = path.join(root, "workspace")
    fs.mkdirSync(workspace, { recursive: true })
    fs.mkdirSync(path.join(root, "outside"), { recursive: true })
    try {
        return await run(workspace)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
}

function quoteNodeOption(value) {
    return value.includes(" ") ? JSON.stringify(value) : value
}

function nodePermissionArguments(workspaceRoot, chromePath, extraReadPaths = []) {
    const args = [
        "--permission",
        `--allow-fs-read=${workspaceRoot}`,
        `--allow-fs-write=${workspaceRoot}`,
        "--allow-addons",
        "--allow-child-process",
        "--allow-worker",
        "--allow-net",
    ]
    if (chromePath) args.push(`--allow-fs-read=${chromePath}`)
    for (const readPath of extraReadPaths) args.push(`--allow-fs-read=${readPath}`)
    args.push(`--require=${path.join(workspaceRoot, "test", "env_guard.cjs")}`)
    return args
}

function buildBaseEnvironment(workspaceRoot, baseEnv) {
    const home = path.join(workspaceRoot, "home")
    const temp = path.join(workspaceRoot, "tmp")
    const cache = path.join(workspaceRoot, "cache")
    const outside = path.join(path.dirname(workspaceRoot), "outside")
    for (const directory of [home, temp, cache, outside]) fs.mkdirSync(directory, { recursive: true })
    const env = {}
    for (const name of INHERITED_ENV) {
        if (baseEnv && baseEnv[name] !== undefined) env[name] = baseEnv[name]
    }
    const inheritedPath = baseEnv && (baseEnv.PATH || baseEnv.Path || baseEnv.path)
    if (inheritedPath) env.PATH = inheritedPath
    Object.assign(env, {
        HOME: home,
        USERPROFILE: home,
        TMPDIR: temp,
        TMP: temp,
        TEMP: temp,
        XDG_CACHE_HOME: cache,
        LOCALAPPDATA: path.join(home, "local"),
        PUPPETEER_CACHE_DIR: path.join(cache, "puppeteer"),
        BRAINIGE_TEST_WORKSPACE_ROOT: workspaceRoot,
        BRAINIGE_TEST_OUTSIDE_ROOT: outside,
        ADMIN: "smoketest_admin@c.us",
        VT_API_KEY: "",
        DASHBOARD_TOKEN: "",
        LLM_URL: "http://127.0.0.1:1/v1/chat/completions",
        HF_HUB_OFFLINE: "1",
        TRANSFORMERS_OFFLINE: "1",
        CI: baseEnv && baseEnv.CI ? baseEnv.CI : "1",
    })
    return env
}

function buildTestEnvironment({ workspaceRoot, chromePath, baseEnv, extraReadPaths = [] }) {
    const env = buildBaseEnvironment(workspaceRoot, baseEnv || {})
    env.NODE_OPTIONS = nodePermissionArguments(workspaceRoot, chromePath, extraReadPaths).map(quoteNodeOption).join(" ")
    if (chromePath) env.PUPPETEER_EXECUTABLE_PATH = chromePath
    return env
}

function runCommand({ command, args, cwd, env, stdio = "inherit", timeoutMs = 240000 }) {
    const result = spawnSync(command, args, {
        cwd,
        env,
        stdio,
        timeout: timeoutMs,
        windowsHide: true,
    })
    if (result.error) throw result.error
    return result
}

function validatedChromePath(candidate) {
    if (!candidate) return null
    const real = fs.realpathSync(candidate)
    if (!path.isAbsolute(real) || !fs.statSync(real).isFile()) throw new Error(`Invalid Chrome executable: ${candidate}`)
    return real
}

function newestVersionDir(directory) {
    try {
        return fs.readdirSync(directory, { withFileTypes: true })
            .filter(entry => entry.isDirectory())
            .map(entry => entry.name)
            .sort((left, right) => right.localeCompare(left, "en", { numeric: true }))[0] || null
    } catch { return null }
}

function chromeCacheCandidates(cacheDir) {
    const candidates = []
    if (!cacheDir) return candidates
    for (const family of ["chrome", "chrome-headless-shell"]) {
        const familyDir = path.join(cacheDir, family)
        const newest = newestVersionDir(familyDir)
        if (!newest) continue
        const root = path.join(familyDir, newest)
        candidates.push(
            path.join(root, "chrome-win64", "chrome.exe"),
            path.join(root, "chrome-headless-shell-win64", "chrome-headless-shell.exe"),
            path.join(root, "chrome-linux64", "chrome"),
            path.join(root, "chrome-linux-arm64", "chrome"),
            path.join(root, "chrome-headless-shell-linux64", "chrome-headless-shell"),
            path.join(root, "chrome-headless-shell-linux-arm64", "chrome-headless-shell"),
            path.join(root, "chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
            path.join(root, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
        )
    }
    return candidates
}

function resolveChromeExecutable(baseEnv) {
    if (baseEnv.PUPPETEER_EXECUTABLE_PATH) return validatedChromePath(baseEnv.PUPPETEER_EXECUTABLE_PATH)
    const candidates = chromeCacheCandidates(baseEnv.PUPPETEER_CACHE_DIR)
    if (process.platform === "win32") {
        candidates.push(
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        )
    } else if (process.platform === "darwin") {
        candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    } else {
        candidates.push(
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/opt/google/chrome/chrome",
        )
    }
    for (const candidate of candidates) {
        try {
            if (candidate && fs.statSync(candidate).isFile()) return validatedChromePath(candidate)
        } catch { /* try the next known browser */ }
    }
    throw new Error("Chrome is required for this browser group. Run `bunx puppeteer browsers install chrome` or set PUPPETEER_EXECUTABLE_PATH.")
}

function bunExecutable() {
    if (process.platform !== "win32") return "bun"
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
    const candidates = [
        path.join(os.homedir(), ".bun", "bin", "bun.exe"),
        path.join(appData, "npm", "node_modules", "bun", "bin", "bun.exe"),
    ]
    return candidates.find(candidate => fs.existsSync(candidate)) || "bun"
}

function prepareWorkspaceFixtures(workspaceRoot) {
    // Vite 8 checks parent folders for this file even when fs.allow is set.
    // A copied marker keeps discovery inside the test tree; no real project file
    // is created or changed. packages: [] is valid YAML and adds no workspace.
    fs.writeFileSync(path.join(workspaceRoot, "src", "dashboard", "web", "pnpm-workspace.yaml"), "packages: []\n")
    fs.writeFileSync(path.join(workspaceRoot, "puppeteer.config.cjs"), "module.exports = {}\n")
}

function installDependencies(workspaceRoot, baseEnv) {
    const env = buildBaseEnvironment(workspaceRoot, baseEnv)
    const cacheDir = path.join(os.homedir(), ".bun", "install", "cache")
    const result = runCommand({
        command: bunExecutable(),
        args: ["install", "--no-env-file", "--frozen-lockfile", "--ignore-scripts", "--backend=copyfile", "--cache-dir", cacheDir],
        cwd: workspaceRoot,
        env,
        timeoutMs: 300000,
    })
    if (result.status !== 0) throw new Error(`Isolated dependency install failed with exit ${result.status}`)
}

function buildDashboard(workspaceRoot, env) {
    const result = runCommand({
        command: bunExecutable(),
        args: ["run", "--no-env-file", "build:dashboard"],
        cwd: workspaceRoot,
        env,
        timeoutMs: 300000,
    })
    if (result.status !== 0) throw new Error(`Dashboard build failed with exit ${result.status}`)
}

async function runIsolated(selector) {
    const major = Number(process.versions.node.split(".")[0])
    if (major < 26) throw new Error(`Isolated tests need Node 26 or newer; current is ${process.versions.node}`)
    const projectRoot = path.join(__dirname, "..")
    const selection = selectSuites(selector)
    const needsChrome = selection.suites.some(row => row.channel === "browser" || row.channel === "performance")
    const chromePath = needsChrome ? resolveChromeExecutable(process.env) : null
    console.log(`\nISOLATED TEST GROUP: ${selector} (${selection.suites.length} suite${selection.suites.length === 1 ? "" : "s"})`)
    await withWorkspace(async workspaceRoot => {
        copyPublicProject(projectRoot, workspaceRoot)
        prepareWorkspaceFixtures(workspaceRoot)
        if (selection.suites.some(row => !row.skipInstall)) installDependencies(workspaceRoot, process.env)
        const env = buildTestEnvironment({ workspaceRoot, chromePath, baseEnv: process.env })
        if (selection.build) buildDashboard(workspaceRoot, env)
        for (const suite of selection.suites) {
            console.log(`\n===== ${suite.file} =====`)
            const timeoutMs = suite.channel === "browser" || suite.channel === "performance" ? 600000 : 300000
            const result = runCommand({
                command: process.execPath,
                args: [path.join("test", suite.file)],
                cwd: workspaceRoot,
                env,
                timeoutMs,
            })
            if (result.status !== 0) throw new Error(`${suite.file} failed with exit ${result.status}`)
        }
    })
}

module.exports = {
    copyPublicProject,
    buildTestEnvironment,
    runCommand,
    withWorkspace,
    runIsolated,
    nodePermissionArguments,
    resolveChromeExecutable,
}

if (require.main === module) {
    const selector = process.argv[2] || "default"
    runIsolated(selector).catch(error => {
        console.error(`\nISOLATED TEST RUN FAILED: ${error.message}`)
        process.exitCode = 1
    })
}
