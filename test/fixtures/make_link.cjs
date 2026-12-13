"use strict"
const fs = require("fs")
const [target, link] = process.argv.slice(2)
if (!target || !link) throw new Error("Expected target and link paths")
fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir")
