import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SEVERITY_RANK = { low: 1, moderate: 2, high: 3, critical: 4 };
const BASELINE_PATH = path.join("security", "audit-baseline.json");

function normalizedAdvisory(packageName, advisory) {
    const severity = String(advisory.severity || "").toLowerCase();
    if (!SEVERITY_RANK[severity]) throw new Error(`Unknown advisory severity: ${severity || "missing"}`);
    return {
        package: packageName,
        id: advisory.id,
        url: advisory.url,
        title: advisory.title,
        severity,
        vulnerable_versions: advisory.vulnerable_versions,
    };
}

export function flattenAudit(auditJson) {
    return Object.entries(auditJson)
        .flatMap(([packageName, advisories]) => advisories.map((advisory) => normalizedAdvisory(packageName, advisory)))
        .sort((left, right) => `${left.package}:${left.id}`.localeCompare(`${right.package}:${right.id}`));
}

function advisoryKey(advisory) {
    return `${advisory.package}:${advisory.id}`;
}

export function evaluateAdvisories(currentInput, baselineInput) {
    const current = currentInput.map((row) => normalizedAdvisory(row.package, row));
    const baseline = new Map(baselineInput.map((row) => [advisoryKey(row), normalizedAdvisory(row.package, row)]));
    const counts = { critical: 0, high: 0, moderate: 0, low: 0 };
    const failures = [];
    const accepted = [];

    for (const advisory of current) {
        counts[advisory.severity] += 1;
        const rank = SEVERITY_RANK[advisory.severity];
        const previous = baseline.get(advisoryKey(advisory));
        const previousRank = previous ? SEVERITY_RANK[previous.severity] : 0;
        if (rank >= SEVERITY_RANK.high && !previous) {
            failures.push(`New ${advisory.severity} advisory: ${advisoryKey(advisory)} — ${advisory.title}`);
        } else if (rank >= SEVERITY_RANK.high && rank > previousRank) {
            failures.push(
                `Worse ${advisory.severity} advisory: ${advisoryKey(advisory)} was ${previous.severity} — ${advisory.title}`,
            );
        } else if (advisory.severity === "critical") {
            failures.push(`Critical advisory: ${advisoryKey(advisory)} — ${advisory.title}`);
        } else {
            accepted.push(advisory);
        }
    }
    return { counts, failures, accepted };
}

function bunExecutable() {
    if (process.env.BUN_BINARY) return process.env.BUN_BINARY;
    if (process.platform !== "win32") return "bun";
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    const candidates = [
        path.join(os.homedir(), ".bun", "bin", "bun.exe"),
        path.join(appData, "npm", "node_modules", "bun", "bin", "bun.exe"),
    ];
    return candidates.find((candidate) => fs.existsSync(candidate)) || "bun";
}

export function auditArguments() {
    return ["audit", "--json"];
}

export function runDependencyAudit(projectRoot) {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "brainige-audit-"));
    try {
        for (const name of ["package.json", "bun.lock"]) {
            fs.copyFileSync(path.join(projectRoot, name), path.join(temporary, name));
        }
        const result = spawnSync(bunExecutable(), auditArguments(), {
            cwd: temporary,
            env: {
                PATH: process.env.PATH || process.env.Path || "",
                HOME: temporary,
                USERPROFILE: temporary,
                SYSTEMROOT: process.env.SYSTEMROOT || process.env.SystemRoot || "",
                COMSPEC: process.env.COMSPEC || process.env.ComSpec || "",
                CI: "true",
            },
            encoding: "utf8",
            timeout: 120000,
            windowsHide: true,
        });
        const output = `${result.stdout || ""}${result.stderr || ""}`;
        const start = output.indexOf("{");
        const end = output.lastIndexOf("}");
        if ((result.status !== 0 && result.status !== 1) || start < 0 || end < start) {
            throw new Error(`Bun audit failed without a usable advisory report: ${output.slice(-1000)}`);
        }
        return flattenAudit(JSON.parse(output.slice(start, end + 1)));
    } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
    }
}

export function loadBaseline(projectRoot) {
    const file = path.join(projectRoot, BASELINE_PATH);
    if (!fs.existsSync(file)) return [];
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data.version !== 1 || !Array.isArray(data.advisories)) {
        throw new Error(`${BASELINE_PATH} has an unsupported shape`);
    }
    return data.advisories;
}

function writeBaseline(projectRoot, advisories) {
    const data = {
        version: 1,
        policy: "Block every critical and every new or worse high advisory; report accepted existing findings.",
        advisories,
    };
    fs.writeFileSync(path.join(projectRoot, BASELINE_PATH), `${JSON.stringify(data, null, 2)}\n`);
}

function appendStepSummary(result) {
    if (!process.env.GITHUB_STEP_SUMMARY) return;
    const lines = [
        "## Dependency security gate",
        "",
        `- Critical: ${result.counts.critical}`,
        `- High: ${result.counts.high}`,
        `- Moderate: ${result.counts.moderate}`,
        `- Low: ${result.counts.low}`,
        `- Blocking findings: ${result.failures.length}`,
        "",
        "Every critical and every new or worse high advisory blocks. Accepted existing findings remain visible below.",
        "",
        "| Package | Advisory | Severity |",
        "|---|---|---|",
        ...result.accepted.map((row) => `| ${row.package} | ${row.id} | ${row.severity} |`),
        "",
    ];
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
}

async function main() {
    const projectRoot = process.cwd();
    const current = runDependencyAudit(projectRoot);
    if (process.argv.includes("--update-baseline")) {
        writeBaseline(projectRoot, current);
        console.log(`[security] Recorded ${current.length} reviewed advisories in ${BASELINE_PATH}`);
        return 0;
    }

    const result = evaluateAdvisories(current, loadBaseline(projectRoot));
    console.log(
        `[security] critical=${result.counts.critical} high=${result.counts.high} moderate=${result.counts.moderate} low=${result.counts.low}`,
    );
    for (const advisory of result.accepted) {
        console.log(`[security] visible: ${advisory.severity} ${advisoryKey(advisory)}`);
    }
    for (const failure of result.failures) console.error(`[security] BLOCK: ${failure}`);
    appendStepSummary(result);
    if (result.failures.length > 0) return 1;
    console.log("[security] No new or worse high/critical advisory; no critical advisory is present.");
    return 0;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
    try {
        process.exitCode = await main();
    } catch (error) {
        console.error(`[security] ${error.message}`);
        process.exitCode = 1;
    }
}
