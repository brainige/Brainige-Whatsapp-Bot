"use strict"
/* Reserve a free loopback port for a dashboard fixture. Production port 0 is
   invalid configuration, so tests must not use it as a listen shortcut. */
const net = require("net")

module.exports = function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer()
        probe.once("error", reject)
        probe.listen(0, "127.0.0.1", () => {
            const port = probe.address().port
            probe.close(error => error ? reject(error) : resolve(port))
        })
    })
}
