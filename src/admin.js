"use strict"
/* src/admin.js — admin commands (existing V6.5 set), notifications channel.

   Injected via init() to avoid circular imports:
     admin.init({ commitKnowledge, learn, reviewQueueCount, reviewNext,
                  reviewDelete, reviewDB, buildDigestText, computeAllMissingEmbeddings, refreshKnowledgeCache })
*/

const path = require("path")
const fs = require("fs-extra")

const { PATHS, VERSION, BRAND_NAME, OWNER_DISPLAY, saveSettingsResult, saveJSON } = require("./config")
const state = require("./state")
const { normalize, canonicalize } = require("./text")
const { getNumber } = require("./util")
const { isAdminChannel, notifyAdmin } = require("./notify")
const { logAdminActivity, logError } = require("./logging")
const { handoffRemainingMs } = require("./handoff")
const { hasActiveContext } = require("./memory")
const { topMisses, clearMisses } = require("./misses")
const { sendMediaFile } = require("./mediaSend")

let deps = null
function init(d) { deps = d }

// Typed storage results are used in production. Legacy dependency shapes stay
// valid for older callers and test fixtures without hiding real DB failures.
function nextReviewResult() {
    return deps.reviewNextResult ? deps.reviewNextResult() : { ok: true, value: deps.reviewNext() }
}
function reviewCountResult() {
    return deps.reviewQueueCountResult ? deps.reviewQueueCountResult() : { ok: true, value: deps.reviewQueueCount() }
}
function deleteReviewResult(id) {
    return deps.reviewDeleteResult ? deps.reviewDeleteResult(id) : { ok: true, value: deps.reviewDelete(id) }
}
function reviewUnavailableReply() {
    return "🚨 Review queue storage is unavailable. No queue decision was made; check logs/errors.txt."
}

function setReviewCurrentId(id) { state.reviewCurrentId = id }

// The numbers an admin listed with !review <N>, in the order shown, so a
// later !approve / !reject <spec> can map a number back to its pending row.
// Kept module-local on purpose — it never outlives the process.
let shownBatch = []

/* Flags that force a second look before !approve — a committed answer
   becomes an auto-reply to EVERY future customer. */
function reviewFlags(text) {
    const t = String(text || "")
    const flags = []
    if (/(https?:\/\/|www\.|[a-z0-9-]+\.(com|net|org|io|xyz|link|top|in|info|biz)\b)/i.test(t)) flags.push("⚠️ link")
    if (/\b(bkash|nagad|rocket|upi|paytm|payment|account no|a\/c|card no)\b/i.test(t)) flags.push("⚠️ payment")
    if (/\d[\d\s-]{8,}\d/.test(t)) flags.push("⚠️ long-number")
    return flags.length ? `   [${flags.join(" ")}]` : ""
}

function formatIds(ids) {
    const sorted = [...ids].sort((a, b) => a - b)
    if (sorted.length === 0) return ""
    if (sorted.length === 1) return String(sorted[0])
    const contiguous = sorted.every((v, i) => i === 0 || v === sorted[i - 1] + 1)
    return contiguous ? `${sorted[0]}-${sorted[sorted.length - 1]}` : sorted.join(",")
}

// The one place a pending row becomes a knowledge-base entry — the single
// !approve and the numbered !approve <spec> both route through it, so there is
// a single commit + remove path to keep correct.
const reviewMutationLocks = new Set()
async function approveRowById(id) {
    if (reviewMutationLocks.has(id)) return { ok: false, busy: true, id }
    reviewMutationLocks.add(id)
    try { return await approveRowByIdUnlocked(id) }
    finally { reviewMutationLocks.delete(id) }
}

async function approveRowByIdUnlocked(id) {
    const row = deps.reviewDB.prepare("SELECT * FROM pending WHERE id = ?").get(id)
    if (!row) return { ok: false, gone: true }
    let commit
    try {
        if (typeof deps.commitKnowledgeResult === "function") {
            const detailed = await deps.commitKnowledgeResult(row.question, row.answer)
            commit = typeof detailed === "boolean"
                ? { ok: detailed, reason: detailed ? undefined : "legacy_failure" }
                : detailed
        } else {
            const ok = await deps.commitKnowledge(row.question, row.answer)
            commit = { ok, reason: ok ? undefined : "legacy_failure" }
        }
    } catch (e) {
        logError("admin.approveRowById", "knowledge commit threw before pending review deletion", e)
        commit = { ok: false, reason: "persistence", rollbackFailed: false }
    }
    if (!commit || commit.ok !== true) {
        const reason = commit && commit.reason ? commit.reason : "legacy_failure"
        const failure = { ok: false, failed: true, reason, id: row.id }
        if (reason === "persistence" || reason === "recovery_required") {
            failure.save_failed = true
            failure.rollbackFailed = reason === "recovery_required" || !!(commit && commit.rollbackFailed)
        }
        return failure
    }
    const deletion = deleteReviewResult(row.id)
    if (!deletion.ok) {
        try { notifyAdmin(`🚨 Review #${row.id} was committed, but review storage became unavailable before its pending row was removed. Do NOT approve it again; check logs/errors.txt.`) } catch { }
        return { ok: false, committed: true, delete_failed: true, review_unavailable: true, id: row.id }
    }
    const removed = deletion.value
    if (!removed) {
        let stillPending = false
        try { stillPending = !!deps.reviewDB.prepare("SELECT 1 AS found FROM pending WHERE id = ?").get(row.id) }
        catch { stillPending = true }
        if (stillPending) {
            const err = new Error(`pending review id ${row.id}`)
            logError("admin.approveRowById", "knowledge committed but pending review deletion failed", err)
            try { notifyAdmin(`🚨 Review #${row.id} was committed, but its pending row could not be removed. Do NOT approve it again; check logs/errors.txt.`) } catch { }
            return { ok: false, committed: true, delete_failed: true, id: row.id }
        }
    }
    return { ok: true, id: row.id }
}

// Every approve/reject door uses the same per-ID lock. Chat keeps its legacy
// already-missing-row success; dashboard gets a strict not_found result.
async function rejectRowById(id, options) {
    const o = options || {}
    if (reviewMutationLocks.has(id)) return { ok: false, busy: true, id }
    reviewMutationLocks.add(id)
    try {
        const row = deps.reviewDB.prepare("SELECT id FROM pending WHERE id = ?").get(id)
        if (!row) return { ok: !!o.missingOk, gone: true, id }
        const deletion = deleteReviewResult(id)
        if (!deletion.ok) return { ok: false, delete_failed: true, review_unavailable: true, id }
        if (deletion.value) return { ok: true, id }
        let stillPending = true
        try { stillPending = !!deps.reviewDB.prepare("SELECT 1 AS found FROM pending WHERE id = ?").get(id) } catch { }
        if (!stillPending && o.missingOk) return { ok: true, id }
        return { ok: false, delete_failed: true, id }
    } finally { reviewMutationLocks.delete(id) }
}

// Turn "<spec>" (e.g. "1-3", "1,4", "2") into the ids behind the numbers the
// admin just listed. Anything that isn't a clean number / comma list / range,
// or any number that wasn't shown, resolves to a no-op the caller reports
// (all-or-nothing: the caller changes nothing until every check passes).
function resolveShownSelection(spec) {
    if (shownBatch.length === 0) return { empty: true }
    const parts = spec.split(",").map(p => p.trim()).filter(Boolean)
    const wanted = []
    for (const part of parts) {
        const range = /^(\d+)\s*-\s*(\d+)$/.exec(part)
        if (range) {
            const a = Number(range[1]), b = Number(range[2])
            for (let i = Math.min(a, b); i <= Math.max(a, b); i++) wanted.push(i)
        } else if (/^\d+$/.test(part)) {
            wanted.push(Number(part))
        } else {
            return { malformed: true }
        }
    }
    if (wanted.length === 0) return { malformed: true }
    const byN = new Map(shownBatch.map(e => [e.n, e.id]))
    const bad = [...new Set(wanted.filter(n => !byN.has(n)))]
    if (bad.length > 0) {
        const nums = shownBatch.map(e => e.n)
        return { rejected: true, bad, lo: Math.min(...nums), hi: Math.max(...nums) }
    }
    const seen = new Set(), ids = []
    for (const n of wanted) { const id = byN.get(n); if (!seen.has(id)) { seen.add(id); ids.push(id) } }
    return { ok: true, ids }
}

function collectStats(readDbs) {
    const dbs = readDbs || {}
    const convoDB = dbs.convoDB || deps.convoDB
    const knowledgeDB = dbs.knowledgeDB || deps.knowledgeDB
    const reviewDB = dbs.reviewDB || deps.reviewDB
    const kCount = state.knowledgeCache.length
    const reviewStatus = dbs.reviewDB ? null : reviewCountResult()
    const pendingReview = dbs.reviewDB
        ? reviewDB.prepare("SELECT COUNT(*) as c FROM pending").get().c
        : reviewStatus.ok ? reviewStatus.value : null
    return {
        version: VERSION,
        knowledge_entries: kCount,
        embedded_entries: state.knowledgeCache.filter(r => r.embedding != null).length,
        pending_review: pendingReview,
        review_store_available: dbs.reviewDB ? true : reviewStatus.ok,
        users_in_memory: Object.keys(state.persistentMemory).length,
        active_contexts: collectContexts().length,
        dm_messages: convoDB.prepare("SELECT COUNT(*) as c FROM conversations WHERE user NOT LIKE '%@g.us'").get().c,
        group_messages: convoDB.prepare("SELECT COUNT(*) as c FROM conversations WHERE user LIKE '%@g.us'").get().c,
        llm_calls: state.llmCallCount,
        knowledge_hits: state.knowledgeHitCount,
        semantic_ready: !!state.embedReady,
        llm_available: !!state.llmAvailable,
        learning: !!state.settings.learning,
        blacklisted_users: state.settings.blacklist.length,
        learn_blocked: state.settings.learnBlock.length,
        whitelisted_groups: state.settings.groupWhitelist.length,
        blocked_groups: state.settings.groupBlacklist.length,
        dnd: { ...state.settings.dndSchedule },
        dry_run: !!state.settings.dryRun,
        quiet: !!state.settings.quiet,
        debug: !!state.settings.debug,
        global_pause_until: state.globalPauseUntil || 0,
        globally_paused: require("./pause").isGloballyPaused(),
        top_used: knowledgeDB.prepare("SELECT message, uses FROM knowledge ORDER BY uses DESC LIMIT 3").all()
    }
}

function formatStatsText(stats) {
    const kCount = stats.knowledge_entries
    const topStr = stats.top_used.map(r => `  "${r.message.substring(0, 30)}..." (${r.uses}x)`).join("\n") || "  (none yet)"
    return `📊 Bot Stats v${stats.version}\n──────────────────────\n` +
        `Knowledge entries  : ${kCount}\n` +
        `Embedded entries   : ${stats.embedded_entries}/${kCount}\n` +
        `Pending review     : ${stats.review_store_available === false ? "unavailable" : stats.pending_review}\n` +
        `Users in memory    : ${stats.users_in_memory}\n` +
        `Active contexts    : ${stats.active_contexts}\n` +
        `DM messages        : ${stats.dm_messages}\n` +
        `Group messages     : ${stats.group_messages}\n` +
        `LLM calls (session): ${stats.llm_calls}\n` +
        `Knowledge hits (s) : ${stats.knowledge_hits}\n` +
        `Semantic model     : ${stats.semantic_ready ? "✅ ready" : "⏳ loading"}\n` +
        `LM Studio          : ${stats.llm_available ? "✅ online" : "⚠️ offline"}\n` +
        `Learning           : ${stats.learning ? "ON ✅" : "OFF ⛔"}\n` +
        `Blacklisted users  : ${stats.blacklisted_users}\n` +
        `Learn-blocked      : ${stats.learn_blocked}\n` +
        `Whitelisted groups : ${stats.whitelisted_groups}\n` +
        `Blocked groups     : ${stats.blocked_groups}\n` +
        `DND quiet hours    : ${stats.dnd.enabled ? `${stats.dnd.start}–${stats.dnd.end} IST` : "off"}\n` +
        `Dry-run            : ${stats.dry_run ? "ON 🧪" : "off"}\n` +
        `Quiet              : ${stats.quiet ? "ON 🤫" : "off"}\n` +
        `Debug              : ${stats.debug ? "ON 🐞" : "off"}\n\n` +
        `Top used entries:\n${topStr}`
}

function collectContexts() {
    const rows = []
    for (const [u, ctx] of state.convoMemory.entries()) {
        if (!hasActiveContext(u)) continue
        rows.push({
            id: getNumber(u),
            messages: ctx.messages.length,
            age_s: Math.round((Date.now() - ctx.lastActivity) / 1000),
            tone: ctx.profile ? ctx.profile.tone : "?"
        })
    }
    return rows
}

function collectHandoffs() {
    const rows = []
    for (const chatId of state.handoffUntil.keys()) {
        const remainingMs = handoffRemainingMs(chatId)
        if (remainingMs > 0) rows.push({ id: getNumber(chatId), remaining_s: Math.ceil(remainingMs / 1000) })
    }
    return rows
}

/* Apply one knowledge DB + JSON mutation. A JSON failure throws inside the
   synchronous SQLite transaction, so the DB rolls back before live entries
   or search caches are replaced. File rollback uses the same exact-byte
   helpers as commitKnowledgeResult; crash-safe cross-store atomicity is out
   of scope. */
function runKnowledgeMutation(nextEntries, dbWork) {
    const previousEntries = state.knowledge.entries
    const candidateData = { ...state.knowledge, entries: nextEntries }
    const canRestore = typeof deps.knowledgeBytes === "function" &&
        typeof deps.restoreKnowledgeBytes === "function" &&
        typeof deps.serializeKnowledgeJSON === "function"
    let previousRaw = null
    let candidateRaw = null
    if (canRestore) {
        try {
            previousRaw = deps.knowledgeBytes()
            candidateRaw = deps.serializeKnowledgeJSON(candidateData)
        } catch (e) {
            logError("admin.runKnowledgeMutation", "could not snapshot knowledge.json before mutation", e)
            return { ok: false, rollbackFailed: false }
        }
    }
    let saveAttempted = false
    try {
        const mutateTx = deps.knowledgeDB.transaction(() => {
            dbWork()
            state.knowledge.entries = nextEntries
            saveAttempted = true
            if (deps.saveKnowledgeJSON(candidateData) === false) throw new Error("knowledge.json durable save failed")
        })
        mutateTx()
    } catch (e) {
        state.knowledge.entries = previousEntries
        let rollbackFailed = false
        if (saveAttempted) {
            if (!canRestore) {
                rollbackFailed = true
            } else {
                let currentRaw
                try { currentRaw = deps.knowledgeBytes() }
                catch { rollbackFailed = true }
                if (!rollbackFailed) {
                    if (currentRaw === candidateRaw) {
                        if (!deps.restoreKnowledgeBytes(previousRaw)) rollbackFailed = true
                    } else if (currentRaw !== previousRaw) {
                        rollbackFailed = true
                    }
                }
            }
        }
        logError("admin.runKnowledgeMutation", rollbackFailed
            ? "knowledge mutation failed and JSON rollback needs owner recovery"
            : "knowledge mutation failed; database transaction rolled back", e)
        return { ok: false, rollbackFailed }
    }
    // The mutation is durable now. A cache rebuild problem is logged, not
    // misreported as a failed disk write.
    try { deps.refreshKnowledgeCache() }
    catch (e) { logError("admin.runKnowledgeMutation", "search-cache refresh after durable mutation failed", e) }
    return { ok: true, rollbackFailed: false }
}
function knowledgeMutationFailureReply(replyOrLog, result) {
    return replyOrLog(result.rollbackFailed
        ? "🚨 Knowledge change was not saved and JSON recovery is required. Check logs/errors.txt before retrying."
        : "⚠️ Knowledge change was not saved. Previous data is intact; check logs/errors.txt.")
}

/* Settings mutations are synchronous so no chat/digest/dashboard work can
   interleave between snapshot, mutation, save, and rollback. Root object
   identity is preserved; nested container identity is not part of the contract. */
function restoreSettingsSnapshot(snapshot, globalPauseUntil) {
    for (const key of Object.keys(state.settings)) {
        if (!Object.prototype.hasOwnProperty.call(snapshot, key)) delete state.settings[key]
    }
    Object.assign(state.settings, snapshot)
    state.globalPauseUntil = globalPauseUntil
}
function runSettingsMutation(mutate) {
    let snapshot
    let globalPauseUntil
    try {
        snapshot = structuredClone(state.settings)
        globalPauseUntil = state.globalPauseUntil
    } catch (e) {
        logError("admin.runSettingsMutation", "settings snapshot failed before mutation", e)
        return { ok: false, rollbackFailed: false }
    }
    try {
        mutate()
    } catch (e) {
        restoreSettingsSnapshot(snapshot, globalPauseUntil)
        logError("admin.runSettingsMutation", "settings mutation threw; runtime state rolled back", e)
        return { ok: false, rollbackFailed: false }
    }
    let saved
    try { saved = saveSettingsResult() }
    catch (e) {
        saved = { ok: false, rollbackFailed: true }
        logError("admin.runSettingsMutation", "settings save threw; disk state is unknown", e)
    }
    if (saved.ok) return { ok: true, rollbackFailed: false }
    restoreSettingsSnapshot(snapshot, globalPauseUntil)
    return { ok: false, rollbackFailed: !!saved.rollbackFailed }
}
function settingsMutationFailureReply(replyOrLog, result) {
    return replyOrLog(result.rollbackFailed
        ? "🚨 Settings change was not saved and settings.json recovery is required. Runtime was rolled back, but the file may differ. Do not retry before checking logs/errors.txt."
        : "⚠️ Settings change was not saved. The runtime change was rolled back; check logs/errors.txt before retrying.")
}

/* One implementation, two doors. Chat keeps its WhatsApp reply behavior;
   the dashboard collects the exact same replies into a JSON result. */
async function executeCommand(rawMsg, options) {
    const o = options || {}
    const source = o.source === "dashboard" ? "dashboard" : "chat"
    const message = o.message || null
    const replies = o.replies || null
    const dbOverrides = o.dbOverrides || null
    const msg = String(rawMsg == null ? "" : rawMsg).trim()
    logAdminActivity(`${source === "dashboard" ? "[DASHBOARD]" : "[CMD]"} ${msg}`)

    const replyOrLog = async (text) => {
        if (source === "dashboard") {
            logAdminActivity(`[DASHBOARD REPLY] ${text}`)
            if (replies) replies.push(text)
            return true
        }
        logAdminActivity(`[REPLY] ${text}`)
        require("./tracking").preRegisterBotText(text)
        await message.reply(text)
        return true
    }

    if (msg === "!help") {
        return replyOrLog(
            `🤖 ${BRAND_NAME} v${VERSION} commands:\n` +
            `!pause !resume !train q|a !forget q\n` +
            `!blacklist n !whitelist n !learning on/off\n` +
            `!group_allow [id] !group_block [id]\n` +
            `!learn_allow n !learn_block n\n` +
            `!review [2-10] !approve [1,3|2-5] !reject [1,3|2-5] !export_kb\n` +
            `!correct old|new\n` +
            `!backup !stats !context !clean_knowledge !misses !sendmedia\n` +
            `!changet <chat|global> <seconds>\n` +
            `!dnd_set hh:mm hh:mm !dnd_off\n` +
            `!debug on/off !dryrun on/off !quiet on/off !digest\n` +
            `Version: v${VERSION}`
        )
    }
    if (msg === "!pause") {
        const until = Date.now() + state.settings.globalPauseDuration * 1000
        const saved = runSettingsMutation(() => require("./pause").setGlobalPause(until, false))
        if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
        return replyOrLog(`⏸ Bot globally paused (${state.settings.globalPauseDuration}s).`)
    }
    if (msg === "!resume") {
        const saved = runSettingsMutation(() => require("./pause").setGlobalPause(0, false))
        if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
        return replyOrLog("▶️ Bot resumed.")
    }
    if (msg.startsWith("!train ")) {
        const content = msg.slice(7).trim()
        const split = content.indexOf("|")
        if (split > 0) {
            const q = content.substring(0, split).trim()
            const a = content.substring(split + 1).trim()
            const ok = await deps.learn(q, a)
            return replyOrLog(ok ? `✅ Trained:\nQ: ${q}\nA: ${a}` : `⚠️ Entry was not saved. It may be a duplicate, rejected by quality filters, or knowledge.json could not be written. Check logs/errors.txt.`)
        }
        return replyOrLog("⚠️ Format: !train question|answer")
    }
    if (msg.startsWith("!forget ")) {
        // Stored keys are normalize(canonicalize(q)) — the admin lookup used
        // plain normalize(), which keeps punctuation, so "!forget what's the
        // price?" silently removed 0 rows. Canonicalize the input to match.
        const target = normalize(canonicalize(msg.slice(8).trim()))
        const before = state.knowledge.entries.length
        const nextEntries = state.knowledge.entries.filter(e => normalize(e.message) !== target)
        const removed = before - nextEntries.length
        const saved = runKnowledgeMutation(nextEntries, () => {
            deps.knowledgeDB.prepare("DELETE FROM knowledge WHERE message = ?").run(target)
        })
        if (!saved.ok) return knowledgeMutationFailureReply(replyOrLog, saved)
        return replyOrLog(`🗑️ Removed ${removed} entr${removed === 1 ? "y" : "ies"}.`)
    }
    if (msg.startsWith("!blacklist ")) {
        const target = msg.slice(11).trim()
        if (target && !state.settings.blacklist.includes(target)) {
            const saved = runSettingsMutation(() => { state.settings.blacklist.push(target) })
            if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
            return replyOrLog(`🚫 Blacklisted: ${target} (no reply, no learning — logging continues)`)
        }
        return replyOrLog(`ℹ️ Already blacklisted.`)
    }
    if (msg.startsWith("!whitelist ")) {
        const target = msg.slice(11).trim()
        const saved = runSettingsMutation(() => {
            state.settings.blacklist = state.settings.blacklist.filter(u => u !== target)
        })
        if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
        return replyOrLog(`✅ Un-blacklisted: ${target}`)
    }
    if (msg.startsWith("!learn_block ")) {
        const target = msg.slice(13).trim()
        if (target && !state.settings.learnBlock.includes(target)) {
            const saved = runSettingsMutation(() => { state.settings.learnBlock.push(target) })
            if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
            return replyOrLog(`⛔ Learning blocked from: ${target} (replies continue normally)`)
        }
        return replyOrLog(`ℹ️ Already learn-blocked.`)
    }
    if (msg.startsWith("!learn_allow ")) {
        const target = msg.slice(13).trim()
        const saved = runSettingsMutation(() => {
            state.settings.learnBlock = state.settings.learnBlock.filter(u => u !== target)
        })
        if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
        return replyOrLog(`✅ Learning re-enabled from: ${target}`)
    }
    if (msg === "!learning on") {
        const saved = runSettingsMutation(() => { state.settings.learning = true })
        if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
        return replyOrLog("✅ Learning enabled.")
    }
    if (msg === "!learning off") {
        const saved = runSettingsMutation(() => { state.settings.learning = false })
        if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
        return replyOrLog("⛔ Learning disabled.")
    }
    if (msg.startsWith("!group_allow")) {
        let target = msg.slice(12).trim()
        if (!target && source !== "dashboard" && message && message.from.endsWith("@g.us")) target = message.from
        if (target) {
            if (!state.settings.groupWhitelist.includes(target)) {
                const saved = runSettingsMutation(() => {
                    state.settings.groupWhitelist.push(target)
                    state.settings.groupBlacklist = state.settings.groupBlacklist.filter(g => g !== target)
                })
                if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
                return replyOrLog(`✅ Group allowed: ${target}`)
            }
            return replyOrLog(`ℹ️ Group already allowed.`)
        }
        return replyOrLog("⚠️ Specify a group ID or run this command inside a group.")
    }
    if (msg.startsWith("!group_block")) {
        let target = msg.slice(12).trim()
        if (!target && source !== "dashboard" && message && message.from.endsWith("@g.us")) target = message.from
        if (target) {
            if (!state.settings.groupBlacklist.includes(target)) {
                const saved = runSettingsMutation(() => {
                    state.settings.groupBlacklist.push(target)
                    state.settings.groupWhitelist = state.settings.groupWhitelist.filter(g => g !== target)
                })
                if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
                return replyOrLog(`🚫 Group blocked: ${target}`)
            }
            return replyOrLog(`ℹ️ Group already blocked.`)
        }
        return replyOrLog("⚠️ Specify a group ID or run this this command inside a group.")
    }
    // --- V6.5 commands ---
    if (msg.startsWith("!review ")) {
        const n = Number(msg.slice(8).trim())
        if (!Number.isInteger(n) || n < 2 || n > 10) {
            return replyOrLog("⚠️ !review takes a number from 2 to 10 (plain !review shows just one).")
        }
        const rows = deps.reviewDB.prepare("SELECT * FROM pending ORDER BY id ASC LIMIT ?").all(n)
        if (rows.length === 0) return replyOrLog("📭 Review queue is empty.")
        shownBatch = rows.map((row, i) => ({ n: i + 1, id: row.id }))
        // S4 fix: the FULL question and answer are shown — clipping hid
        // payloads from the human gate that !approve commits to the brain.
        const lines = rows.map((row, i) =>
            `${i + 1}. [#${row.id}] Q: ${row.question}${reviewFlags(row.question)}\nA: ${row.answer}${reviewFlags(row.answer)}`)
        const nums = shownBatch.map(e => e.n)
        return replyOrLog(
            `📋 Next ${rows.length} pending — reply !approve / !reject with the numbers (e.g. !approve 1-2):\n` +
            lines.join("\n") +
            `\n\nShown: ${nums[0]}–${nums[nums.length - 1]}`
        )
    }
    if (msg === "!review") {
        shownBatch = []   // a fresh single show invalidates any listed numbers
        const next = nextReviewResult()
        if (!next.ok) return replyOrLog(reviewUnavailableReply())
        const row = next.value
        if (!row) return replyOrLog("📭 Review queue is empty.")
        const count = reviewCountResult()
        if (!count.ok) return replyOrLog(reviewUnavailableReply())
        setReviewCurrentId(row.id)
        return replyOrLog(
            `📋 Pending entry #${row.id} of ${count.value}:\n\n` +
            `Q: ${row.question}\n` +
            `A: ${row.answer}\n` +
            `${row.context ? `Context: ${row.context}\n` : ""}` +
            `\nReply !approve to commit, !reject to discard.`
        )
    }
    if (msg.startsWith("!approve ")) {
        const picked = resolveShownSelection(msg.slice(9).trim())
        if (picked.empty) return replyOrLog("⚠️ Nothing listed yet — use !review 2-10 first.")
        if (picked.malformed) return replyOrLog("⚠️ Format: !approve <numbers> — e.g. !approve 1,3 or !approve 2-5")
        if (picked.rejected) return replyOrLog(`⚠️ Unknown number${picked.bad.length > 1 ? "s" : ""} ${picked.bad.join(", ")} — shown ${picked.lo}–${picked.hi}. Nothing committed.`)
        const committed = [], skipped = [], partial = [], inProgress = [], saveFailed = [], recoveryRequired = []
        for (const id of picked.ids) {
            const res = await approveRowById(id)
            if (res.ok) committed.push(id)
            else if (res.delete_failed) partial.push(id)
            else if (res.busy) inProgress.push(id)
            else if (res.save_failed && res.rollbackFailed) recoveryRequired.push(id)
            else if (res.save_failed) saveFailed.push(id)
            else skipped.push(id)
        }
        if (inProgress.length) return replyOrLog(`⚠️ Entry id${inProgress.length === 1 ? "" : "s"} ${formatIds(inProgress)} ${inProgress.length === 1 ? "is" : "are"} already being changed. Try again after that action finishes.`)
        if (partial.length) return replyOrLog(`🚨 Knowledge committed, but pending deletion failed for id${partial.length === 1 ? "" : "s"} ${formatIds(partial)}. Do NOT approve again; check logs/errors.txt.`)
        if (recoveryRequired.length) return replyOrLog(`🚨 Knowledge storage needs recovery for id${recoveryRequired.length === 1 ? "" : "s"} ${formatIds(recoveryRequired)}. Pending row${recoveryRequired.length === 1 ? " is" : "s are"} kept. Do NOT retry before checking logs/errors.txt.${committed.length ? ` Approved separately: ${formatIds(committed)}.` : ""}`)
        if (saveFailed.length) return replyOrLog(`⚠️ Knowledge was not saved for id${saveFailed.length === 1 ? "" : "s"} ${formatIds(saveFailed)}. Pending row${saveFailed.length === 1 ? " is" : "s are"} kept; check logs/errors.txt.${committed.length ? ` Approved separately: ${formatIds(committed)}.` : ""}`)
        if (committed.length === 0) return replyOrLog("⚠️ Nothing committed — those entries are gone or already in the knowledge base.")
        let out = `✅ Approved ${committed.length} (${committed.length === 1 ? "id" : "ids"} ${formatIds(committed)})`
        if (skipped.length) out += `\n⚠️ ${skipped.length} left pending (gone or a duplicate).`
        return replyOrLog(out)
    }
    if (msg === "!approve") {
        if (!state.reviewCurrentId) return replyOrLog("⚠️ Nothing shown yet — use !review first.")
        const res = await approveRowById(state.reviewCurrentId)
        if (res.gone) { state.reviewCurrentId = null; return replyOrLog("⚠️ Entry no longer exists.") }
        if (res.busy) return replyOrLog("⚠️ This entry is already being changed. Try again after that action finishes.")
        if (res.save_failed) return replyOrLog(res.rollbackFailed
            ? `🚨 Knowledge storage needs recovery. Pending row #${state.reviewCurrentId} is kept. Do NOT retry before checking logs/errors.txt.`
            : `⚠️ Knowledge was not saved. Pending row #${state.reviewCurrentId} is kept; check logs/errors.txt.`)
        if (res.delete_failed) return replyOrLog(`🚨 Knowledge committed, but pending row #${state.reviewCurrentId} could not be removed. Do NOT approve again; check logs/errors.txt.`)
        if (!res.ok) return replyOrLog("⚠️ Commit failed (likely a duplicate of an existing entry) — use !reject to discard it.")
        state.reviewCurrentId = null
        const next = nextReviewResult()
        if (!next.ok) return replyOrLog(`✅ Committed to knowledge base.\n${reviewUnavailableReply()}`)
        const row = next.value
        return replyOrLog(`✅ Committed to knowledge base.${row ? `\n\nNext pending (#${row.id}):\nQ: ${row.question}\nA: ${row.answer}\n!approve / !reject` : "\nQueue is now empty."}`)
    }
    if (msg.startsWith("!reject ")) {
        const picked = resolveShownSelection(msg.slice(8).trim())
        if (picked.empty) return replyOrLog("⚠️ Nothing listed yet — use !review 2-10 first.")
        if (picked.malformed) return replyOrLog("⚠️ Format: !reject <numbers> — e.g. !reject 1,3 or !reject 2-5")
        if (picked.rejected) return replyOrLog(`⚠️ Unknown number${picked.bad.length > 1 ? "s" : ""} ${picked.bad.join(", ")} — shown ${picked.lo}–${picked.hi}. Nothing changed.`)
        const removed = [], busy = []
        for (const id of picked.ids) {
            const result = await rejectRowById(id, { missingOk: true })
            if (result.ok) removed.push(id)
            else if (result.busy) busy.push(id)
        }
        if (busy.length) return replyOrLog(`⚠️ Entry id${busy.length === 1 ? "" : "s"} ${formatIds(busy)} ${busy.length === 1 ? "is" : "are"} already being changed. Try again after that action finishes.`)
        if (removed.length === 0) return replyOrLog("⚠️ Nothing discarded — those entries are already gone.")
        return replyOrLog(`🗑️ Rejected ${removed.length} (${removed.length === 1 ? "id" : "ids"} ${formatIds(removed)})`)
    }
    if (msg === "!reject") {
        if (!state.reviewCurrentId) return replyOrLog("⚠️ Nothing shown yet — use !review first.")
        const removed = await rejectRowById(state.reviewCurrentId, { missingOk: true })
        if (removed.busy) return replyOrLog("⚠️ This entry is already being changed. Try again after that action finishes.")
        if (removed.delete_failed) return replyOrLog("⚠️ Failed to remove the pending entry. Check logs/errors.txt and try !review again.")
        state.reviewCurrentId = null
        const next = nextReviewResult()
        if (!next.ok) return replyOrLog(`🗑️ Discarded.\n${reviewUnavailableReply()}`)
        const row = next.value
        return replyOrLog(`🗑️ Discarded.${row ? `\n\nNext pending (#${row.id}):\nQ: ${row.question}\nA: ${row.answer}\n!approve / !reject` : "\nQueue is now empty."}`)
    }
    if (msg === "!export_kb") {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-")
        const file = path.join(PATHS.LOG_BACKUPS, `kb_export_${stamp}.txt`)
        let out = `# Knowledge base export — ${BRAND_NAME} v${VERSION}\n# ${new Date().toISOString()}\n# Total entries: ${state.knowledgeCache.length}\n\n`
        for (const row of state.knowledgeCache) {
            out += `--- #${row.id} (uses: ${row.uses || 0}) ---\nQ: ${row.message}\nA: ${row.reply}\n\n`
        }
        try {
            fs.writeFileSync(file, out)
            return replyOrLog(`📤 Knowledge base exported:\n${state.knowledgeCache.length} entries → ${file}`)
        } catch (e) {
            return replyOrLog(`⚠️ Export failed: ${e.message}`)
        }
    }
    if (msg.startsWith("!correct ")) {
        const content = msg.slice(9).trim()
        const split = content.indexOf("|")
        if (split <= 0) return replyOrLog("⚠️ Format: !correct old text|new reply")
        const oldQ = normalize(canonicalize(content.substring(0, split).trim()))   // same canonical form as the stored keys
        const newA = content.substring(split + 1).trim()
        const row = deps.knowledgeDB.prepare("SELECT id FROM knowledge WHERE message = ?").get(oldQ)
        if (!row) return replyOrLog(`⚠️ No entry found for:\n"${oldQ.substring(0, 60)}"`)
        const nextEntries = state.knowledge.entries.map(e => normalize(e.message) === oldQ
            ? { ...e, reply: newA.substring(0, 500) }
            : e)
        const saved = runKnowledgeMutation(nextEntries, () => {
            deps.knowledgeDB.prepare("UPDATE knowledge SET reply = ?, embedding = NULL WHERE id = ?").run(newA.substring(0, 500), row.id)
        })
        if (!saved.ok) return knowledgeMutationFailureReply(replyOrLog, saved)
        const { getEmbedding } = require("./embeddings")
        const emb = await getEmbedding(oldQ)
        if (emb) {
            try { deps.knowledgeDB.prepare("UPDATE knowledge SET embedding = ? WHERE id = ?").run(require("./text").embeddingToBuffer(emb), row.id) } catch (e) { logError("admin.!correct", "embedding update after correction failed", e) }
            deps.refreshKnowledgeCacheEmbeddings()
        }
        return replyOrLog(`✅ Corrected:\nQ: ${oldQ}\nNew A: ${newA}`)
    }
    if (msg === "!backup") {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-")
        const dir = path.join(PATHS.LOG_BACKUPS, `backup_${stamp}`)
        const staging = dir + ".tmp"
        try {
            fs.removeSync(staging)
            fs.ensureDirSync(staging)
            fs.copySync(PATHS.KNOWLEDGE, path.join(staging, "knowledge.json"))
            fs.copySync(PATHS.SETTINGS, path.join(staging, "settings.json"))
            // better-sqlite3's documented online backup includes WAL contents
            // and rejects on failure: https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md#backupdestination-options---promise
            await deps.convoDB.backup(path.join(staging, "conversations.db"))
            // Publish only a complete three-file backup. Any earlier failure
            // leaves the staging folder for cleanup, never a success reply.
            fs.moveSync(staging, dir)
            return replyOrLog(`💾 Backed up to ${dir}`)
        } catch (e) {
            try { fs.removeSync(staging) } catch { }
            logError("admin.backup", "backup failed; staging removed and no backup success was reported", e)
            return replyOrLog("⚠️ Backup failed — no complete backup was saved. Check logs/errors.txt.")
        }
    }
    if (msg.startsWith("!changet ")) {
        const parts = msg.slice(9).trim().split(/\s+/)
        if (parts.length < 2) return replyOrLog("⚠️ Format: !changet <chat_id | global> <seconds>")
        const secs = Number(parts[parts.length - 1])
        if (!Number.isFinite(secs) || secs < 0) return replyOrLog("⚠️ Seconds must be a number ≥ 0.")
        if (parts[0].toLowerCase() === "global" && parts.length === 2) {
            const saved = runSettingsMutation(() => { state.settings.globalPauseDuration = secs })
            if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
            return replyOrLog(`✅ Global !pause duration set to ${secs}s.`)
        }
        const target = parts.slice(0, -1).join(" ")
        const saved = runSettingsMutation(() => { state.settings.customPauseDurations[target] = secs })
        if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
        return replyOrLog(`✅ "${OWNER_DISPLAY}" pause for ${target} set to ${secs}s.`)
    }
    if (msg.startsWith("!dnd_set")) {
        const parts = msg.slice(8).trim().split(/\s+/).filter(Boolean)
        if (parts.length !== 2) return replyOrLog("⚠️ Format: !dnd_set 23:00 07:00 (IST)")
        const start = require("./util").parseHHMM(parts[0]), end = require("./util").parseHHMM(parts[1])
        if (start === null || end === null) return replyOrLog("⚠️ Times must be HH:MM (24h, IST).")
        const saved = runSettingsMutation(() => {
            state.settings.dndSchedule = { enabled: true, start: parts[0], end: parts[1] }
        })
        if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
        return replyOrLog(`🌙 Quiet hours set: ${parts[0]}–${parts[1]} IST. Replies paused inside the window; logging continues.`)
    }
    if (msg === "!dnd_off") {
        const saved = runSettingsMutation(() => { state.settings.dndSchedule.enabled = false })
        if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
        return replyOrLog("☀️ Quiet hours disabled.")
    }
    if (msg === "!debug on" || msg === "!debug off") {
        const saved = runSettingsMutation(() => { state.settings.debug = msg.endsWith("on") })
        if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
        return replyOrLog(state.settings.debug ? "🐞 Debug mode ON — extra console detail." : "🐞 Debug mode OFF.")
    }
    if (msg === "!dryrun on" || msg === "!dryrun off") {
        const saved = runSettingsMutation(() => { state.settings.dryRun = msg.endsWith("on") })
        if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
        return replyOrLog(state.settings.dryRun ? "🧪 Dry-run mode ON — no replies will actually be sent; decisions logged only." : "🧪 Dry-run mode OFF — live replies active.")
    }
    if (msg === "!quiet on" || msg === "!quiet off") {
        // Quiet mode hides ONLY the per-message decision line in the terminal.
        // Errors, warnings, learning events, HUMAN NEEDED and all file logs stay.
        const saved = runSettingsMutation(() => { state.settings.quiet = msg.endsWith("on") })
        if (!saved.ok) return settingsMutationFailureReply(replyOrLog, saved)
        return replyOrLog(state.settings.quiet ? "🤫 Quiet mode ON — per-message decision lines hidden from the terminal (everything else unchanged)." : "🤫 Quiet mode OFF — per-message decision lines visible again.")
    }
    if (msg === "!digest") {
        return replyOrLog(deps.buildDigestText())
    }
    if (msg.startsWith("!misses")) {
        const arg = msg.slice(7).trim()
        if (arg === "clear") {
            const cleared = clearMisses()
            return replyOrLog(cleared ? "🧹 Miss log cleared." : "⚠️ Miss log was not cleared. Existing records may remain; check logs/errors.txt.")
        }
        const n = /^\d+$/.test(arg) ? Math.min(25, Math.max(1, parseInt(arg, 10))) : 5
        const rows = topMisses(n)
        if (rows.length === 0) return replyOrLog("No unanswered questions on record yet.")
        const lines = rows.map((r, i) => `${i + 1}. (${r.count}x) ${r.q.substring(0, 70)}`).join("\n")
        return replyOrLog(`🎯 Top unanswered questions:\n${lines}\n\nTeach these with !train q|answer.`)
    }
    if (msg.startsWith("!sendmedia")) {
        const args = msg.slice(10).trim()
        if (!args) return replyOrLog("⚠️ Format: !sendmedia <chatJid> <file path> [caption]\nOr reply to a customer's message: !sendmedia <file path> [caption]")
        const parts = args.split(/\s+/)
        let chatId = null
        let filePath = null
        let caption = ""
        if (parts[0].includes("@c.us") || parts[0].includes("@g.us")) {
            chatId = parts[0]
            filePath = parts[1]
            caption = parts.slice(2).join(" ")
        } else {
            try {
                if (source !== "dashboard" && message && message.hasQuotedMsg) {
                    const quoted = await message.getQuotedMessage()
                    if (quoted) chatId = quoted.from
                }
            } catch (e) { logError("admin.!sendmedia", "quoted read failed", e) }
            filePath = parts[0]
            caption = parts.slice(1).join(" ")
        }
        if (!chatId) return replyOrLog("⚠️ No target chat given. Pass a JID, or reply to the customer's message.")
        if (!filePath) return replyOrLog("⚠️ No file path given.")
        if (!fs.existsSync(filePath)) return replyOrLog(`⚠️ File not found: ${filePath}`)
        try {
            await (deps.sendMediaFile || sendMediaFile)(state.adminClient, chatId, filePath, caption || undefined)
            return replyOrLog(`✅ Sent ${path.basename(filePath)} to ${getNumber(chatId)}.`)
        } catch (e) {
            logError("admin.!sendmedia", "media send failed", e)
            return replyOrLog(`❌ Could not send: ${e.message}`)
        }
    }
    if (msg === "!stats") {
        return replyOrLog(formatStatsText(collectStats(dbOverrides)))
    }
    if (msg === "!context") {
        const rows = collectContexts()
        if (!rows.length) return replyOrLog("No active contexts.")
        let info = "Active conversational contexts:\n"
        for (const ctx of rows) {
            info += `• ${ctx.id} — ${ctx.messages} msgs, ${ctx.age_s}s ago | tone: ${ctx.tone}\n`
        }
        return replyOrLog(info.trim())
    }
    if (msg === "!clean_knowledge") {
        await replyOrLog("🧹 Cleaning knowledge base...")
        const before = state.knowledge.entries.length
        const filtered = []
        const toDelete = []
        let removed = 0
        for (const entry of state.knowledge.entries) {
            try {
                if (deps.isGarbage(entry.message) || deps.isGarbage(entry.reply) || deps.isFiller(entry.reply) ||
                    !deps.hasMinimumMeaningfulContent(entry.message) || !deps.hasMinimumMeaningfulContent(entry.reply)) {
                    toDelete.push(normalize(canonicalize(entry.message)))
                    removed++; continue
                }
                filtered.push(entry)
            } catch { filtered.push(entry) }
        }
        const saved = runKnowledgeMutation(filtered, () => {
            if (toDelete.length > 0) {
                const delStmt = deps.knowledgeDB.prepare("DELETE FROM knowledge WHERE message = ?")
                for (const m of toDelete) delStmt.run(m)
            }
        })
        if (!saved.ok) return knowledgeMutationFailureReply(replyOrLog, saved)

        return replyOrLog(`✅ Cleaned!\nBefore: ${before}\nAfter: ${filtered.length}\nRemoved: ${removed}`)
    }
    return false
}

async function handleCommand(message, user, rawMsg) {
    if (!isAdminChannel(user, message)) return false
    return executeCommand(rawMsg, { source: "chat", message })
}

async function executeDashboardCommand(rawMsg, dbOverrides) {
    const msg = String(rawMsg == null ? "" : rawMsg).trim()
    // Web review actions use real queue IDs through approveRowById/reviewDelete;
    // they must never share the self-chat's positional review state.
    if (/^!(?:review|approve|reject)(?:\s|$)/.test(msg)) return { handled: false, replies: [], reply: "" }
    const replies = []
    const handled = await executeCommand(msg, { source: "dashboard", replies, dbOverrides: dbOverrides || null })
    return { handled, replies, reply: replies.join("\n\n") }
}

module.exports = {
    init, handleCommand, executeCommand, executeDashboardCommand, setReviewCurrentId,
    collectStats, formatStatsText, collectContexts, collectHandoffs, approveRowById, rejectRowById
}
