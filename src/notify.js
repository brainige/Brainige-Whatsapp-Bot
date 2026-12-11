"use strict"
/* src/notify.js — admin console: self-chat channel, notifications, admin checks.
   Low-priority notices coalesce into bounded summaries. Undelivered immediate
   and batched alerts live in SQLite, not a growing RAM queue, and are deleted
   only after a real delivery. Online safety alerts still send immediately. */

const state = require("./state")
const { ADMIN, NOTIFY_BATCH_MS, NOTIFY_BATCH_MAX_LINES } = require("./config")
const { logAdminActivity, logError } = require("./logging")
const { preRegisterBotText, trackBotReply } = require("./tracking")
const {
    notificationAdd, notificationCategories, notificationNext,
    notificationDelete, notificationPendingCount: countPendingRows
} = require("./db")

const BATCH_READ_MAX = 50
const activeSends = new Set()
const inFlightNotificationIds = new Set()
let flushPromise = null

function isAdminChannel(user, message) {
    if (message && message.fromMe) {
        const chat = message.to || message.from
        if (state.selfChatId && chat === state.selfChatId) return true
    }
    // A group JID must NEVER match the admin number — otherwise every member
    // of a misconfigured group could run owner commands.
    if (ADMIN && user === ADMIN && !user.endsWith("@g.us")) return true
    return false
}

function sendNow(text) {
    logAdminActivity(`[NOTIFY] ${text}`)
    const promise = (async () => {
        if (!(state.adminClient && state.selfChatId)) return false
        try {
            preRegisterBotText(text)
            const chat = await state.adminClient.getChatById(state.selfChatId)
            const sent = await chat.sendMessage(text)
            trackBotReply(sent, text)
            return true
        } catch (e) {
            logError("notify.sendNow", "admin message send failed", e, { quiet: true })
            return false
        }
    })()
    activeSends.add(promise)
    promise.then(
        () => { activeSends.delete(promise) },
        () => { activeSends.delete(promise) }
    )
    return promise
}

function persistNotification(category, text) {
    try {
        return notificationAdd(category, text)
    } catch (e) {
        logError("notify.persistNotification", `could not persist ${category} alert`, e)
        return null
    }
}

async function notifyAdmin(text) {
    // Persist BEFORE attempting delivery, so even a shutdown timeout cannot
    // strand an in-flight safety alert only in RAM. Flushes skip this ID until
    // the real attempt finishes, then success deletes it and failure leaves it.
    const pendingId = persistNotification("Safety alerts", text)
    if (pendingId !== null) inFlightNotificationIds.add(pendingId)
    try {
        const delivered = await sendNow(text)
        if (delivered) {
            if (pendingId !== null) {
                try { notificationDelete([pendingId]) }
                catch (e) { logError("notify.notifyAdmin", "delivered alert could not be deleted from the queue", e, { quiet: true }) }
            }
            return true
        }
        return false
    } finally {
        if (pendingId !== null) inFlightNotificationIds.delete(pendingId)
    }
}

function notifyAdminBatched(category, text) {
    const line = String(text == null ? "" : text).substring(0, 200)
    logAdminActivity(`[NOTIFY-QUEUED ${category}] ${line}`)
    return persistNotification(category, line) !== null
}

function pendingNotificationCount() {
    try { return countPendingRows() }
    catch { return null }
}

async function waitForActiveSends(timeoutMs) {
    if (activeSends.size === 0) return
    let timer = null
    try {
        await Promise.race([
            Promise.allSettled([...activeSends]),
            new Promise(resolve => { timer = setTimeout(resolve, timeoutMs) })
        ])
    } finally {
        if (timer) clearTimeout(timer)
    }
}

async function flushPending(options) {
    const opts = options || {}
    if (flushPromise) {
        await flushPromise
    } else {
        const operation = (async () => {
            try {
                for (const category of notificationCategories()) {
                    const rows = notificationNext(category, BATCH_READ_MAX)
                        .filter(row => !inFlightNotificationIds.has(row.id))
                    if (rows.length === 0) continue
                    const shown = rows.slice(0, NOTIFY_BATCH_MAX_LINES)
                    const more = rows.length - shown.length
                    const summary =
                        `📬 ${category} — ${rows.length} pending (${Math.round(NOTIFY_BATCH_MS / 60000)}-min batch):\n` +
                        shown.map(row => row.text).join("\n") + (more > 0 ? `\n… +${more} more` : "")
                    if (await sendNow(summary)) {
                        // At-least-once delivery: deletion follows real success.
                        // A crash between these steps can repeat a summary, never lose it.
                        notificationDelete(rows.map(row => row.id))
                    }
                }
            } catch (e) {
                logError("notify.flushPending", "notification flush failed", e, { quiet: true })
            }
        })()
        flushPromise = operation
        try { await operation }
        finally { if (flushPromise === operation) flushPromise = null }
    }

    if (opts.waitForSends) {
        const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 0 ? opts.timeoutMs : 8000
        await waitForActiveSends(timeoutMs)
    }
    return { pending: pendingNotificationCount(), activeSends: activeSends.size }
}

function startNotifyBatchTimer() {
    setInterval(() => {
        flushPending().catch(e => logError("notify.startNotifyBatchTimer", "batch flush failed", e, { quiet: true }))
    }, NOTIFY_BATCH_MS)
}

module.exports = {
    isAdminChannel, notifyAdmin, notifyAdminBatched, flushPending,
    pendingNotificationCount, startNotifyBatchTimer
}
