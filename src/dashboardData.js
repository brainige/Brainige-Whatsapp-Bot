"use strict"
/* Read-only data access for the local dashboard. All paths and DB handles are
   injected or derived from the bot's fixed config, never from a URL directly. */
const fs = require("fs")
const path = require("path")
const crypto = require("crypto")
const Database = require("better-sqlite3")
const { getNumber, sanitizeFolderName } = require("./util")

const TAIL_READ_BYTES = 2 * 1024 * 1024
const MAX_LINE_CHARS = 65536

function codedError(code) {
    const err = new Error(code)
    err.code = code
    return err
}

function boundedLimit(value, fallback, maximum) {
    if (value === undefined || value === null || value === "") return fallback
    if (!/^\d+$/.test(String(value))) throw codedError("invalid_limit")
    const n = Number(value)
    if (!Number.isSafeInteger(n) || n < 1 || n > maximum) throw codedError("invalid_limit")
    return n
}

function openReadOnlyDbs(paths) {
    const opened = {}
    try {
        for (const [name, key] of [["convoDB", "CONVO_DB"], ["reviewDB", "REVIEW_DB"], ["knowledgeDB", "KNOW_DB"]]) {
            opened[name] = new Database(paths[key], { readonly: true, fileMustExist: true })
        }
    } catch (err) {
        for (const db of Object.values(opened)) { try { db.close() } catch { } }
        throw err
    }
    return {
        ...opened,
        close() {
            for (const db of Object.values(opened)) { try { db.close() } catch { } }
        }
    }
}

function listReview(reviewDB, options) {
    const o = options || {}
    const limit = boundedLimit(o.limit, 100, 100)
    const cursor = o.cursor === undefined || o.cursor === null || o.cursor === "" ? 0 : Number(o.cursor)
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw codedError("invalid_cursor")
    const count = reviewDB.prepare("SELECT COUNT(*) AS c FROM pending").get().c
    const oldest = reviewDB.prepare("SELECT id FROM pending ORDER BY id ASC LIMIT 1").get()
    const rows = reviewDB.prepare("SELECT * FROM pending WHERE id > ? ORDER BY id ASC LIMIT ?").all(cursor, limit + 1)
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const pending = page.map(row => ({
        id: row.id,
        question: String(row.question || ""),
        answer: String(row.answer || ""),
        context: String(row.context || ""),
        source: "Bot learning queue",
        createdAt: row.timestamp ? new Date(row.timestamp).toISOString() : "",
        timestamp: row.timestamp || 0
    }))
    return {
        pending, count, next_id: oldest ? oldest.id : null,
        limit, next_cursor: hasMore && pending.length ? pending[pending.length - 1].id : null,
        has_more: hasMore
    }
}

function maskNumber(jid) {
    const value = getNumber(jid)
    if (!value) return "Unknown"
    if (value.length <= 4) return "…"
    return `${value.slice(0, 2)}…${value.slice(-2)}`
}

function encodeChatId(jid) {
    return Buffer.from(String(jid), "utf8").toString("base64url")
}

function decodeChatId(id) {
    const value = String(id || "")
    if (!value || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) throw codedError("invalid_chat_id")
    let jid
    try { jid = Buffer.from(value, "base64url").toString("utf8") } catch { throw codedError("invalid_chat_id") }
    if (encodeChatId(jid) !== value || !/^[A-Za-z0-9._-]+@(c|g)\.us$/.test(jid)) throw codedError("invalid_chat_id")
    return jid
}

function chatName(jid, groupNames) {
    if (jid.endsWith("@g.us")) return (groupNames && groupNames[jid]) || `Group · ${maskNumber(jid)}`
    return `DM · ${maskNumber(jid)}`
}

function conversationShell(jid, groupNames) {
    return {
        id: encodeChatId(jid),
        kind: jid.endsWith("@g.us") ? "group" : "dm",
        name: chatName(jid, groupNames),
        synthetic: false
    }
}

function listChats(convoDB, options) {
    const o = options || {}
    const paths = o.paths || {}
    const limit = boundedLimit(o.limit, 50, 100)
    const since = o.since === undefined || o.since === "" ? 0 : Number(o.since)
    if (!Number.isSafeInteger(since) || since < 0) throw codedError("invalid_since")
    // One set-based page: recency is computed per chat, then joined to the
    // aggregate. The timestamp/id ordering matches the old last-message query.
    const rows = convoDB.prepare(`
        WITH scoped AS (
            SELECT id, user, message, direction, timestamp,
                ROW_NUMBER() OVER (PARTITION BY user ORDER BY timestamp DESC, id DESC) AS recency
            FROM conversations
            WHERE ? = 0 OR timestamp > ?
        ), summary AS (
            SELECT user, MAX(timestamp) AS last_ts, COUNT(*) AS message_count
            FROM scoped GROUP BY user
        )
        SELECT s.user, s.last_ts, s.message_count, r.message, r.direction
        FROM summary s
        JOIN scoped r ON r.user = s.user AND r.recency = 1
        ORDER BY s.last_ts DESC LIMIT ?
    `).all(since, since, limit)
    const result = rows.map(row => {
        return {
            ...conversationShell(row.user, o.groupNames),
            preview: String(row.message || ""),
            time: row.last_ts ? new Date(row.last_ts).toISOString() : "",
            timestamp: row.last_ts || 0,
            direction: row.direction === "in" ? "them" : "you",
            messageCount: row.message_count,
            messages: [],
            historyLoaded: false
        }
    })
    return { rows: result, count: result.length, limit, since, logRoot: paths.LOG_CHATS ? "configured" : "missing" }
}

function parseTailEntries(buffer, start, size, maximumLines) {
    let completeStart = start
    if (start > 0) {
        const firstNewline = buffer.indexOf(10)
        if (firstNewline < 0) return []
        buffer = buffer.subarray(firstNewline + 1)
        completeStart += firstNewline + 1
    }
    const entries = []
    let lineStart = 0
    for (let i = 0; i <= buffer.length; i++) {
        if (i !== buffer.length && buffer[i] !== 10) continue
        let raw = buffer.subarray(lineStart, i)
        if (raw.length && raw[raw.length - 1] === 13) raw = raw.subarray(0, raw.length - 1)
        const rawLine = raw.toString("utf8")
        entries.push({
            rawLine,
            line: rawLine.length > MAX_LINE_CHARS ? `${rawLine.slice(0, MAX_LINE_CHARS)}…` : rawLine,
            offset: completeStart + lineStart
        })
        lineStart = i + 1
    }
    if (entries.length && entries[entries.length - 1].line === "") entries.pop()
    return entries.slice(-maximumLines).reverse()
}

function readTailEntries(file, maximumLines) {
    let fd
    try {
        fd = fs.openSync(file, "r")
        const size = fs.fstatSync(fd).size
        const length = Math.min(size, TAIL_READ_BYTES)
        const start = Math.max(0, size - length)
        const buffer = Buffer.alloc(length)
        const bytesRead = length ? fs.readSync(fd, buffer, 0, length, start) : 0
        return parseTailEntries(buffer.subarray(0, bytesRead), start, size, maximumLines)
    } catch (err) {
        if (err && err.code === "ENOENT") return []
        throw err
    } finally {
        if (fd !== undefined) { try { fs.closeSync(fd) } catch { } }
    }
}

// Only identical in-flight reads share a snapshot. Each caller receives its
// own entry objects, and the legacy synchronous API remains for compatibility.
const tailReads = new Map()
async function readTailEntriesAsync(file, maximumLines) {
    const key = `${path.resolve(file)}\0${maximumLines}`
    const existing = tailReads.get(key)
    if (existing) {
        const shared = await existing
        return shared.map(entry => ({ ...entry }))
    }
    const operation = (async () => {
        let handle
        try {
            handle = await fs.promises.open(file, "r")
            const stat = await handle.stat()
            const size = stat.size
            const length = Math.min(size, TAIL_READ_BYTES)
            const start = Math.max(0, size - length)
            let buffer = Buffer.alloc(length)
            let bytesRead = 0
            while (bytesRead < length) {
                const result = await handle.read(buffer, bytesRead, length - bytesRead, start + bytesRead)
                if (!result.bytesRead) break
                bytesRead += result.bytesRead
            }
            buffer = buffer.subarray(0, bytesRead)
            return parseTailEntries(buffer, start, size, maximumLines)
        } catch (err) {
            if (err && err.code === "ENOENT") return []
            throw err
        } finally {
            if (handle) { try { await handle.close() } catch { } }
        }
    })()
    tailReads.set(key, operation)
    try {
        const entries = await operation
        return entries.map(entry => ({ ...entry }))
    } finally {
        if (tailReads.get(key) === operation) tailReads.delete(key)
    }
}

function readTail(file, maximumLines) {
    return readTailEntries(file, maximumLines).map(entry => entry.line)
}

function sourceId(prefix, offset, rawLine) {
    const safeOffset = Number(offset)
    if (!Number.isSafeInteger(safeOffset) || safeOffset < 0 || typeof rawLine !== "string") return null
    const hash = crypto.createHash("sha256").update(`${prefix}\0${safeOffset}\0${rawLine}`).digest("hex").slice(0, 16)
    return `${prefix}-${safeOffset.toString(36)}-${hash}`
}

function lineId(prefix, line, index) {
    return `${prefix}-${crypto.createHash("sha256").update(`${prefix}\0${index}\0${line}`).digest("hex").slice(0, 16)}`
}

function parseChatLine(line, identity) {
    const match = /^(.*?)\s{2}\[(THEM|BOT|YOU)\s*→\s*(?:YOU|THEM)\s*\]\s{2}([\s\S]*)$/.exec(line)
    if (!match) return null
    let body = match[3]
    let media = null
    let replyTo = null
    const mediaMatch = body.endsWith("]") ? /\s+\[MEDIA:\s*([\s\S]*?)\]$/.exec(body) : null
    if (mediaMatch) {
        media = mediaMatch[1]
        body = body.slice(0, mediaMatch.index)
    }
    const replyMatch = body.endsWith("]") ? /\s+\[↩ replying to:\s*([\s\S]*?)\]$/.exec(body) : null
    if (replyMatch) {
        replyTo = replyMatch[1]
        body = body.slice(0, replyMatch.index)
    }
    return {
        id: identity && identity.id ? identity.id : lineId("message", line, identity || 0),
        direction: match[2].toLowerCase(),
        time: match[1],
        body,
        media,
        replyTo,
        synthetic: false
    }
}

function chatLogPath(jid, paths, groupNames) {
    const isGroup = jid.endsWith("@g.us")
    const root = path.resolve(isGroup ? paths.LOG_GROUPS : paths.LOG_CHATS)
    const registered = isGroup && groupNames ? groupNames[jid] : null
    const base = sanitizeFolderName(registered || getNumber(jid))
    const resolved = path.resolve(root, `${base}.txt`)
    if (!resolved.startsWith(root + path.sep)) throw codedError("invalid_chat_id")
    return resolved
}

function chatHistoryFromEntries(convoDB, jid, limit, file, entries, options) {
    const o = options || {}
    const prefix = `message:${path.basename(file)}`
    const messages = entries.reverse().map(entry => parseChatLine(entry.line, {
        id: sourceId(prefix, entry.offset, entry.rawLine)
    })).filter(Boolean)
    const last = convoDB.prepare("SELECT message, timestamp FROM conversations WHERE user = ? ORDER BY timestamp DESC, id DESC LIMIT 1").get(jid) || {}
    const messageCount = convoDB.prepare("SELECT COUNT(*) AS c FROM conversations WHERE user = ?").get(jid).c
    return {
        conversation: {
            ...conversationShell(jid, o.groupNames),
            preview: String(last.message || ""),
            time: last.timestamp ? new Date(last.timestamp).toISOString() : "",
            timestamp: last.timestamp || 0,
            messageCount,
            messages,
            historyLoaded: true
        }
    }
}
function chatHistoryRequest(convoDB, id, options) {
    const o = options || {}
    const jid = decodeChatId(id)
    const exists = convoDB.prepare("SELECT 1 AS found FROM conversations WHERE user = ? LIMIT 1").get(jid)
    if (!exists) throw codedError("not_found")
    const limit = boundedLimit(o.limit, 80, 200)
    return { o, jid, limit, file: chatLogPath(jid, o.paths || {}, o.groupNames) }
}
function getChatHistory(convoDB, id, options) {
    const request = chatHistoryRequest(convoDB, id, options)
    return chatHistoryFromEntries(convoDB, request.jid, request.limit, request.file,
        readTailEntries(request.file, request.limit), request.o)
}
async function getChatHistoryAsync(convoDB, id, options) {
    const request = chatHistoryRequest(convoDB, id, options)
    const entries = await readTailEntriesAsync(request.file, request.limit)
    return chatHistoryFromEntries(convoDB, request.jid, request.limit, request.file, entries, request.o)
}

function logFilePath(paths, name) {
    const logsRoot = path.dirname(paths.LOG_HN)
    const allowed = {
        "errors.txt": paths.LOG_ERRORS,
        "errors.old.txt": paths.LOG_ERRORS.replace(/\.txt$/, ".old.txt"),
        "admin.txt": paths.LOG_ADMIN,
        "human_needed.txt": paths.LOG_HN,
        "misses.txt": path.join(logsRoot, "misses.txt")
    }
    if (!Object.prototype.hasOwnProperty.call(allowed, name)) throw codedError("invalid_log_file")
    return allowed[name]
}

function logFileId(name) {
    return {
        "errors.txt": "errors",
        "errors.old.txt": "errors-old",
        "admin.txt": "admin",
        "human_needed.txt": "human-needed",
        "misses.txt": "misses"
    }[name]
}

function parseLogLine(line, fileId, identity) {
    let level = "INFO"
    if (fileId === "errors" || fileId === "errors-old" || /\b(error|exception|failed)\b/i.test(line)) level = "ERROR"
    else if (fileId === "human-needed" || /\b(warn|warning|suppressed)\b|⚠/i.test(line)) level = "WARN"
    else if (/\bdebug\b/i.test(line)) level = "DEBUG"
    const iso = /^(\S+)\s{2}/.exec(line)
    const local = /^(.+?)\s{2,}(?:\||\[)/.exec(line)
    return {
        id: identity && identity.id ? identity.id : lineId(`log-${fileId}`, line, identity || 0),
        fileId,
        time: iso ? iso[1] : local ? local[1] : "",
        level,
        message: line,
        synthetic: false
    }
}

function logResult(name, limit, fileId, entries) {
    const prefix = `log:${name}`
    const rows = entries.map(entry => parseLogLine(entry.line, fileId, {
        id: sourceId(prefix, entry.offset, entry.rawLine)
    }))
    return { file: name, fileId, rows, count: rows.length, limit }
}
function readLog(paths, name, limitValue) {
    const limit = boundedLimit(limitValue, 500, 500)
    return logResult(name, limit, logFileId(name), readTailEntries(logFilePath(paths, name), limit))
}
async function readLogAsync(paths, name, limitValue) {
    const limit = boundedLimit(limitValue, 500, 500)
    const entries = await readTailEntriesAsync(logFilePath(paths, name), limit)
    return logResult(name, limit, logFileId(name), entries)
}

function vtResult(limit, entries) {
    const rows = []
    for (const item of entries) {
        if (rows.length >= limit) break
        const line = item.line
        let entry
        try { entry = JSON.parse(line) } catch { continue }
        if (!entry || typeof entry !== "object" || !["safe", "malicious", "not_checked"].includes(entry.verdict)) continue
        if (typeof entry.url !== "string" || entry.url.length > 4096) continue
        rows.push({
            id: sourceId("vt", item.offset, item.rawLine),
            ts: typeof entry.ts === "string" ? entry.ts : "",
            from: maskNumber(entry.from || ""),
            name: typeof entry.name === "string" ? entry.name : "",
            chat: entry.chat === "group" ? "group" : "dm",
            chatName: typeof entry.chatName === "string" ? entry.chatName : "",
            url: entry.url,
            verdict: entry.verdict,
            synthetic: false
        })
    }
    rows.sort((a, b) => Number(b.verdict === "malicious") - Number(a.verdict === "malicious"))
    return { rows, count: rows.length, limit }
}
function readVt(paths, limitValue) {
    const limit = boundedLimit(limitValue, 200, 500)
    return vtResult(limit, readTailEntries(paths.LINKS_LEDGER, Math.min(5000, Math.max(limit * 4, limit))))
}
async function readVtAsync(paths, limitValue) {
    const limit = boundedLimit(limitValue, 200, 500)
    const entries = await readTailEntriesAsync(paths.LINKS_LEDGER, Math.min(5000, Math.max(limit * 4, limit)))
    return vtResult(limit, entries)
}

function publicChatEvent(event, groupNames) {
    const jid = String(event && event.jid || "")
    if (!/^[A-Za-z0-9._-]+@(c|g)\.us$/.test(jid)) return null
    const direction = event.direction === "IN" ? "them" : event.direction === "BOT" ? "bot" : "you"
    const shell = conversationShell(jid, groupNames)
    const body = String(event.msg || "")
    const stableId = event.fileName ? sourceId(`message:${event.fileName}`, event.sourceOffset, event.line) : null
    return {
        ...shell,
        conversationId: shell.id,
        message: {
            id: stableId || event.id || lineId("live-message", body, String(event.ts || Date.now())),
            direction,
            time: event.ts || new Date().toISOString(),
            body,
            media: event.mediaNote ? String(event.mediaNote) : null,
            replyTo: event.replyTo ? String(event.replyTo) : null,
            synthetic: false
        },
        preview: body,
        timestamp: Date.parse(event.ts) || Date.now()
    }
}

module.exports = {
    TAIL_READ_BYTES,
    boundedLimit,
    openReadOnlyDbs,
    listReview,
    maskNumber,
    encodeChatId,
    decodeChatId,
    conversationShell,
    listChats,
    getChatHistory,
    getChatHistoryAsync,
    readTail,
    readTailEntries,
    readTailEntriesAsync,
    sourceId,
    parseChatLine,
    logFilePath,
    parseLogLine,
    readLog,
    readLogAsync,
    readVt,
    readVtAsync,
    publicChatEvent
}
