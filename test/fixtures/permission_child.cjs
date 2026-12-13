"use strict"
const fs = require("fs")
const path = require("path")
const outside = process.env.BRAINIGE_TEST_OUTSIDE_ROOT
if (!outside) throw new Error("Missing test-owned outside directory")
fs.writeFileSync(path.join(outside, "child-must-not-write.txt"), "blocked")
