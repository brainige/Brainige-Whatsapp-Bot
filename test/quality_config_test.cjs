"use strict";

const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");
let tools = null;
const { selectSuites } = require("./suite_manifest.cjs");

const projectRoot = path.join(__dirname, "..");
const tests = [];
function test(name, run) {
    tests.push({ name, run });
}

test("quality and formatter scripts are wired", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf8"));
    assert.equal(pkg.scripts.lint, "eslint bot.js src test eslint.config.mjs --max-warnings=26");
    assert.equal(pkg.scripts["lint:fix"], "eslint bot.js src test eslint.config.mjs --fix");
    assert.equal(pkg.scripts["check:html"], "html-validate src/dashboard/web/index.html");
    assert.equal(pkg.scripts["check:css"], 'stylelint "src/dashboard/web/src/**/*.css"');
    assert.equal(pkg.scripts["format:check"], "node scripts/format_scope.mjs --check");
    assert.equal(pkg.scripts["check:workflows"], "bun --no-env-file scripts/check_workflows.mjs");
    assert.equal(pkg.scripts["security:audit"], "node scripts/audit_security.mjs");
    assert.equal(pkg.scripts["test:quality"], "node test/run_isolated.cjs quality-config");
    assert.equal(selectSuites("quality-config").suites.length, 1);
    assert.equal(selectSuites("quality-config").build, false);
});

test("CI formatter compares against a valid base SHA and rejects empty or invalid bases", () => {
    const base = "a".repeat(40);
    assert.equal(tools.gitDiffArguments(base).at(-1), `${base}...HEAD`);
    assert.equal(tools.gitDiffArguments("0".repeat(40)).at(-1), "HEAD");
    assert.equal(tools.gitDiffArguments("not-a-sha").at(-1), "HEAD");
    assert.equal(tools.gitDiffArguments("").at(-1), "HEAD");
    assert.equal(tools.gitDiffArguments("", { GITHUB_ACTIONS: "true" }), null);
    assert.equal(tools.gitDiffArguments("not-a-sha", { GITHUB_ACTIONS: "true" }), null);
    assert.equal(tools.gitDiffArguments("0".repeat(40), { GITHUB_ACTIONS: "true" }), null);
    assert.equal(
        tools.affectedDiffArguments(base).some((argument) => argument.includes("ACMRDT")),
        true,
    );
});

test("affected-area detection selects backend, frontend, both, or neither", () => {
    assert.deepEqual(tools.classifyAffected(["bot.js"]), { backend: true, frontend: false });
    assert.deepEqual(tools.classifyAffected(["src/dashboard/web/src/App.jsx"]), { backend: false, frontend: true });
    assert.deepEqual(tools.classifyAffected(["src/dashboardData.js"]), { backend: true, frontend: true });
    assert.deepEqual(tools.classifyAffected(["package.json"]), { backend: true, frontend: true });
    assert.deepEqual(tools.classifyAffected(["README.md"]), { backend: false, frontend: false });
    assert.deepEqual(tools.classifyAffected(["src/deleted_backend.js"]), { backend: true, frontend: false });
    assert.deepEqual(tools.classifyAffected(["src/dashboard/web/src/Deleted.jsx"]), { backend: false, frontend: true });
    assert.deepEqual(tools.classifyAffected([".github/workflows/ci.yml"]), { backend: true, frontend: true });
});

test("legacy baseline is valid, existing, and excludes private or new files", () => {
    const baseline = JSON.parse(fs.readFileSync(path.join(projectRoot, "security", "format-baseline.json"), "utf8"));
    assert.equal(baseline.version, 1);
    assert.equal(Array.isArray(baseline.legacyUnformatted), true);
    const forbidden = new Set([
        "eslint.config.mjs",
        "scripts/format_scope.mjs",
        "scripts/update_format_baseline.mjs",
        "test/quality_config_test.cjs",
        "security/format-baseline.json",
    ]);
    for (const file of baseline.legacyUnformatted) {
        assert.equal(path.isAbsolute(file), false, file);
        assert.equal(file.includes(".."), false, file);
        assert.equal(file.includes("\\"), false, file);
        assert.equal(forbidden.has(file), false, file);
        assert.equal(file === ".env" || (file.startsWith(".env.") && file !== ".env.example"), false, file);
        assert.equal(file === "package-lock.json" || file === "bun.lock", false, file);
        assert.equal(fs.existsSync(path.join(projectRoot, file)), true, file);
    }
});

test("classification keeps new files and skips only legacy, excluded, and missing inputs", () => {
    const result = tools.classifyFiles({
        changedFiles: [
            "src/admin.js",
            "scripts/new_file.mjs",
            "package-lock.json",
            "memory/knowledge.json",
            "src/missing.mjs",
        ],
        existingFiles: ["src/admin.js", "scripts/new_file.mjs"],
        baseline: new Set(["src/admin.js"]),
    });
    assert.deepEqual(result.formatFiles, ["scripts/new_file.mjs"]);
    assert.deepEqual(result.skippedLegacy, ["src/admin.js"]);
    assert.deepEqual(result.skippedRules, ["package-lock.json", "memory/knowledge.json"]);
    assert.deepEqual(result.skippedMissing, ["src/missing.mjs"]);
    assert.equal(tools.isSupportedFile("security/format-baseline.json"), true);
    assert.equal(tools.isSupportedFile("src/dashboard/dist/app.js"), false);
    assert.equal(tools.isSupportedFile(".env"), false);
});

test("formatter scope passes all eligible new and already-clean files", async () => {
    const result = await tools.runFormatScope({ projectRoot, write: false, all: false });
    assert.deepEqual(result.failures, []);
    assert.equal(result.skippedLegacy.length > 0, true);
    assert.equal(result.formatFiles.length > 0, true);
});

test("HTML, Stylelint, and Prettier configs parse as JSON", () => {
    for (const file of [".prettierrc.json", ".htmlvalidate.json", ".stylelintrc.json"]) {
        const data = JSON.parse(fs.readFileSync(path.join(projectRoot, file), "utf8"));
        assert.equal(data && typeof data === "object" && !Array.isArray(data), true, file);
    }
});

let passed = 0;
let failed = 0;
async function main() {
    tools = {
        ...(await import("../scripts/format_scope.mjs")),
        ...(await import("../scripts/detect_affected.mjs")),
    };
    for (const { name, run } of tests) {
        try {
            await run();
            passed += 1;
            console.log(`ok ${passed + failed} - ${name}`);
        } catch (error) {
            failed += 1;
            console.error(`not ok ${passed + failed} - ${name}: ${error.stack || error.message}`);
        }
    }
    console.log(`\nQUALITY CONFIG TEST: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
