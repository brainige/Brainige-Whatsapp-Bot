"use strict";

const assert = require("assert/strict");

const tests = [];
function test(name, run) {
    tests.push({ name, run });
}

function advisory(packageName, id, severity) {
    return { package: packageName, id, severity, title: `${packageName} advisory`, url: "https://example.invalid" };
}

test("the audit covers both production and development dependencies", async (tools) => {
    assert.equal(tools.auditArguments().includes("--prod"), false);
});

test("existing high and moderate advisories stay visible without a false failure", async (tools) => {
    const baseline = [advisory("known-high", 1, "high"), advisory("known-moderate", 2, "moderate")];
    const result = tools.evaluateAdvisories(baseline, baseline);
    assert.equal(result.failures.length, 0);
    assert.equal(result.counts.high, 1);
    assert.equal(result.counts.moderate, 1);
    assert.equal(result.accepted.length, 2);
});

test("a new high advisory blocks the gate", async (tools) => {
    const result = tools.evaluateAdvisories([advisory("new-package", 10, "high")], []);
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0], /new high/i);
});

test("a critical advisory blocks even when the same issue was high before", async (tools) => {
    const result = tools.evaluateAdvisories(
        [advisory("known-package", 11, "critical")],
        [advisory("known-package", 11, "high")],
    );
    assert.equal(result.failures.length > 0, true);
    assert.match(result.failures.join("\n"), /critical/i);
});

test("a moderate advisory that becomes high blocks as worse", async (tools) => {
    const result = tools.evaluateAdvisories(
        [advisory("known-package", 12, "high")],
        [advisory("known-package", 12, "moderate")],
    );
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0], /worse/i);
});

test("new moderate and low findings are reported but do not block this policy", async (tools) => {
    const result = tools.evaluateAdvisories(
        [advisory("new-moderate", 13, "moderate"), advisory("new-low", 14, "low")],
        [],
    );
    assert.equal(result.failures.length, 0);
    assert.equal(result.counts.moderate, 1);
    assert.equal(result.counts.low, 1);
});

let passed = 0;
let failed = 0;
async function main() {
    let tools;
    try {
        tools = await import("../scripts/audit_security.mjs");
    } catch (error) {
        console.error(`not ok 1 - security audit module loads: ${error.message}`);
        process.exitCode = 1;
        return;
    }
    for (const { name, run } of tests) {
        try {
            await run(tools);
            passed += 1;
            console.log(`ok ${passed + failed} - ${name}`);
        } catch (error) {
            failed += 1;
            console.error(`not ok ${passed + failed} - ${name}: ${error.stack || error.message}`);
        }
    }
    console.log(`\nSECURITY AUDIT TEST: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
