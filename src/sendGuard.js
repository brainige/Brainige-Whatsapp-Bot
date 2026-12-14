"use strict"
/* src/sendGuard.js — outbound send guard.
   Bounds the bot's outbound VOLUME: a jittered minimum gap between sends, an
   hourly cap with a queue (queued replies older than
   SEND_QUEUE_MAX_AGE_MS are dropped + logged, never silently), and identical-
   text suppression per chat.
   The owner DELIBERATELY kept instant replies, the QUICK REPLY prefix and no
   read receipts (decision 2026-10-23) — this module changes nothing about the
   reply CONTENT or the normal-case speed (the first reply in an idle window
   still goes out immediately). Admin/self-chat sends bypass the guard
   entirely: the control channel must never be throttled.
   */

const { sleep } = require("./util")
const { logError } = require("./logging")
const {
    SEND_MIN_GAP_MS_MIN, SEND_MIN_GAP_MS_MAX, SEND_HOURLY_CAP, SEND_CAP_WINDOW_MS,
    SEND_QUEUE_MAX_AGE_MS, SEND_QUEUE_MAX_TASKS, SEND_QUEUE_MAX_BYTES, IDENTICAL_TEXT_HOUR_CAP
} = require("./config")

/* Test-injectable knobs (same pattern as reconnect.js init): tests pass tiny
   values so pacing/caps are testable in milliseconds. Production reads the
   config tunables above. */
const knobs = {
    gapMinMs: SEND_MIN_GAP_MS_MIN,
    gapMaxMs: SEND_MIN_GAP_MS_MAX,
    hourlyCap: SEND_HOURLY_CAP,
    capWindowMs: SEND_CAP_WINDOW_MS,
    queueMaxAgeMs: SEND_QUEUE_MAX_AGE_MS,
    queueMaxTasks: SEND_QUEUE_MAX_TASKS,
    queueMaxBytes: SEND_QUEUE_MAX_BYTES,
    identicalHourCap: IDENTICAL_TEXT_HOUR_CAP,
    sendFailureRetryMs: 5000,   // one retry only; tests inject a few milliseconds
}
function init(overrides) { if (overrides) Object.assign(knobs, overrides) }

let sendTimes = []          // timestamps of actual sends inside the cap window
let lastSendAt = 0
let identicalLog = new Map()   // `${chat}|${text}` -> [sent timestamps]
let pending = []            // [{ chatId, text, bytes, enqueueAt, run }]
let pendingHead = 0          // deque head; shift() never moves the whole backlog
let queuedBytes = 0
let queuedDuplicateCounts = new Map()
let pumping = false
let pumpTimer = null
const PUMP_RETRY_MS = 5000

/* Drop events are reported through an injected logger (wired by handler.js to
   the digest counters + a batched admin notice) — a customer getting silence
   is always visible to the owner, never silent. */
let dropLogger = null
function initDropLogger(fn) { dropLogger = fn }
function reportDrop(evt) { if (dropLogger) { try { dropLogger(evt) } catch (e) { logError("sendGuard.reportDrop", "drop-event reporting failed", e) } } }

function pruneSends() {
    const cutoff = Date.now() - knobs.capWindowMs
    while (sendTimes.length > 0 && sendTimes[0] < cutoff) sendTimes.shift()
}
function hourCount() { pruneSends(); return sendTimes.length }

function identKey(chatId, text) { return `${chatId}|${String(text || "").trim().toLowerCase()}` }
function identicalSentCount(chatId, text) {
    const k = identKey(chatId, text)
    const arr = identicalLog.get(k) || []
    const cutoff = Date.now() - knobs.capWindowMs
    const live = arr.filter(ts => ts >= cutoff)
    if (live.length === 0) identicalLog.delete(k)
    else identicalLog.set(k, live)
    return live.length
}
function identicalQueuedCount(chatId, text) {
    return queuedDuplicateCounts.get(identKey(chatId, text)) || 0
}
function takeNextTask() {
    if (pendingHead >= pending.length) return null
    const task = pending[pendingHead]
    pending[pendingHead++] = null   // release the closure and message references early
    queuedBytes = Math.max(0, queuedBytes - task.bytes)
    const key = identKey(task.chatId, task.text)
    const remainingDuplicates = (queuedDuplicateCounts.get(key) || 0) - 1
    if (remainingDuplicates > 0) queuedDuplicateCounts.set(key, remainingDuplicates)
    else queuedDuplicateCounts.delete(key)

    if (pendingHead === pending.length) {
        pending = []
        pendingHead = 0
    } else if (pendingHead >= 64 && pendingHead * 2 >= pending.length) {
        pending = pending.slice(pendingHead)  // amortized compaction, never per-dequeue movement
        pendingHead = 0
    }
    return task
}
function recordIdentical(chatId, text, sentAt) {
    const k = identKey(chatId, text)
    const arr = identicalLog.get(k) || []
    arr.push(sentAt)
    identicalLog.set(k, arr)
}
function rollbackSendAccounting(task, sentAt) {
    const sendIndex = sendTimes.lastIndexOf(sentAt)
    if (sendIndex >= 0) sendTimes.splice(sendIndex, 1)
    lastSendAt = sendTimes.length ? sendTimes[sendTimes.length - 1] : 0
    const k = identKey(task.chatId, task.text)
    const arr = identicalLog.get(k) || []
    const identicalIndex = arr.lastIndexOf(sentAt)
    if (identicalIndex >= 0) arr.splice(identicalIndex, 1)
    if (arr.length) identicalLog.set(k, arr)
    else identicalLog.delete(k)
}

function taskAuthorized(task) {
    if (typeof task.canSend !== "function") return true
    try { return task.canSend() } catch (e) {
        logError("sendGuard.taskAuthorized", "authorization recheck failed — dropping reply", e)
        return false
    }
}

/* The single entry point for customer replies. `run` performs the ACTUAL send
   plus ALL post-send bookkeeping (log rows, DB writes, digest counters) so a
   queued or dropped reply leaves the conversation record and counters
   truthful — nothing is logged as sent until it really is. */
function guardCustomerReply(chatId, text, run, canSend) {
    if (identicalSentCount(chatId, text) + identicalQueuedCount(chatId, text) >= knobs.identicalHourCap) {
        reportDrop({ chatId, text, reason: "identical_suppressed" })
        return { sent: false, reason: "identical_suppressed", queued: false }
    }
    const bytes = Buffer.byteLength(String(text == null ? "" : text), "utf8")
    if (pendingCount() >= knobs.queueMaxTasks || queuedBytes + bytes > knobs.queueMaxBytes) {
        // Preserve already accepted work. The new reply is rejected loudly
        // before its closure/text joins the queue.
        reportDrop({ chatId, text, reason: "queue_full" })
        return { sent: false, reason: "queue_full", queued: false }
    }
    const task = { chatId, text, bytes, enqueueAt: Date.now(), run, canSend }
    pending.push(task)
    queuedBytes += bytes
    const key = identKey(chatId, text)
    queuedDuplicateCounts.set(key, (queuedDuplicateCounts.get(key) || 0) + 1)
    pump()
    return { sent: false, reason: "queued_or_sending", queued: true }
}

/* One runner: sends what fits (cap + gap), drops what expired, and re-arms a
   short retry timer for whatever must wait for cap capacity. */
function schedulePump() {
    if (pumpTimer || pendingCount() === 0) return
    pumpTimer = setTimeout(() => {
        pumpTimer = null
        pump().catch(e => logError("sendGuard.schedulePump", "scheduled queue drain failed", e))
    }, PUMP_RETRY_MS)
}

async function pump() {
    if (pumping) return
    if (pumpTimer) { clearTimeout(pumpTimer); pumpTimer = null }
    pumping = true
    try {
        while (pendingCount() > 0) {
            const next = pending[pendingHead]
            if (Date.now() - next.enqueueAt > knobs.queueMaxAgeMs) {
                const task = takeNextTask()
                reportDrop({ chatId: task.chatId, text: task.text, reason: "queue_stale_drop" })
                continue
            }
            if (hourCount() >= knobs.hourlyCap) break   // wait for capacity (retry timer below)
            const gap = knobs.gapMinMs + Math.random() * Math.max(0, knobs.gapMaxMs - knobs.gapMinMs)
            const wait = Math.max(0, lastSendAt + gap - Date.now())
            if (wait > 0) await sleep(wait)
            if (hourCount() >= knobs.hourlyCap) break   // re-check after the sleep
            if (!taskAuthorized(next)) {
                const task = takeNextTask()
                reportDrop({ chatId: task.chatId, text: task.text, reason: "authorization_revoked" })
                continue
            }
            const task = takeNextTask()
            const sentAt = Date.now()
            lastSendAt = sentAt
            sendTimes.push(sentAt)
            recordIdentical(task.chatId, task.text, sentAt)
            try {
                await task.run()
            } catch (firstError) {
                // Owner policy: report the first failure, retry once, then
                // report the final failure. A rejection can happen after the
                // library accepted a message, so duplicate risk is explicit.
                logError("sendGuard.pump", "queued reply failed on its first attempt; retrying once", firstError)
                reportDrop({ chatId: task.chatId, text: task.text, reason: "send_retry", error: firstError.message })
                if (knobs.sendFailureRetryMs > 0) await sleep(knobs.sendFailureRetryMs)
                if (!taskAuthorized(task)) {
                    rollbackSendAccounting(task, sentAt)
                    reportDrop({ chatId: task.chatId, text: task.text, reason: "authorization_revoked" })
                    continue
                }
                try {
                    await task.run()
                } catch (finalError) {
                    rollbackSendAccounting(task, sentAt)
                    logError("sendGuard.pump", "queued reply failed again; dropping after one retry", finalError)
                    reportDrop({ chatId: task.chatId, text: task.text, reason: "send_failed", error: finalError.message })
                }
            }
        }
    } finally {
        pumping = false
        if (pendingCount() > 0) schedulePump()
    }
}

/* Shutdown: report queued-but-unsent replies so the owner knows. */
function shutdownReport() {
    if (pendingCount() === 0) return null
    return `${pendingCount()} queued bot replies were discarded on shutdown (they had not been sent yet).`
}

function pendingCount() { return pending.length - pendingHead }
function sentCount() { return hourCount() }
function _queueStatsForTests() {
    return {
        count: pendingCount(), bytes: queuedBytes,
        duplicateKeys: queuedDuplicateCounts.size,
        backingLength: pending.length, head: pendingHead,
        hasScheduledPump: pumpTimer !== null
    }
}
function _resetForTests() {
    sendTimes = []
    lastSendAt = 0
    identicalLog = new Map()
    if (pumpTimer) { clearTimeout(pumpTimer); pumpTimer = null }
    pending = []
    pendingHead = 0
    queuedBytes = 0
    queuedDuplicateCounts = new Map()
    pumping = false
}

module.exports = {
    init, initDropLogger, guardCustomerReply, pump,
    pendingCount, sentCount, shutdownReport, _resetForTests, _queueStatsForTests
}
