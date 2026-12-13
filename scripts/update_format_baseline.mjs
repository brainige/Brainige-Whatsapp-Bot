import fs from "node:fs";
import path from "node:path";
import prettier from "prettier";
import { listSourceFiles } from "./format_scope.mjs";

const projectRoot = process.cwd();
const files = listSourceFiles(projectRoot);
const legacyUnformatted = [];
for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    const config = await prettier.resolveConfig(file);
    const clean = await prettier.check(source, { ...config, filepath: file });
    if (!clean) legacyUnformatted.push(path.relative(projectRoot, file).split(path.sep).join("/"));
}
const output = path.join(projectRoot, "security", "format-baseline.json");
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, `${JSON.stringify({ version: 1, legacyUnformatted }, null, 2)}\n`);
console.log(`Recorded ${legacyUnformatted.length} legacy unformatted file(s) in ${output}`);
