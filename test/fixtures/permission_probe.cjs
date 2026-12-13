"use strict"
const fs = require("fs")
const path = require("path")
const { spawnSync } = require("child_process")

const outside = process.env.BRAINIGE_TEST_OUTSIDE_ROOT
const result = { permissionApi: false, outsideReadDenied: false, outsideWriteDenied: false, insideWrite: false, insideCopy: false, insideRename: false, insideReadDir: false, insideExtraCopy: false, insideExtraMove: false, insideRelativeCopy: false, insideRelativeMove: false, childDenied: false }
result.permissionApi = !!process.permission && typeof process.permission.has === "function"
function denied(operation) {
    try { operation(); return false } catch (error) { return error && error.code === "ERR_ACCESS_DENIED" }
}
result.outsideReadDenied = denied(() => fs.readFileSync(path.join(outside, "never-read-private.txt")))
result.outsideWriteDenied = denied(() => fs.writeFileSync(path.join(outside, "parent-must-not-write.txt"), "blocked"))
const inside = path.join(process.cwd(), "inside-workspace.txt")
fs.writeFileSync(inside, "allowed")
result.insideWrite = fs.readFileSync(inside, "utf8") === "allowed"
const copied = path.join(process.cwd(), "inside-copy.txt")
fs.copyFileSync(inside, copied)
result.insideCopy = fs.readFileSync(copied, "utf8") === "allowed"
const renamed = path.join(process.cwd(), "inside-renamed.txt")
fs.renameSync(copied, renamed)
result.insideRename = fs.readFileSync(renamed, "utf8") === "allowed"
result.insideReadDir = fs.readdirSync(process.cwd()).includes("inside-renamed.txt")
const fse = require("fs-extra")
const extraCopy = path.join(process.cwd(), "inside-extra-copy.txt")
fse.copySync(inside, extraCopy)
result.insideExtraCopy = fs.readFileSync(extraCopy, "utf8") === "allowed"
const extraMove = path.join(process.cwd(), "inside-extra-move.txt")
fse.moveSync(extraCopy, extraMove)
result.insideExtraMove = fs.readFileSync(extraMove, "utf8") === "allowed"
fse.copySync("inside-workspace.txt", "inside-relative-copy.txt")
result.insideRelativeCopy = fs.readFileSync("inside-relative-copy.txt", "utf8") === "allowed"
fse.moveSync("inside-relative-copy.txt", "inside-relative-move.txt")
result.insideRelativeMove = fs.readFileSync("inside-relative-move.txt", "utf8") === "allowed"
try {
    fse.copySync(process.cwd(), path.join(process.cwd(), "nested-self-copy"))
    result.selfCopyDenied = false
} catch (error) {
    result.selfCopyDenied = String(error.message).includes("subdirectory")
}
const child = spawnSync(process.execPath, [path.join(__dirname, "permission_child.cjs")], {
    env: process.env,
    encoding: "utf8",
    timeout: 15000,
})
result.childDenied = child.status !== 0 && String(child.stderr).includes("ERR_ACCESS_DENIED")
console.log(JSON.stringify(result))
