"use strict"
/* Tiny in-process bridge between the bot's writers and the dashboard.
   Publishing never changes bot behavior: with no listeners it costs one map
   lookup, and a broken dashboard listener is contained instead of reaching a
   customer-message or logging path. */
const { EventEmitter } = require("events")

const bus = new EventEmitter()
bus.setMaxListeners(32)

function publish(type, payload) {
    if (bus.listenerCount(type) === 0) return false
    for (const listener of bus.rawListeners(type)) {
        try { listener(payload) } catch { /* dashboard observers are optional */ }
    }
    return true
}

module.exports = { bus, publish }
