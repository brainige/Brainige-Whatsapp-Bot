import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

function validBase(value) {
    return /^[0-9a-f]{40}$/i.test(String(value || "")) && !/^0{40}$/.test(String(value));
}

export function affectedDiffArguments(baseSha) {
    return ["diff", "--name-only", "--diff-filter=ACMRDT", `${baseSha}...HEAD`];
}

function changedFiles(projectRoot, baseSha) {
    if (!validBase(baseSha)) return null;
    const result = spawnSync("git", affectedDiffArguments(baseSha), {
        cwd: projectRoot,
        encoding: "utf8",
        timeout: 20000,
    });
    if (result.status !== 0) throw new Error("Could not compare the CI base and head commits");
    return result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .sort();
}

export function classifyAffected(files) {
    let backend = false;
    let frontend = false;
    for (const file of files) {
        const normalized = file.replaceAll("\\", "/");
        const shared =
            normalized === "package.json" ||
            normalized === "bun.lock" ||
            normalized === "eslint.config.mjs" ||
            normalized === ".prettierrc.json" ||
            normalized === "security/format-baseline.json" ||
            normalized.startsWith("scripts/") ||
            normalized.startsWith("test/") ||
            normalized.startsWith(".github/workflows/");
        const backendSource =
            normalized === "bot.js" || /^src\/(?!dashboard\/web\/).+\.(?:js|cjs|mjs)$/.test(normalized);
        const frontendSource =
            normalized === "src/dashboard.js" ||
            normalized === "src/dashboardData.js" ||
            normalized.startsWith("src/dashboard/");
        if (shared || backendSource) backend = true;
        if (shared || frontendSource) frontend = true;
    }
    return { backend, frontend };
}

export function detectAffected({ projectRoot, baseSha, outputFile }) {
    const files = changedFiles(projectRoot, baseSha);
    // Manual runs and new-branch events have no safe comparison base. Run both
    // groups rather than silently skipping a required verification group.
    const result = files === null ? { backend: true, frontend: true } : classifyAffected(files);
    console.log(`[affected] comparison files: ${files === null ? "full run (no valid base)" : files.length}`);
    console.log(`[affected] backend=${result.backend} frontend=${result.frontend}`);
    if (outputFile) {
        fs.appendFileSync(outputFile, `backend=${result.backend}\nfrontend=${result.frontend}\n`);
    }
    return result;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && import.meta.url === new URL(`file://${invokedPath.replaceAll("\\", "/")}`).href) {
    detectAffected({
        projectRoot: process.cwd(),
        baseSha: process.env.BASE_SHA,
        outputFile: process.env.GITHUB_OUTPUT,
    });
}
