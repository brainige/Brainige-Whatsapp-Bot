"use strict"

const fs = require("fs-extra")
const path = require("path")

function backupNames(dir) {
    try {
        return fs.readdirSync(dir)
            .filter(name => name.startsWith("knowledge_prestart_"))
            .sort()
    } catch {
        return []
    }
}

function snapshotPrestartBackups(dir) {
    const files = new Map()
    for (const name of backupNames(dir)) files.set(name, fs.readFileSync(path.join(dir, name)))
    return { dir, files }
}

function verifyPrestartBackups(snapshot) {
    try {
        const expected = [...snapshot.files.keys()].sort()
        const current = backupNames(snapshot.dir)
        if (expected.length !== current.length) return false
        for (let i = 0; i < expected.length; i++) if (expected[i] !== current[i]) return false
        for (const [name, bytes] of snapshot.files) {
            if (!fs.readFileSync(path.join(snapshot.dir, name)).equals(bytes)) return false
        }
        return true
    } catch {
        return false
    }
}

function restorePrestartBackups(snapshot) {
    let complete = true
    for (const name of backupNames(snapshot.dir)) {
        if (snapshot.files.has(name)) continue
        try { fs.removeSync(path.join(snapshot.dir, name)) } catch { complete = false }
    }
    for (const [name, bytes] of snapshot.files) {
        try { fs.writeFileSync(path.join(snapshot.dir, name), bytes) }
        catch { complete = false }
    }
    return complete && verifyPrestartBackups(snapshot)
}

module.exports = { snapshotPrestartBackups, restorePrestartBackups, verifyPrestartBackups }
