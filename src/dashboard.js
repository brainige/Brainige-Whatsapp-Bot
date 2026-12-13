"use strict"
/* Local-only dashboard server. The built login app is public static content;
   every bot-data and mutation route requires the Bearer token. SSE uses a
   single-use, short-lived ticket so the token itself never enters a URL. */
const http = require("http")
const fs = require("fs")
const path = require("path")
const crypto = require("crypto")
const data = require("./dashboardData")
const { bus } = require("./eventBus")

const HOST = "127.0.0.1"
const STOP_GRACE_MS = 1500
const DIST_DIR = path.join(__dirname, "dashboard", "dist")
const JSON_BODY_LIMIT = 64 * 1024
const TICKET_TTL_MS = 15000
const STATS_CACHE_MS = 30000
const MAX_SSE_CLIENTS = 8
const MAX_SSE_BUFFERED_BYTES = 1024 * 1024
const EXPECTED_ERROR_STATUS = {
    invalid_limit: 400, invalid_since: 400, invalid_chat_id: 400,
    invalid_log_file: 400, invalid_cursor: 400, not_found: 404,
    read_only_store_unavailable: 503
}
const ADMIN_COMMAND_FORMS = [
    "help", "pause", "resume", "learning-on", "learning-off", "debug-on", "debug-off",
    "dryrun-on", "dryrun-off", "quiet-on", "quiet-off", "digest", "stats", "context",
    "train", "forget", "correct", "export-kb", "backup", "clean-knowledge",
    "blacklist", "whitelist", "learn-block", "learn-allow", "group-allow", "group-block",
    "changet", "dnd-set", "dnd-off", "misses", "misses-clear", "sendmedia"
]
const ADMIN_ROUTE_COUNT = ADMIN_COMMAND_FORMS.length
const MIME = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
    ".png": "image/png", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2"
}
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
const BASE_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Cache-Control": "no-store"
}

function tokenMatches(given, expected) {
    const a = crypto.createHash("sha256").update(String(given == null ? "" : given)).digest()
    const b = crypto.createHash("sha256").update(String(expected == null ? "" : expected)).digest()
    return crypto.timingSafeEqual(a, b)
}
function extractBearer(headerValue) {
    if (typeof headerValue !== "string") return null
    const match = /^Bearer[ \t]+(\S+)$/i.exec(headerValue)
    return match ? match[1] : null
}
function redactToken(value, token) {
    const text = String(value == null ? "" : value)
    const secret = String(token || "")
    return secret ? text.split(secret).join("[redacted]") : text
}
function containsToken(value, token) {
    const secret = String(token || "")
    if (!secret) return false
    if (typeof value === "string") return value.includes(secret)
    if (Array.isArray(value)) return value.some(item => containsToken(item, secret))
    if (value && typeof value === "object") return Object.values(value).some(item => containsToken(item, secret))
    return false
}
function sendJson(res, status, payload) {
    if (res.writableEnded) return
    const body = JSON.stringify(payload)
    res.writeHead(status, {
        ...BASE_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
        "Content-Length": Buffer.byteLength(body)
    })
    res.end(body)
}
function codedError(code, status) {
    const err = new Error(code)
    err.code = code
    err.status = status || 400
    return err
}
function hostAllowed(req) {
    const hostName = String((req.headers && req.headers.host) || "").toLowerCase()
    return /^(127\.0\.0\.1|localhost|\[::1\]|\[::ffff:127\.0\.0\.1\])(:\d+)?$/.test(hostName)
}
function isStaticPath(pathname) {
    return pathname === "/" || pathname === "/index.html" || pathname === "/favicon.svg" || pathname.startsWith("/assets/")
}
function serveStatic(ctx, req, res, pathname) {
    if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { ok: false, error: "method_not_allowed" })
        return
    }
    let decoded
    try { decoded = decodeURIComponent(pathname) } catch { sendJson(res, 400, { ok: false, error: "bad_request" }); return }
    if (decoded.includes("\\") || decoded.includes("\0") || decoded.split("/").includes("..")) {
        sendJson(res, 404, { ok: false, error: "not_found" })
        return
    }
    const relative = decoded === "/" ? "index.html" : decoded.replace(/^\//, "")
    let root
    let file
    try {
        root = fs.realpathSync(ctx.distDir)
        file = fs.realpathSync(path.resolve(root, relative))
        if (file !== root && !file.startsWith(root + path.sep)) throw new Error("outside")
        if (!fs.statSync(file).isFile()) throw new Error("not-file")
    } catch {
        sendJson(res, 503, { ok: false, error: "frontend_not_built" })
        return
    }
    let body
    try { body = fs.readFileSync(file) } catch { sendJson(res, 503, { ok: false, error: "frontend_not_built" }); return }
    res.writeHead(200, {
        ...BASE_HEADERS,
        "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
        "Content-Security-Policy": CSP,
        "Content-Length": body.length
    })
    res.end(req.method === "HEAD" ? undefined : body)
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const declared = Number(req.headers["content-length"] || 0)
        if (declared > JSON_BODY_LIMIT) { req.resume(); reject(codedError("body_too_large", 413)); return }
                if (declared > 0) {
            const type = String(req.headers["content-type"] || "").toLowerCase()
            if (!/^application\/json(?:\s*;|\s*$)/.test(type)) { req.resume(); reject(codedError("unsupported_media_type", 415)); return }
        }
        let size = 0
        const chunks = []
        let settled = false
        const fail = err => {
            if (settled) return
            settled = true
            reject(err)
        }
        req.on("data", chunk => {
            if (settled) return
            size += chunk.length
            if (size > JSON_BODY_LIMIT) { fail(codedError("body_too_large", 413)); return }
            chunks.push(Buffer.from(chunk))
        })
        req.on("aborted", () => fail(codedError("bad_request", 400)))
        req.on("error", () => fail(codedError("bad_request", 400)))
        req.on("end", () => {
            if (settled) return
            settled = true
            const text = Buffer.concat(chunks).toString("utf8")
            if (!text.trim()) { resolve({}); return }
            let parsed
            try { parsed = JSON.parse(text) } catch { reject(codedError("invalid_json", 400)); return }
            if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") { reject(codedError("invalid_json", 400)); return }
            resolve(parsed)
        })
    })
}
function onlyFields(body, allowed) {
    for (const key of Object.keys(body || {})) if (!allowed.includes(key)) throw codedError("invalid_input")
}
function textValue(value, options) {
    const o = options || {}
    if (typeof value !== "string") throw codedError("invalid_input")
    const text = value.trim()
    if ((o.required !== false && !text) || text.length > (o.max || 1000) || /[\r\n]/.test(text)) throw codedError("invalid_input")
    if (o.singleToken && /\s/.test(text)) throw codedError("invalid_input")
    if (o.forbidPipe && text.includes("|")) throw codedError("invalid_input")
    return text
}
function optionalText(value, options) {
    if (value === undefined || value === null || value === "") return ""
    return textValue(value, options)
}
function boolValue(value) {
    if (typeof value !== "boolean") throw codedError("invalid_input")
    return value
}
function numberValue(value, options) {
    const o = options || {}
    const n = typeof value === "number" ? value : Number(value)
    if (!Number.isFinite(n) || (o.integer !== false && !Number.isInteger(n)) || n < (o.min === undefined ? 0 : o.min) || n > (o.max === undefined ? 10000000 : o.max)) throw codedError("invalid_input")
    return n
}
function idList(value) {
    if (!Array.isArray(value) || value.length < 1 || value.length > 100) throw codedError("invalid_ids")
    const ids = []
    const seen = new Set()
    for (const item of value) {
        if (!Number.isSafeInteger(item) || item < 1 || seen.has(item)) throw codedError("invalid_ids")
        seen.add(item)
        ids.push(item)
    }
    return ids
}
function routeId(text) {
    if (!/^\d+$/.test(text)) throw codedError("invalid_id")
    const id = Number(text)
    if (!Number.isSafeInteger(id) || id < 1) throw codedError("invalid_id")
    return id
}
function chatIdValue(value, groupOnly) {
    const id = textValue(value, { max: 320, singleToken: true })
    const pattern = groupOnly ? /^[A-Za-z0-9._-]+@g\.us$/ : /^[A-Za-z0-9._-]+@(c|g)\.us$/
    if (!pattern.test(id)) throw codedError("invalid_input")
    return id
}
function timeValue(value) {
    const text = textValue(value, { max: 5, singleToken: true })
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) throw codedError("invalid_input")
    return text
}

/* Convert one allowlisted dashboard form into the exact existing chat command.
   No arbitrary command text is accepted from the browser. */
function buildAdminCommand(pathname, body) {
    const simple = {
        "/cmd/help": "!help", "/cmd/pause": "!pause", "/cmd/resume": "!resume",
        "/cmd/digest": "!digest", "/cmd/stats": "!stats", "/cmd/context": "!context",
        "/cmd/dnd_off": "!dnd_off",
        "/kb/export": "!export_kb", "/kb/backup": "!backup"
    }
    if (simple[pathname]) { onlyFields(body, []); return simple[pathname] }
    if (["/cmd/learning", "/cmd/debug", "/cmd/dryrun", "/cmd/quiet"].includes(pathname)) {
        onlyFields(body, ["on"])
        return `!${pathname.slice(5)} ${boolValue(body.on) ? "on" : "off"}`
    }
    if (pathname === "/cmd/dnd") {
        onlyFields(body, ["start", "end"])
        return `!dnd_set ${timeValue(body.start)} ${timeValue(body.end)}`
    }
    if (pathname === "/cmd/changet") {
        onlyFields(body, ["target", "seconds"])
        const target = textValue(body.target, { max: 320, singleToken: true })
        return `!changet ${target} ${numberValue(body.seconds)}`
    }
    if (pathname === "/cmd/misses") {
        onlyFields(body, ["limit"])
        const limit = body.limit === undefined || body.limit === "" ? "" : ` ${numberValue(body.limit, { min: 1, max: 25 })}`
        return `!misses${limit}`
    }
    if (pathname === "/lists/blacklist" || pathname === "/lists/learnblock") {
        onlyFields(body, ["target", "action"])
        const target = textValue(body.target, { max: 320, singleToken: true })
        if (!["add", "remove"].includes(body.action)) throw codedError("invalid_input")
        if (pathname === "/lists/blacklist") return `${body.action === "add" ? "!blacklist" : "!whitelist"} ${target}`
        return `${body.action === "add" ? "!learn_block" : "!learn_allow"} ${target}`
    }
    if (pathname === "/lists/groups") {
        onlyFields(body, ["id", "action"])
        const id = chatIdValue(body.id, true)
        if (!["allow", "block"].includes(body.action)) throw codedError("invalid_input")
        return `${body.action === "allow" ? "!group_allow" : "!group_block"} ${id}`
    }
    if (pathname === "/kb/train") {
        onlyFields(body, ["q", "a"])
        const q = textValue(body.q, { max: 1000, forbidPipe: true })
        const a = textValue(body.a, { max: 2000 })
        return `!train ${q}|${a}`
    }
    if (pathname === "/kb/forget") {
        onlyFields(body, ["q"])
        return `!forget ${textValue(body.q, { max: 1000 })}`
    }
    if (pathname === "/kb/correct") {
        onlyFields(body, ["old", "new"])
        const oldQ = textValue(body.old, { max: 1000, forbidPipe: true })
        const newA = textValue(body.new, { max: 2000 })
        return `!correct ${oldQ}|${newA}`
    }
    if (pathname === "/misses/clear") {
        onlyFields(body, ["confirm"])
        if (body.confirm !== "CLEAR") throw codedError("confirmation_required")
        return "!misses clear"
    }
    if (pathname === "/kb/clean") {
        onlyFields(body, ["confirm"])
        if (body.confirm !== "CLEAN") throw codedError("confirmation_required")
        return "!clean_knowledge"
    }
    if (pathname === "/media/send") {
        onlyFields(body, ["chatId", "filePath", "caption"])
        const chatId = chatIdValue(body.chatId, false)
        const filePath = textValue(body.filePath, { max: 4096, singleToken: true })
        const caption = optionalText(body.caption, { max: 1000 })
        return `!sendmedia ${chatId} ${filePath}${caption ? ` ${caption}` : ""}`
    }
    return null
}

function groupNames(ctx) {
    const state = ctx.deps.state || {}
    return state.settings && state.settings.groupNames ? state.settings.groupNames : {}
}
function requireReadDbs(ctx) {
    if (!ctx.readDbs) throw codedError("read_only_store_unavailable", 503)
    return ctx.readDbs
}
function invalidateStats(ctx) { ctx.statsCache = null }
function statsPayload(ctx) {
    const deps = ctx.deps
    const state = deps.state || {}
    const now = Date.now()
    const cached = ctx.statsCache
    const cacheHit = !!cached && now - cached.at < ctx.statsCacheMs
    if (!cacheHit) {
        const readDbs = requireReadDbs(ctx)
        const settings = state.settings || {}
        ctx.statsCache = {
            at: now,
            payload: {
                ok: true,
                stats: deps.collectStats(readDbs),
                digest_text: deps.buildDigestText(),
                contexts: deps.collectContexts().map(row => ({ ...row, id: data.maskNumber(row.id) })),
                handoffs: deps.collectHandoffs().map(row => ({ ...row, id: data.maskNumber(row.id) })),
                lists: {
                    blacklist: [...(settings.blacklist || [])], learnBlock: [...(settings.learnBlock || [])],
                    groupWhitelist: [...(settings.groupWhitelist || [])], groupBlacklist: [...(settings.groupBlacklist || [])]
                }
            }
        }
    }
    const entry = ctx.statsCache
    return {
        ...entry.payload,
        // Connection state and server time stay live even on a cache hit.
        client: {
            connected: !!(state.hasEverReady && state.clientActive && state.adminClient),
            ever_ready: !!state.hasEverReady,
            active: state.clientActive !== false
        },
        server_time: new Date().toISOString(),
        stats_cache: {
            cached: cacheHit,
            age_ms: Math.max(0, now - entry.at),
            ttl_ms: ctx.statsCacheMs
        }
    }
}
function remaining(ctx) {
    if (ctx.deps.reviewQueueCountResult) {
        const result = ctx.deps.reviewQueueCountResult()
        return result.ok ? result.value : null
    }
    return ctx.deps.reviewQueueCount()
}
function remainingPayload(ctx) {
    const count = remaining(ctx)
    return count === null
        ? { remaining: null, remaining_error: "review_store_unavailable" }
        : { remaining: count }
}
async function approveOne(ctx, id) {
    const result = await ctx.deps.approveRowById(id)
    if (result.gone) return { id, ok: false, reason: "not_found" }
    if (result.delete_failed) return { id, ok: false, reason: "committed_delete_failed", committed: true }
    if (result.busy) return { id, ok: false, reason: "mutation_in_progress" }
    if (result.save_failed) return { id, ok: false, reason: result.rollbackFailed ? "recovery_required" : "commit_failed_persistence" }
    if (!result.ok) return { id, ok: false, reason: result.reason === "duplicate" ? "commit_failed_duplicate" : "commit_failed" }
    return { id, ok: true }
}
async function rejectOne(ctx, id) {
    const result = await ctx.deps.rejectRowById(id)
    if (result.gone) return { id, ok: false, reason: "not_found" }
    if (result.busy) return { id, ok: false, reason: "mutation_in_progress" }
    if (result.delete_failed) return { id, ok: false, reason: "delete_failed" }
    return { id: result.id, ok: !!result.ok }
}
async function handleReview(ctx, req, res, pathname) {
    const singleApprove = /^\/review\/approve\/(\d+)$/.exec(pathname)
    const singleReject = /^\/review\/reject\/(\d+)$/.exec(pathname)
    const batchApprove = pathname === "/review/approve-batch"
    const batchReject = pathname === "/review/reject-batch"
    if (!singleApprove && !singleReject && !batchApprove && !batchReject) return false
    if (req.method !== "POST") { sendJson(res, 405, { ok: false, error: "method_not_allowed" }); return true }
    const body = await readJsonBody(req)
    const action = singleApprove || batchApprove ? "approve" : "reject"
    invalidateStats(ctx)
    ctx.deps.logAdminActivity(`[DASHBOARD] review ${action}`)
    if (singleApprove || singleReject) {
        onlyFields(body, [])
        const id = routeId((singleApprove || singleReject)[1])
        const result = action === "approve" ? await approveOne(ctx, id) : await rejectOne(ctx, id)
        ctx.deps.logAdminActivity(`[DASHBOARD] review ${action} id=${id} result=${result.ok ? "ok" : result.reason}`)
        const left = remainingPayload(ctx)
        if (!result.ok && result.reason === "not_found") { sendJson(res, 404, { ok: false, error: "not_found", ...left }); return true }
        if (!result.ok && (result.reason === "commit_failed_persistence" || result.reason === "recovery_required")) {
            sendJson(res, 500, { ok: false, error: result.reason, id, ...left })
            return true
        }
        if (!result.ok && result.reason === "committed_delete_failed") {
            sendJson(res, 500, { ok: false, error: result.reason, committed: true, ...left })
            return true
        }
        if (!result.ok) { sendJson(res, 409, { ok: false, error: result.reason, ...left }); return true }
        sendJson(res, 200, { ok: true, [action === "approve" ? "approved_id" : "rejected_id"]: id, ...left })
        return true
    }
    onlyFields(body, ["ids"])
    const ids = idList(body.ids)
    const results = []
    for (const id of ids) {
        const result = action === "approve" ? await approveOne(ctx, id) : await rejectOne(ctx, id)
        results.push(result)
        ctx.deps.logAdminActivity(`[DASHBOARD] review ${action} id=${id} result=${result.ok ? "ok" : result.reason}`)
    }
    sendJson(res, 200, {
        ok: true, results,
        committed: results.filter(row => row.ok || row.committed).length,
        succeeded: results.filter(row => row.ok).length,
        delete_failed: results.filter(row => row.reason === "committed_delete_failed").map(row => row.id),
        ...remainingPayload(ctx)
    })
    return true
}

function writeSse(res, type, payload) {
    if (res.writableEnded || res.destroyed) return "closed"
    if (res.writableLength > MAX_SSE_BUFFERED_BYTES) return "slow"
    const text = JSON.stringify(payload)
    const eventType = text.length > 512 * 1024 ? "resync" : type
    const eventPayload = text.length > 512 * 1024 ? { reason: "event_too_large" } : payload
    try {
        const accepted = res.write(`event: ${eventType}\ndata: ${JSON.stringify(eventPayload)}\n\n`)
        if (!accepted || res.writableLength > MAX_SSE_BUFFERED_BYTES) return "slow"
        return "ok"
    } catch { return "error" }
}
function dropSseStream(ctx, res, reason) {
    if (res.writableEnded || res.destroyed) { ctx.streams.delete(res); return }
    if (reason === "slow" && res.writableLength <= MAX_SSE_BUFFERED_BYTES) {
        try { res.write(`event: resync\ndata: ${JSON.stringify({ reason: "slow_client" })}\n\n`) } catch { }
    }
    try { res.end() } catch { }
    ctx.streams.delete(res)
}
function broadcast(ctx, type, payload) {
    let body = payload
    if (type === "chat") {
        body = data.publicChatEvent(payload, groupNames(ctx))
        if (!body) return
    } else if (type === "vt") {
        const stableId = data.sourceId("vt", payload.sourceOffset, payload.line)
        body = {
            id: stableId || crypto.randomUUID(), ts: payload.ts || "", from: data.maskNumber(payload.from || ""),
            name: payload.name || "", chat: payload.chat === "group" ? "group" : "dm",
            chatName: payload.chatName || "", url: payload.url || "", verdict: payload.verdict || "not_checked", synthetic: false
        }
    } else if (type.startsWith("log:")) {
        const fileId = type.slice(4)
        const line = String(payload.line || "")
        const fileName = payload.fileName || { errors: "errors.txt", admin: "admin.txt", "human-needed": "human_needed.txt", misses: "misses.txt" }[fileId]
        const stableId = fileName ? data.sourceId(`log:${fileName}`, payload.sourceOffset, line) : null
        body = data.parseLogLine(line, fileId, { id: stableId || crypto.randomUUID() })
    }
    for (const res of [...ctx.streams]) {
        const status = writeSse(res, type, body || {})
        if (status !== "ok" && status !== "closed") dropSseStream(ctx, res, status)
        else if (status === "closed") ctx.streams.delete(res)
    }
}
function issueTicket(ctx) {
    const now = Date.now()
    for (const [ticket, expiry] of ctx.tickets) if (expiry <= now) ctx.tickets.delete(ticket)
    while (ctx.tickets.size >= 16) ctx.tickets.delete(ctx.tickets.keys().next().value)
    const ticket = crypto.randomBytes(32).toString("base64url")
    ctx.tickets.set(ticket, now + ctx.ticketTtlMs)
    return ticket
}
function openEvents(ctx, req, res, parsed) {
    if (req.method !== "GET") { sendJson(res, 405, { ok: false, error: "method_not_allowed" }); return }
    const ticket = parsed.searchParams.get("ticket") || ""
    const expiry = ctx.tickets.get(ticket)
    if (!ticket || !expiry || expiry <= Date.now()) {
        ctx.tickets.delete(ticket)
        sendJson(res, 401, { ok: false, error: "unauthorized" })
        return
    }
    ctx.tickets.delete(ticket) // consume before the stream opens: every retry needs a new ticket
    if (ctx.streams.size >= MAX_SSE_CLIENTS) { sendJson(res, 503, { ok: false, error: "stream_capacity" }); return }
    res.writeHead(200, {
        ...BASE_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no"
    })
    res.flushHeaders()
    res.write("retry: 1000\n\n")
    ctx.streams.add(res)
    res.on("close", () => ctx.streams.delete(res))
}

async function handlePrivate(ctx, req, res, parsed) {
    const pathname = parsed.pathname
    if (pathname === "/health") {
        if (req.method !== "GET") { sendJson(res, 405, { ok: false, error: "method_not_allowed" }); return }
        sendJson(res, 200, { ok: true, service: "dashboard", uptime_s: Math.floor((Date.now() - ctx.startedAt) / 1000) })
        return
    }
    if (pathname === "/stats" && req.method === "GET") { sendJson(res, 200, statsPayload(ctx)); return }
    if (pathname === "/review" && req.method === "GET") {
        sendJson(res, 200, {
            ok: true,
            ...data.listReview(requireReadDbs(ctx).reviewDB, {
                cursor: parsed.searchParams.get("cursor") || undefined,
                limit: parsed.searchParams.get("limit") || undefined
            })
        })
        return
    }
    if (pathname === "/misses" && req.method === "GET") {
        const limit = data.boundedLimit(parsed.searchParams.get("limit"), 5, 25)
        const rows = ctx.deps.topMisses(limit)
        sendJson(res, 200, { ok: true, rows, count: rows.length, limit })
        return
    }
    if (pathname === "/chats" && req.method === "GET") {
        sendJson(res, 200, {
            ok: true,
            ...data.listChats(requireReadDbs(ctx).convoDB, {
                paths: ctx.deps.paths, groupNames: groupNames(ctx),
                limit: parsed.searchParams.get("limit") || undefined,
                since: parsed.searchParams.get("since") || undefined
            })
        })
        return
    }
    if (pathname.startsWith("/chats/") && req.method === "GET") {
        const id = pathname.slice(7)
        sendJson(res, 200, {
            ok: true,
            ...(await data.getChatHistoryAsync(requireReadDbs(ctx).convoDB, id, {
                paths: ctx.deps.paths, groupNames: groupNames(ctx), limit: parsed.searchParams.get("limit") || undefined
            }))
        })
        return
    }
    if (pathname === "/logs" && req.method === "GET") {
        sendJson(res, 200, { ok: true, ...(await data.readLogAsync(ctx.deps.paths, parsed.searchParams.get("file") || "", parsed.searchParams.get("limit") || undefined)) })
        return
    }
    if (pathname === "/vt" && req.method === "GET") {
        sendJson(res, 200, { ok: true, ...(await data.readVtAsync(ctx.deps.paths, parsed.searchParams.get("limit") || undefined)) })
        return
    }
    if (pathname === "/events/ticket") {
        if (req.method !== "POST") { sendJson(res, 405, { ok: false, error: "method_not_allowed" }); return }
        const body = await readJsonBody(req)
        onlyFields(body, [])
        sendJson(res, 200, { ok: true, ticket: issueTicket(ctx), expires_in: Math.ceil(ctx.ticketTtlMs / 1000) })
        return
    }
    if (await handleReview(ctx, req, res, pathname)) return
    if (req.method === "POST") {
        const body = await readJsonBody(req)
        if (containsToken(body, ctx.getToken())) throw codedError("secret_in_input", 400)
        const command = buildAdminCommand(pathname, body)
        if (command) {
            const result = await ctx.deps.executeDashboardCommand(command, requireReadDbs(ctx))
            if (!result.handled) { sendJson(res, 404, { ok: false, error: "not_found" }); return }
            invalidateStats(ctx)
            const secret = ctx.getToken()
            sendJson(res, 200, {
                ok: true,
                command: redactToken(command, secret),
                reply: redactToken(result.reply, secret),
                messages: result.replies.map(text => redactToken(text, secret))
            })
            return
        }
    }
    const knownRead = ["/stats", "/review", "/misses", "/chats", "/logs", "/vt"].includes(pathname) || pathname.startsWith("/chats/")
    if (knownRead && req.method !== "GET") { sendJson(res, 405, { ok: false, error: "method_not_allowed" }); return }
    sendJson(res, 404, { ok: false, error: "not_found" })
}

function buildHandler(ctx) {
    return async function handle(req, res) {
        try {
            const parsed = new URL(req.url, "http://127.0.0.1")
            const pathname = parsed.pathname
            if (isStaticPath(pathname)) {
                if (!hostAllowed(req)) { sendJson(res, 403, { ok: false, error: "forbidden_host" }); return }
                serveStatic(ctx, req, res, pathname)
                return
            }
            if (pathname === "/events") {
                if (!hostAllowed(req)) { sendJson(res, 403, { ok: false, error: "forbidden_host" }); return }
                openEvents(ctx, req, res, parsed)
                return
            }
            const given = extractBearer(req.headers && req.headers.authorization)
            if (!given || !tokenMatches(given, ctx.getToken())) { sendJson(res, 401, { ok: false, error: "unauthorized" }); return }
            if (!hostAllowed(req)) { sendJson(res, 403, { ok: false, error: "forbidden_host" }); return }
            await handlePrivate(ctx, req, res, parsed)
        } catch (err) {
            const status = err.status || EXPECTED_ERROR_STATUS[err.code] || 500
            if (status >= 500) ctx.logError("dashboard.request", "request failed", err)
            if (!res.writableEnded) {
                const publicCode = status >= 500 && status !== 503 ? "internal_error" : err.code || "bad_request"
                try { sendJson(res, status, { ok: false, error: publicCode }) } catch { }
            }
        }
    }
}

function init(opts) {
    const o = opts || {}
    const getToken = typeof o.getToken === "function" ? o.getToken : () => ""
    const getPort = typeof o.getPort === "function" ? o.getPort : () => 7800
    const logError = typeof o.logError === "function" ? o.logError : () => { }
    const ctx = {
        getToken, logError,
        distDir: o.distDir || DIST_DIR,
        graceMs: typeof o.graceMs === "number" ? o.graceMs : STOP_GRACE_MS,
        ticketTtlMs: typeof o.ticketTtlMs === "number" ? o.ticketTtlMs : TICKET_TTL_MS,
        heartbeatMs: typeof o.heartbeatMs === "number" ? o.heartbeatMs : 20000,
        statsTickMs: typeof o.statsTickMs === "number" ? o.statsTickMs : 10000,
        statsCacheMs: typeof o.statsCacheMs === "number" ? o.statsCacheMs : STATS_CACHE_MS,
        deps: o.deps || {}, startedAt: 0, readDbs: null, statsCache: null,
        tickets: new Map(), streams: new Set(), listeners: [], timers: []
    }
    const handler = buildHandler(ctx)
    const sockets = new Set()
    let server = null
    // One operation chain makes start/stop call order deterministic. A stop
    // cannot detach a server while its start is still awaiting listen().
    let lifecycle = Promise.resolve()

    function attachEvents() {
        if (ctx.listeners.length) return
        for (const type of ["chat", "vt", "log:errors", "log:admin", "log:human-needed", "log:misses", "review"]) {
            const listener = payload => {
                invalidateStats(ctx)
                broadcast(ctx, type, payload || {})
            }
            bus.on(type, listener)
            ctx.listeners.push([type, listener])
        }
        if (ctx.heartbeatMs > 0) ctx.timers.push(setInterval(() => {
            for (const res of [...ctx.streams]) {
                if (res.writableEnded || res.destroyed) { ctx.streams.delete(res); continue }
                try {
                    const accepted = res.write(`: heartbeat ${Date.now()}\n\n`)
                    if (!accepted || res.writableLength > MAX_SSE_BUFFERED_BYTES) dropSseStream(ctx, res, "slow")
                } catch { dropSseStream(ctx, res, "error") }
            }
        }, ctx.heartbeatMs))
        if (ctx.statsTickMs > 0) ctx.timers.push(setInterval(() => broadcast(ctx, "stats_tick", { ts: new Date().toISOString() }), ctx.statsTickMs))
    }
    function detachEvents() {
        for (const [type, listener] of ctx.listeners) bus.off(type, listener)
        ctx.listeners = []
        for (const timer of ctx.timers) clearInterval(timer)
        ctx.timers = []
        for (const res of ctx.streams) { try { res.end() } catch { } }
        ctx.streams.clear()
        ctx.tickets.clear()
        ctx.statsCache = null
    }
    async function startInternal() {
        if (server) return { started: true, already: true }
        const token = String(getToken() == null ? "" : getToken())
        if (!token) {
            logError("dashboard", "start skipped — DASHBOARD_TOKEN missing in .env (fail-closed)", null)
            console.error("🎛 Dashboard: DISABLED — DASHBOARD_TOKEN is not set in .env (the bot runs fine without it).")
            return { started: false, reason: "no_token" }
        }
        const port = Number(getPort())
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            logError("dashboard", `start skipped — DASHBOARD_PORT is not a valid port (got ${port})`, null)
            console.error(`🎛 Dashboard: DISABLED — DASHBOARD_PORT "${port}" is not a valid port (the bot runs fine without it).`)
            return { started: false, reason: "bad_port" }
        }
        if (ctx.deps.paths && ctx.deps.paths.CONVO_DB) {
            try { ctx.readDbs = data.openReadOnlyDbs(ctx.deps.paths) }
            catch (err) { logError("dashboard", "read-only database opening failed; data routes stay unavailable", err) }
        }
        server = http.createServer(handler)
        const opened = await new Promise(resolve => {
            server.once("error", err => resolve({ err }))
            server.listen(port, HOST, () => resolve({ err: null }))
        })
        if (opened.err) {
            if (ctx.readDbs) { ctx.readDbs.close(); ctx.readDbs = null }
            server = null
            logError("dashboard", `start failed — cannot listen on ${HOST}:${port}`, opened.err)
            console.error(`🎛 Dashboard: DISABLED — cannot listen on ${HOST}:${port} (${opened.err.code || opened.err.message}). The bot runs fine without it.`)
            return { started: false, reason: opened.err.code || "listen_failed" }
        }
        ctx.startedAt = Date.now()
        const bound = server.address().port
        server.on("connection", sock => {
            sockets.add(sock)
            sock.on("close", () => sockets.delete(sock))
        })
        server.on("error", err => logError("dashboard", "server error after start", err))
        attachEvents()
        console.log(`🎛 Dashboard: http://${HOST}:${bound}`)
        return { started: true, port: bound }
    }
    async function stopInternal() {
        detachEvents()
        if (!server) {
            if (ctx.readDbs) { ctx.readDbs.close(); ctx.readDbs = null }
            return { stopped: true }
        }
        const current = server
        server = null
        const closed = new Promise(resolve => current.once("close", resolve))
        try { current.close() } catch { }
        const timer = setTimeout(() => {
            for (const sock of sockets) { try { sock.destroy() } catch { } }
        }, ctx.graceMs)
        try { await closed } finally { clearTimeout(timer) }
        for (const sock of sockets) { try { sock.destroy() } catch { } }
        sockets.clear()
        // Existing requests keep their read-only handles until the same grace
        // window as the HTTP sockets; no late request sees a closed database.
        if (ctx.readDbs) { ctx.readDbs.close(); ctx.readDbs = null }
        return { stopped: true }
    }
    function start() {
        const operation = lifecycle.then(startInternal, startInternal)
        lifecycle = operation.catch(() => { })
        return operation
    }
    function stop() {
        const operation = lifecycle.then(stopInternal, stopInternal)
        lifecycle = operation.catch(() => { })
        return operation
    }
    function isRunning() { return !!server }
    return { start, stop, isRunning }
}

module.exports = {
    init, HOST, STOP_GRACE_MS, DIST_DIR, JSON_BODY_LIMIT, TICKET_TTL_MS, STATS_CACHE_MS, MAX_SSE_BUFFERED_BYTES,
    ADMIN_COMMAND_FORMS, ADMIN_ROUTE_COUNT,
    tokenMatches, extractBearer, buildAdminCommand, writeSse, broadcast
}
