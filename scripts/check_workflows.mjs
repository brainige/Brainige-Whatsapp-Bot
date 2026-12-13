/* global Bun */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const workflowDirectory = path.join(process.cwd(), ".github", "workflows");
const files = fs
    .readdirSync(workflowDirectory)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();
const errors = [];
const sources = new Map();
const workflows = new Map();

function requireCondition(condition, message) {
    if (!condition) errors.push(message);
}

for (const file of files) {
    const source = fs.readFileSync(path.join(workflowDirectory, file), "utf8");
    sources.set(file, source);
    let workflow;
    try {
        workflow = Bun.YAML.parse(source);
    } catch (error) {
        errors.push(`${file}: invalid YAML: ${error.message}`);
        continue;
    }
    workflows.set(file, workflow);
    requireCondition(workflow && typeof workflow === "object", `${file}: top-level workflow must be an object`);
    requireCondition(workflow?.on && typeof workflow.on === "object", `${file}: triggers are missing`);
    requireCondition(!workflow?.on?.pull_request_target, `${file}: pull_request_target is not allowed`);
    requireCondition(workflow?.jobs && typeof workflow.jobs === "object", `${file}: jobs are missing`);
    for (const [jobId, job] of Object.entries(workflow?.jobs || {})) {
        requireCondition(Boolean(job["runs-on"]), `${file}: ${jobId} has no runner`);
        requireCondition(Number(job["timeout-minutes"]) > 0, `${file}: ${jobId} needs a positive timeout`);
        requireCondition(Array.isArray(job.steps) && job.steps.length > 0, `${file}: ${jobId} has no steps`);
        for (const step of job.steps || []) {
            if (step.uses) {
                const separator = step.uses.lastIndexOf("@");
                requireCondition(
                    separator > 0 && /^[0-9a-f]{40}$/i.test(step.uses.slice(separator + 1)),
                    `${file}: ${jobId} has an action not pinned to a full commit SHA: ${step.uses}`,
                );
                requireCondition(
                    !step.uses.startsWith("actions/setup-node@") || step.with?.cache !== "bun",
                    `${file}: ${jobId} uses unsupported actions/setup-node cache: bun`,
                );
            }
            if (step.run) {
                requireCondition(
                    !/audit\s+fix/i.test(step.run),
                    `${file}: ${jobId} uses a forbidden audit-fix command`,
                );
                if (step.shell === "bash") {
                    const parsed = spawnSync("bash", ["-n"], {
                        input: step.run,
                        encoding: "utf8",
                        timeout: 10000,
                    });
                    requireCondition(
                        parsed.status === 0,
                        `${file}: ${jobId} has invalid Bash: ${parsed.stderr || parsed.error?.message || "parse failed"}`,
                    );
                }
            }
        }
    }
}

const ci = workflows.get("ci.yml");
if (ci) {
    const jobs = ci.jobs || {};
    for (const id of [
        "changes",
        "quality",
        "backend",
        "native",
        "frontend-build",
        "frontend-test",
        "security",
        "required-checks",
    ]) {
        requireCondition(Boolean(jobs[id]), `ci.yml: missing ${id} job`);
    }
    requireCondition(ci.on.push?.branches?.includes("main"), "ci.yml: main pushes are not covered");
    requireCondition(
        ci.on.push?.branches?.includes("worktree-for-experiments-and-testing"),
        "ci.yml: the CI worktree branch is not covered for pre-merge verification",
    );
    requireCondition(jobs.changes?.name === "Detect affected areas", "ci.yml: affected-area check name changed");
    requireCondition(jobs.quality?.name === "Lint, format, and bug checks", "ci.yml: quality check name changed");
    requireCondition(jobs["frontend-test"]?.name === "Frontend pass", "ci.yml: frontend check name changed");
    const frontendTestSource = jobs["frontend-test"]?.steps?.map((step) => step.run || "").join("\n") || "";
    requireCondition(
        frontendTestSource.includes("bun run --no-env-file test:dashboard:frontend"),
        "ci.yml: frontend-only changes must run the frontend unit suite",
    );
    requireCondition(jobs["frontend-build"]?.name === "Build Frontend", "ci.yml: frontend build check name changed");
    requireCondition(jobs.security?.name === "Security checks", "ci.yml: security check name changed");
    requireCondition(jobs["required-checks"]?.name === "All required checks pass", "ci.yml: final gate name changed");
    requireCondition(jobs["required-checks"]?.if === "always()", "ci.yml: final gate must always evaluate results");

    const matrix = jobs.native?.strategy?.matrix?.include || [];
    const expectedTargets = [
        ["ubuntu-latest", "linux", "x64"],
        ["ubuntu-24.04-arm", "linux", "arm64"],
        ["windows-latest", "win32", "x64"],
        ["windows-11-arm", "win32", "arm64"],
        ["macos-15-intel", "darwin", "x64"],
        ["macos-15", "darwin", "arm64"],
    ];
    requireCondition(
        matrix.length === expectedTargets.length,
        "ci.yml: native matrix must contain six OS/architecture targets",
    );
    for (const [os, platform, arch] of expectedTargets) {
        requireCondition(
            matrix.some((target) => target.os === os && target.platform === platform && target.arch === arch),
            `ci.yml: native target missing or wrong: ${os}/${platform}/${arch}`,
        );
    }

    const gateSource = sources.get("ci.yml") || "";
    for (const marker of ["CHANGES_BACKEND", "CHANGES_FRONTEND", "check_conditional"]) {
        requireCondition(
            gateSource.includes(marker),
            `ci.yml: final gate does not validate conditional jobs (${marker})`,
        );
    }
    for (const marker of ["bun run --no-env-file security:audit", "bun run --no-env-file check:workflows"]) {
        requireCondition(gateSource.includes(marker), `ci.yml: required check is not wired: ${marker}`);
    }

    const gateStep = jobs["required-checks"]?.steps?.find((step) => step.name === "Verify every required job");
    requireCondition(Boolean(gateStep?.run), "ci.yml: final gate script is missing");
    if (gateStep?.run) {
        const allGreen = {
            CHANGES_RESULT: "success",
            CHANGES_BACKEND: "true",
            CHANGES_FRONTEND: "true",
            QUALITY_RESULT: "success",
            BACKEND_RESULT: "success",
            NATIVE_RESULT: "success",
            FRONTEND_BUILD_RESULT: "success",
            FRONTEND_TEST_RESULT: "success",
            SECURITY_RESULT: "success",
        };
        const scenarios = [
            { name: "all affected jobs pass", expected: 0, changes: {} },
            {
                name: "docs-only changes skip only conditional jobs",
                expected: 0,
                changes: {
                    CHANGES_BACKEND: "false",
                    CHANGES_FRONTEND: "false",
                    BACKEND_RESULT: "skipped",
                    NATIVE_RESULT: "skipped",
                    FRONTEND_BUILD_RESULT: "skipped",
                    FRONTEND_TEST_RESULT: "skipped",
                },
            },
            { name: "affected backend cannot be skipped", expected: 1, changes: { BACKEND_RESULT: "skipped" } },
            {
                name: "an unaffected job cannot hide a failure",
                expected: 1,
                changes: { CHANGES_BACKEND: "false", BACKEND_RESULT: "failure" },
            },
            { name: "invalid affected output fails closed", expected: 1, changes: { CHANGES_BACKEND: "" } },
            { name: "security failure blocks", expected: 1, changes: { SECURITY_RESULT: "failure" } },
            { name: "quality failure blocks", expected: 1, changes: { QUALITY_RESULT: "failure" } },
        ];
        for (const scenario of scenarios) {
            const result = spawnSync("bash", ["-c", gateStep.run], {
                env: { ...allGreen, ...scenario.changes },
                encoding: "utf8",
                timeout: 10000,
            });
            requireCondition(
                result.status === scenario.expected,
                `ci.yml: final gate scenario failed (${scenario.name}): expected ${scenario.expected}, got ${result.status}`,
            );
        }
    }
}

const autofix = workflows.get("autofix.yml");
requireCondition(Boolean(autofix), "autofix.yml is missing");
if (autofix) {
    requireCondition(
        autofix.on.push?.branches?.length === 1 && autofix.on.push.branches[0] === "main",
        "autofix.yml: only main pushes may write",
    );
    requireCondition(
        autofix.permissions?.actions === "write",
        "autofix.yml: actions write is required for CI dispatch",
    );
    requireCondition(autofix.permissions?.contents === "write", "autofix.yml: contents write is missing");
    requireCondition(autofix.permissions?.["pull-requests"] === "write", "autofix.yml: pull-request write is missing");
    const source = sources.get("autofix.yml") || "";
    for (const marker of [
        "bun run --no-env-file lint:fix",
        "bun run --no-env-file format",
        "bun run --no-env-file quality",
        "gh pr create",
        "gh workflow run ci.yml",
    ]) {
        requireCondition(source.includes(marker), `autofix.yml: missing safe step: ${marker}`);
    }
    requireCondition(!source.includes("git push origin main"), "autofix.yml: direct push to main is forbidden");
}

if (errors.length > 0) {
    console.error(`WORKFLOW CHECK: ${errors.length} failure(s)`);
    for (const error of errors) console.error(`- ${error}`);
    process.exitCode = 1;
} else {
    console.log(`WORKFLOW CHECK: ${files.length} workflow(s) passed syntax and contract checks`);
}
