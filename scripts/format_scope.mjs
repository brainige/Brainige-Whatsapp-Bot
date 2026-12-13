import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import prettier from "prettier";

const ROOT_FILES = [
    "bot.js",
    "package.json",
    "README.md",
    "CHANGELOG.md",
    "CODE_OF_CONDUCT.md",
    "DESIGN.md",
    "SECURITY.md",
    "WORKING.md",
    "ALGORITHM.md",
    "eslint.config.mjs",
    ".prettierrc.json",
    ".htmlvalidate.json",
    ".stylelintrc.json",
];
const SOURCE_DIRS = ["src", "test", "scripts", "security"];
const SOURCE_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".jsx", ".css", ".html", ".json", ".md", ".yml", ".yaml"]);
const SKIPPED_PARTS = new Set([
    "node_modules",
    "dist",
    "coverage",
    "memory",
    "logs",
    "media",
    "llm_context",
    ".wwebjs_auth",
    ".worktrees",
    "whatsapp-bot-dashboard-frontend",
    ".git",
]);
const SKIPPED_FILES = new Set(["package-lock.json", "bun.lock", ".env", ".env.backup"]);

function relativePath(file) {
    return file.split(path.sep).join("/");
}

export function isSupportedFile(file) {
    const normalized = relativePath(file);
    const base = path.basename(normalized);
    if (SKIPPED_FILES.has(base) || (base.startsWith(".env.") && base !== ".env.example")) return false;
    if (normalized.includes("/dist/") || normalized.includes("/node_modules/")) return false;
    if (normalized.split("/").some((part) => SKIPPED_PARTS.has(part))) return false;
    if (!SOURCE_EXTENSIONS.has(path.extname(normalized).toLowerCase())) return false;
    if (ROOT_FILES.includes(normalized)) return true;
    return SOURCE_DIRS.some((dir) => normalized.startsWith(`${dir}/`));
}

export function listSourceFiles(projectRoot) {
    const files = [];
    function walk(directory) {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            if (entry.isSymbolicLink()) throw new Error(`Formatter input contains a link/reparse point: ${entry.name}`);
            const full = path.join(directory, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile() && isSupportedFile(path.relative(projectRoot, full))) files.push(full);
        }
    }
    for (const name of ROOT_FILES) {
        const full = path.join(projectRoot, name);
        if (fs.existsSync(full)) files.push(full);
    }
    for (const name of SOURCE_DIRS) {
        const full = path.join(projectRoot, name);
        if (fs.existsSync(full)) walk(full);
    }
    return files.sort();
}

export function gitDiffArguments(baseSha, env = process.env) {
    const validBase = /^[0-9a-f]{40}$/i.test(String(baseSha || "")) && !/^0{40}$/.test(String(baseSha));
    if (!validBase && env.GITHUB_ACTIONS === "true") return null;
    return ["diff", "--name-only", "--diff-filter=ACMR", validBase ? `${baseSha}...HEAD` : "HEAD"];
}

function changedFilesFromGit(projectRoot) {
    const args = gitDiffArguments(process.env.FORMAT_BASE_SHA);
    if (args === null) return null;
    const result = spawnSync("git", args, {
        cwd: projectRoot,
        encoding: "utf8",
        timeout: 20000,
    });
    if (result.status !== 0) return null;
    const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], {
        cwd: projectRoot,
        encoding: "utf8",
        timeout: 20000,
    });
    if (untracked.status !== 0) return null;
    return [...new Set([...result.stdout.split(/\r?\n/), ...untracked.stdout.split(/\r?\n/)])]
        .map((line) => line.trim())
        .filter(Boolean)
        .sort();
}

function loadBaseline(projectRoot) {
    const file = path.join(projectRoot, "security", "format-baseline.json");
    if (!fs.existsSync(file)) return new Set();
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data.version !== 1 || !Array.isArray(data.legacyUnformatted)) {
        throw new Error("security/format-baseline.json has an unsupported shape");
    }
    return new Set(data.legacyUnformatted);
}

export function classifyFiles({ changedFiles, existingFiles, baseline }) {
    const formatFiles = [];
    const skippedLegacy = [];
    const skippedRules = [];
    const skippedMissing = [];
    const allowedExisting = new Set(existingFiles);
    for (const file of changedFiles) {
        const normalized = relativePath(file);
        if (!isSupportedFile(normalized)) {
            skippedRules.push(normalized);
            continue;
        }
        if (!allowedExisting.has(normalized)) {
            skippedMissing.push(normalized);
            continue;
        }
        if (baseline.has(normalized)) skippedLegacy.push(normalized);
        else formatFiles.push(normalized);
    }
    return { formatFiles, skippedLegacy, skippedRules, skippedMissing };
}

function prettierOptions(file) {
    return prettier.resolveConfig(file).then((config) => ({ ...config, filepath: file }));
}

export async function runFormatScope({ projectRoot, write = false, all = false }) {
    const allFiles = listSourceFiles(projectRoot);
    const relativeAll = allFiles.map((file) => relativePath(path.relative(projectRoot, file)));
    const changed = all ? relativeAll : (changedFilesFromGit(projectRoot) ?? relativeAll);
    const baseline = loadBaseline(projectRoot);
    const classified = classifyFiles({
        changedFiles: changed,
        existingFiles: relativeAll,
        baseline,
    });
    const failures = [];
    let changedCount = 0;
    for (const relative of classified.formatFiles) {
        const full = path.join(projectRoot, relative);
        const source = fs.readFileSync(full, "utf8");
        const options = await prettierOptions(full);
        if (write) {
            const formatted = await prettier.format(source, options);
            if (formatted !== source) {
                fs.writeFileSync(full, formatted);
                changedCount += 1;
            }
        } else {
            const clean = await prettier.check(source, options);
            if (!clean) failures.push(relative);
        }
    }
    console.log(
        `[format] ${classified.formatFiles.length} file(s) in scope; ${classified.skippedLegacy.length} legacy file(s) left untouched; ${classified.skippedRules.length} excluded; ${classified.skippedMissing.length} missing`,
    );
    if (write) {
        console.log(`[format] ${changedCount} file(s) changed`);
        return { ...classified, changedCount, failures: [] };
    }
    if (failures.length) {
        console.log(`[format] ${failures.length} file(s) need formatting:`);
        for (const file of failures) console.log(`  ${file}`);
    } else {
        console.log("[format] all files in scope are formatted");
    }
    return { ...classified, changedCount, failures };
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && import.meta.url === new URL(`file://${invokedPath.replaceAll("\\", "/")}`).href) {
    const projectRoot = path.resolve(process.cwd());
    const write = process.argv.includes("--write");
    const all = process.argv.includes("--all");
    const result = await runFormatScope({ projectRoot, write, all });
    if (!write && result.failures.length) process.exitCode = 1;
}
