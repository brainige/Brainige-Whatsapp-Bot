"use strict"
/* src/security.js — URL security: trusted-domain hostname check, VirusTotal
   scanning (contacts NEVER see VT messages; flags are admin-only), and the
   links.jsonl ledger.

   Design note:
   - Contacts must not see ANY VirusTotal/backend check notifications.
   - The WhatsApp ADMIN account receives all VT flags.
   - Every link seen in WhatsApp is appended to memory/links.jsonl as a
     human-readable memory file (for the owner, not for the bot). */

const fs = require("fs-extra")
const axios = require("axios")

const { PATHS, TRUSTED_DOMAINS, VT_API_KEY, VT_RATE_LIMIT, VT_RATE_WINDOW, VT_TIMEOUT_MS, CONTACT_NAME_TTL_MS } = require("./config")
const state = require("./state")
const { sleep } = require("./util")
const { notifyAdmin, notifyAdminBatched } = require("./notify")
const { logError } = require("./logging")
const { publish } = require("./eventBus")

const URL_CACHE_MAX = 500
const URL_CACHE_MAX_AGE_MS = 5 * 60 * 1000
function verdictCacheTtlMs(headers) {
    let value = ""
    if (headers && typeof headers.get === "function") value = headers.get("cache-control") || ""
    else if (headers) {
        const key = Object.keys(headers).find(name => name.toLowerCase() === "cache-control")
        if (key) value = headers[key]
    }
    const directives = String(value || "").split(",").map(part => part.trim().toLowerCase()).filter(Boolean)
    if (!directives.includes("public")) return 0
    if (["no-store", "no-cache", "must-revalidate", "private"].some(name => directives.includes(name))) return 0
    const maxAge = directives.find(part => part.startsWith("max-age="))
    if (!maxAge) return 0
    const seconds = Number(maxAge.slice("max-age=".length).replace(/^"|"$/g, ""))
    if (!Number.isFinite(seconds) || seconds <= 0) return 0
    return Math.min(Math.floor(seconds * 1000), URL_CACHE_MAX_AGE_MS)
}
const vtBucket = state.vtBucket

/* S2 fix (ReDoS): the scan budget. Only the first URL_SCAN_MAX_CHARS
   characters of a message are scanned for links/e-mails — normal links
   live in the first few hundred characters, and this keeps one huge
   spam message from blocking the single Node event loop. The handler
   tells the owner when a message crossed this budget. */
const VT_ANALYSIS_MAX_POLLS = 2
const URL_SCAN_MAX_CHARS = 4000

/* A REAL rate limiter, free-tier safe: outbound VirusTotal calls are strictly
   spaced one per VT_MIN_INTERVAL, so a burst of links can NEVER fire together
   and blow the free 4/minute quota (the old bucket let every queued caller
   through at once → 429s → silent fail-opens). Waiting callers are served in
   call order — first link ~immediately, later ones spaced. The wait QUEUE is
   bounded (VT_MAX_WAITERS): past the cap, callers resolve false and the caller
   ledgers the link "not_checked" instead of parking a timer per link. */
let vtMinIntervalMs = VT_RATE_WINDOW / VT_RATE_LIMIT   // 60s / 3 = one call per 20s
const VT_MAX_WAITERS = 20
function vtInitForTests(overrides) { if (overrides && overrides.minIntervalMs) vtMinIntervalMs = overrides.minIntervalMs }

/* Resolves TRUE when a call slot was acquired, FALSE when the wait queue is
   already at VT_MAX_WAITERS (the caller must not scan). */
function vtAcquire() {
    return new Promise(resolve => {
        const now = Date.now()
        if (now >= vtBucket.nextAllowedAt) {
            vtBucket.nextAllowedAt = now + vtMinIntervalMs
            resolve(true)
            return
        }
        const wait = vtBucket.nextAllowedAt - now
        if ((vtBucket.waiters || 0) >= VT_MAX_WAITERS) { resolve(false); return }
        vtBucket.waiters = (vtBucket.waiters || 0) + 1
        vtBucket.nextAllowedAt += vtMinIntervalMs
        setTimeout(() => { vtBucket.waiters = Math.max(0, (vtBucket.waiters || 0) - 1); resolve(true) }, wait)
    })
}

/* ── Scheme-less URLs used to bypass ALL link
   security — a bare `bit.ly/xyz` or `evil-site.xyz` (both auto-linkified by
   WhatsApp, the most common phishing shape) was never scanned and never
   ledgered, and `www.` without a scheme failed new URL() so it was treated
   as untrusted junk. New extractor, three passes:
     1. explicit https?:// or www. matches (as before)
     2. known URL-shortener hosts, scheme-less (bit.ly, t.co, ...)
     3. bare domains ending in a known site TLD (com, xyz, in, io, ...)
   Trailing punctuation (., ! ? ) ] } ' ") is stripped, scheme-less matches
   get an https:// prefix so new URL() can parse them. Explicit URLs are
   captured before e-mail masking so userinfo cannot erase the real host.
   Dedupe preserves scheme/port/path/query/fragment; only www host aliases
   collapse (www.b.com ≡ b.com). Plain e-mail addresses are never links. */

const URL_SHORTENERS = [
    "bit.ly", "t.co", "tinyurl.com", "cutt.ly", "is.gd", "rb.gy", "ow.ly",
    "shorturl.at", "tiny.cc", "buff.ly", "rebrand.ly", "s.id", "lnkd.in",
    "goo.gl", "bit.do", "v.gd", "clck.ru", "shrtco.de", "tinyuid.com"
]
const BARE_URL_TLDS = [
    "com", "net", "org", "co", "in", "io", "info", "biz", "me", "cc", "ly",
    "xyz", "top", "site", "online", "link", "shop", "store", "live", "life",
    "world", "space", "website", "club", "fun", "icu", "buzz", "rest", "cyou",
    "sbs", "page", "one", "pro", "wiki", "vip", "tech", "zone", "click", "today"
]
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
// Match a complete shortener hostname, never a substring inside another host
// (for example, rabbit.ly must not be truncated to bit.ly).
const SHORTENER_RE = new RegExp(`(?<![a-z0-9.-])(?:${URL_SHORTENERS.map(escRe).join("|")})(?![a-z0-9.-])(?:/[^\\s<>"']*)?`, "gi")
const BARE_DOMAIN_RE = new RegExp(`\\b[a-z0-9][a-z0-9-]*(?:\\.[a-z0-9-]+)*\\.(?:${BARE_URL_TLDS.join("|")})(?![a-z0-9.-])(?:/[^\\s<>"']*)?`, "gi")
/* Bounded flat pattern (no catastrophic backtracking): the local part is
   length-capped, so a long run of dots/hyphens without an "@" can no longer
   make the engine re-try every start position — one 64KB spam message used
   to freeze the whole bot for seconds per pass. */
const EMAIL_RE = /[\w.+-]{1,64}@[\w.-]{1,255}/gi

function normalizeURL(raw) {
    let s = String(raw || "").trim()
    s = s.replace(/[.,!?)\]}'"]+$/g, "")   // trailing punctuation is never part of the URL
    if (!s) return null
    if (!/^https?:\/\//i.test(s)) s = "https://" + s
    try {
        const u = new URL(s)
        if (u.username || u.password) {
            // Scan the real destination without sending URL credentials to VT
            // or storing them in links.jsonl.
            u.username = ""
            u.password = ""
            return u.href
        }
    } catch { return null }   // unparseable → not a URL
    return s
}

function urlVerdictCacheKey(url) {
    // href normalizes scheme/hostname case without merging case-sensitive paths or queries.
    try { return new URL(url).href } catch { return url }
}

function urlDedupeKey(normalized) {
    try {
        const u = new URL(normalized)
        let host = u.hostname.toLowerCase()
        if (host.startsWith("www.")) host = host.slice(4)
        const port = u.port ? `:${u.port}` : ""
        return `${u.protocol}//${host}${port}${u.pathname}${u.search}${u.hash}`
    } catch { return normalized }
}

function maskURLMatches(text, onMatch) {
    let masked = String(text)
    if (masked.length > URL_SCAN_MAX_CHARS) masked = masked.slice(0, URL_SCAN_MAX_CHARS)   // S2 fix: the scan budget
    const consume = match => {
        if (onMatch) onMatch(match)
        return " "
    }
    // Capture complete URLs before masking e-mail addresses. Otherwise the
    // userinfo part of https://user:secret@host/path is treated as an e-mail
    // and the real destination can be lost or misidentified.
    masked = masked.replace(/(?:https?:\/\/|(?<![\w.+-]@)www\.)[^\s<>"]+/gi, consume)
    masked = masked.replace(EMAIL_RE, " ")   // e-mail ≠ link
    masked = masked.replace(SHORTENER_RE, consume)
    masked = masked.replace(BARE_DOMAIN_RE, consume)
    return masked
}

/* All URLs found in the text, NORMALIZED (https:// prefixed, trailing junk
   stripped) and de-duplicated — ready for scanning and the ledger. */
function extractURLs(text) {
    if (!text) return []
    const found = []
    const seen = new Set()
    const add = raw => {
        const n = normalizeURL(raw)
        if (!n) return
        const key = urlDedupeKey(n)
        if (seen.has(key)) return
        seen.add(key)
        found.push(n)
    }
    maskURLMatches(text, add)
    return found
}

/* The SAME matches, but removed from the text — lets the decision engine see
   what the sender actually said besides the link(s). */
function stripURLs(text) {
    if (!text) return ""
    return maskURLMatches(text)
}

/* ── A1 fix: hostname-based trusted-domain check ──────────
   OLD (bypassable): url.toLowerCase().includes(domain)
     → "https://youtube.com.evil-site.xyz" passed as trusted.
   NEW: parse the real hostname and compare exactly. */

function getHostname(url) {
    try {
        let host = new URL(url).hostname.toLowerCase()
        if (host.startsWith("www.")) host = host.slice(4)
        return host
    } catch {
        return null   // malformed URL → never trusted
    }
}

function isTrustedURL(url) {
    const host = getHostname(url)
    if (!host) return false
    return TRUSTED_DOMAINS.some(d => host === d || host.endsWith("." + d))
}

/* ── links.jsonl ledger (A2 new mechanism, human memory file) ──
   One JSON line per link occurrence:
   { ts, from, name, chat, chatName, url, verdict }
   verdict: "safe" | "malicious" | "not_checked" */

/* JID → display name cached for 24h — was a WhatsApp round-trip per
   link, even for repeated links from the same sender. Only successful
   non-empty lookups are cached; failures keep retrying (unchanged). */
const contactNameCache = new Map()   // jid -> { name, at }

async function getContactName(jid) {
    // best-effort contact display name; falls back to the bare number
    try {
        if (state.adminClient && jid) {
            const hit = contactNameCache.get(jid)
            if (hit && Date.now() - hit.at < CONTACT_NAME_TTL_MS) return hit.name
            const contact = await state.adminClient.getContactById(jid)
            if (contact && contact.name) {
                contactNameCache.set(jid, { name: contact.name, at: Date.now() })
                return contact.name
            }
        }
    } catch (e) { logError("security.getContactName", "contact name lookup failed", e, { quiet: true }) }
    return null
}

function appendLinkLedger(entry) {
    try {
        const line = JSON.stringify(entry)
        const sourceOffset = fs.existsSync(PATHS.LINKS_LEDGER) ? fs.statSync(PATHS.LINKS_LEDGER).size : 0
        fs.appendFileSync(PATHS.LINKS_LEDGER, line + "\n")
        publish("vt", { ...entry, sourceOffset, line })
    } catch (e) { logError("security.appendLinkLedger", "links.jsonl append failed", e) }
}

function buildLinkEntry(url, jid, contactName, chatType, chatName, verdict) {
    return {
        ts: new Date().toISOString(),
        from: (jid || "").replace(/@.+/, ""),
        name: contactName || "",
        chat: chatType === "group" ? "group" : "dm",
        chatName: chatName || "",
        url,
        verdict   // "safe" | "malicious" | "not_checked"
    }
}

/* ── VirusTotal check with ledger + admin-only flags ── */
async function checkURLDetailed(url, sourceLabel, senderJid, contactName, chatType, chatName) {
    // No API key configured — record as not_checked, no scan.
    if (!VT_API_KEY) {
        appendLinkLedger(buildLinkEntry(url, senderJid, contactName, chatType, chatName, "not_checked"))
        return { allow: true, verdict: "not_checked", reason: "no_api_key" }
    }

    // A1 fix: trusted domains are declared safe by hostname — never by substring.
    if (isTrustedURL(url)) {
        // Trusted-SAFE checks are SILENT —
        // ledger only. The old per-link admin message was pure spam.
        appendLinkLedger(buildLinkEntry(url, senderJid, contactName, chatType, chatName, "safe"))
        return { allow: true, verdict: "safe", reason: "trusted" }
    }

    const lurl = url.toLowerCase()
    const cacheKey = urlVerdictCacheKey(url)

    if (state.urlCache.has(cacheKey)) {
        const c = state.urlCache.get(cacheKey)
        // Older in-memory entries had no directive TTL; cap them at the same
        // small bound rather than trusting the previous 24-hour assumption.
        const ttlMs = Number.isFinite(c.ttlMs) ? c.ttlMs : URL_CACHE_MAX_AGE_MS
        if (Number.isFinite(c.time) && ttlMs > 0 && Date.now() - c.time < ttlMs) {
            appendLinkLedger(buildLinkEntry(url, senderJid, contactName, chatType, chatName, c.safe ? "safe" : "malicious"))
            // Cached-SAFE is silent; a cached
            // UNSAFE verdict is now notified IMMEDIATELY (it never was before).
            if (!c.safe) notifyAdmin(`🚨 UNSAFE link (cached verdict)${sourceLabel ? `\nFrom: ${sourceLabel}` : ""}:\n${url}\nNo reply was sent to the contact.`)
            return { allow: c.safe, verdict: c.safe ? "safe" : "malicious", reason: "cached" }
        }
        state.urlCache.delete(cacheKey)
    }

    const queueFullResult = () => {
        /* The bounded wait queue is full — this link is NOT scanned.
           Ledger it and tell the owner immediately (never silent). */
        appendLinkLedger(buildLinkEntry(url, senderJid, contactName, chatType, chatName, "not_checked"))
        notifyAdmin(`⚠️ VirusTotal wait queue is full — a link from ${sourceLabel || "a sender"} was NOT scanned (ledgered not_checked):\n${url}`)
        return { allow: false, verdict: "not_checked", reason: "vt_queue_full" }
    }

    const MAX_RETRIES = 3
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            const postSlot = await vtAcquire()
            if (!postSlot) return queueFullResult()
            const res = await axios.post(
                "https://www.virustotal.com/api/v3/urls",
                new URLSearchParams({ url }),
                { headers: { "x-apikey": VT_API_KEY, "content-type": "application/x-www-form-urlencoded" }, timeout: VT_TIMEOUT_MS }
            )
            const id = res.data.data.id
            let attributes = null
            let reportHeaders = null
            // VT documents queued/in-progress stats as empty/partial. Poll only
            // the completed analysis for a verdict; the limiter spaces each GET.
            // https://docs.virustotal.com/reference/analyses-object
            for (let poll = 1; poll <= VT_ANALYSIS_MAX_POLLS; poll++) {
                const reportSlot = await vtAcquire()
                if (!reportSlot) return queueFullResult()
                const report = await axios.get(
                    `https://www.virustotal.com/api/v3/analyses/${id}`,
                    { headers: { "x-apikey": VT_API_KEY }, timeout: VT_TIMEOUT_MS }
                )
                attributes = report.data.data.attributes
                reportHeaders = report.headers
                if (attributes.status === "completed") break
            }
            if (!attributes || attributes.status !== "completed") {
                appendLinkLedger(buildLinkEntry(url, senderJid, contactName, chatType, chatName, "not_checked"))
                notifyAdmin(`⚠️ VirusTotal analysis did not complete after ${VT_ANALYSIS_MAX_POLLS} polls (not_checked; fail-open):\n${url}\nIt was allowed through without a safe verdict.`)
                return { allow: true, verdict: "not_checked", reason: "vt_incomplete" }
            }
            const stats = attributes.stats
            const safe = !(stats.malicious >= 1 || stats.suspicious > 0)
            const ttlMs = verdictCacheTtlMs(reportHeaders)
            if (ttlMs > 0) {
                if (state.urlCache.size >= URL_CACHE_MAX) state.urlCache.delete(state.urlCache.keys().next().value)
                state.urlCache.set(cacheKey, { safe, time: Date.now(), ttlMs })
            } else {
                // Missing, negative, private, or malformed freshness metadata
                // fails closed: this verdict must be checked again next time.
                state.urlCache.delete(cacheKey)
            }
            appendLinkLedger(buildLinkEntry(url, senderJid, contactName, chatType, chatName, safe ? "safe" : "malicious"))
            if (!safe) {
                // A fresh UNSAFE verdict is notified IMMEDIATELY — before,
                // the owner only learned about unsafe links from the daily digest.
                notifyAdmin(`🚨 UNSAFE link${sourceLabel ? `\nFrom: ${sourceLabel}` : ""}:\n${url}\nMalicious: ${stats.malicious} | Suspicious: ${stats.suspicious}\nNo reply was sent to the contact.`)
            } else {
                notifyAdminBatched("Safe link scans", `✅ SAFE ${url}${sourceLabel ? ` (from ${sourceLabel})` : ""}`)
            }
            return { allow: safe, verdict: safe ? "safe" : "malicious", reason: "virustotal" }
        } catch (e) {
            console.log(`⚠️  VT ERROR (attempt ${attempt}/${MAX_RETRIES}):`, e.message)
            if (attempt < MAX_RETRIES) await sleep(1000 * Math.pow(2, attempt - 1))
        }
    }
    // All retries failed → ledger marks not_checked; admin notified IMMEDIATELY
    // (not batched — a failed safety check must be visible now, not in 5 min).
    appendLinkLedger(buildLinkEntry(url, senderJid, contactName, chatType, chatName, "not_checked"))
    console.log(`⚠️  VT: All retries failed for ${lurl.substring(0, 60)} — allowing (fail open)`)
    notifyAdmin(`🚨 VirusTotal unreachable (fail-open): this link was NOT scanned:\n${url}${sourceLabel ? `\nFrom: ${sourceLabel}` : ""}\nIt was allowed through — treat unknown links with care.`)
    return { allow: true, verdict: "not_checked", reason: "vt_unavailable" }
}

// Backward-compatible boolean API for existing callers and tests. The message
// handler uses checkURLDetailed so unchecked queue overflow cannot look safe.
async function checkURL(...args) {
    const result = await checkURLDetailed(...args)
    return result.allow
}

module.exports = {
    vtAcquire, vtInitForTests, extractURLs, stripURLs, isTrustedURL, getHostname,
    getContactName, appendLinkLedger, buildLinkEntry, checkURLDetailed, checkURL, verdictCacheTtlMs, URL_SCAN_MAX_CHARS
}
