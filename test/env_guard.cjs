"use strict"

/* Built-in offline test boundary. Loaded with `node --require` by every
   package-script test. It never reads .env, permits loopback sockets only,
   and propagates itself to child/grandchild Node processes via NODE_OPTIONS. */
const Module = require("module")
const net = require("net")
const tls = require("tls")
const path = require("path")

function insideWorkspace(candidate) {
    const root = process.env.BRAINIGE_TEST_WORKSPACE_ROOT
    if (!root || !candidate) return false
    const resolvedRoot = path.resolve(root)
    const resolvedCandidate = path.resolve(candidate)
    return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(resolvedRoot + path.sep)
}

/* fs-extra's inode-level parent walk goes above the test root before it can
   prove a self-subdirectory copy. Its earlier string check still rejects that
   operation. Stop only the parent walk at our regular, link-free copied tree;
   never grant read access to parent folders or the original project data. */
function wrapFsExtraStat(exports) {
    function bounded(args) {
        if (insideWorkspace(args[0]) && insideWorkspace(args[2])) return true
        return false
    }
    const syncParent = exports.checkParentPathsSync
    exports.checkParentPathsSync = function (...args) {
        if (bounded(args)) return
        return syncParent.apply(this, args)
    }
    const asyncParent = exports.checkParentPaths
    exports.checkParentPaths = function (...args) {
        if (bounded(args)) {
            const callback = args[args.length - 1]
            if (typeof callback === "function") { callback(null); return }
            return Promise.resolve()
        }
        return asyncParent.apply(this, args)
    }
    return exports
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
    if (request === "dotenv") return { config: () => ({ parsed: {} }) }
    const loaded = originalLoad.call(this, request, parent, isMain)
    const parentFile = parent && parent.filename ? parent.filename.split(path.sep).join("/") : ""
    if (request.endsWith("/util/stat") && parentFile.includes("/node_modules/fs-extra/")) {
        return wrapFsExtraStat(loaded)
    }
    return loaded
}

process.env.LLM_URL = "http://127.0.0.1:1/v1/chat/completions"
process.env.DASHBOARD_TOKEN = ""
process.env.HF_HUB_OFFLINE = "1"
process.env.TRANSFORMERS_OFFLINE = "1"
process.env.BRAINIGE_TEST_ENV_GUARD = "1"

function isLoopbackHost(host) {
    const value = String(host || "").trim().toLowerCase()
    const bare = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value
    return bare === "localhost" || bare === "localhost." || bare === "::1" ||
        bare === "::ffff:127.0.0.1" || bare.startsWith("127.")
}
function blockedNetworkError(host) {
    const err = new Error(`External network access is blocked in tests: ${host}`)
    err.code = "BRAINIGE_TEST_EXTERNAL_NETWORK"
    return err
}
function connectionHost(args) {
    const first = args[0]
    if (first && typeof first === "object") {
        if (first.host || first.hostname) return first.host || first.hostname
        if (first.socketPath || first.path) return null
        if (first.port && typeof args[1] === "string") return args[1]
        return null
    }
    if (typeof first === "number" && typeof args[1] === "string") return args[1]
    return null
}
function guardConnection(original) {
    return function (...args) {
        const host = connectionHost(args)
        if (host && !isLoopbackHost(host)) {
            // Match a normal failed connection: callers receive a socket and
            // handle its asynchronous `error` event, never a real connection.
            const socket = new net.Socket()
            process.nextTick(() => socket.emit("error", blockedNetworkError(host)))
            return socket
        }
        return original.apply(this, args)
    }
}

net.connect = guardConnection(net.connect)
net.createConnection = guardConnection(net.createConnection)
tls.connect = guardConnection(tls.connect)

global.__BRAINIGE_TEST_ENV_GUARD = { dotenvStubbed: true, isLoopbackHost }

// Child Node processes inherit the same guard without platform-specific shell
// commands. Forward slashes keep native Windows paths valid inside NODE_OPTIONS.
const requireArg = JSON.stringify(__filename.split("\\").join("/"))
const existing = String(process.env.NODE_OPTIONS || "")
if (!existing.includes("test/env_guard.cjs") && !existing.includes("test\\env_guard.cjs")) {
    process.env.NODE_OPTIONS = `${existing} --require=${requireArg}`.trim()
}
