"use strict"

const { execFileSync } = require("child_process")

if (process.env.BRAINIGE_GUARD_GRANDCHILD === "1") {
    (async () => {
        const net = require("net")
        const externalBlocked = await new Promise(resolve => {
            let finished = false
            let timer = null
            const done = value => {
                if (finished) return
                finished = true
                if (timer) clearTimeout(timer)
                resolve(value)
            }
            try {
                const socket = net.connect({ host: "example.invalid", port: 80 })
                timer = setTimeout(() => { socket.destroy(); done(false) }, 200)
                socket.once("error", err => done(err && err.code === "BRAINIGE_TEST_EXTERNAL_NETWORK"))
                socket.once("connect", () => { socket.destroy(); done(false) })
            } catch (err) {
                done(err && err.code === "BRAINIGE_TEST_EXTERNAL_NETWORK")
            }
        })
        const dotenvResult = require("dotenv").config()
        const marker = global.__BRAINIGE_TEST_ENV_GUARD || {}
        console.log(JSON.stringify({
            guarded: marker.dotenvStubbed === true,
            inherited: String(process.env.NODE_OPTIONS || "").includes("env_guard.cjs"),
            dotenvNoop: !!dotenvResult && Object.keys(dotenvResult.parsed || {}).length === 0,
            externalBlocked,
            loopbackAllowed: typeof marker.isLoopbackHost === "function" && marker.isLoopbackHost("127.0.0.1") === true
        }))
    })().catch(err => { console.error(err); process.exitCode = 1 })
} else {
    const output = execFileSync(process.execPath, [__filename], {
        env: { ...process.env, BRAINIGE_GUARD_GRANDCHILD: "1" }, encoding: "utf8", timeout: 10000
    })
    process.stdout.write(output)
}
