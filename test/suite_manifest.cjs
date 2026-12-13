"use strict"

/* Every test file is assigned to exactly one channel. New test files default to
   a loud discovery failure until a human assigns them here. */
const suites = [
    { id: "env-guard", file: "env_guard_test.js", channel: "default" },
    { id: "backup-isolation", file: "backup_isolation_test.js", channel: "default" },
    { id: "smoke", file: "smoke_test.js", channel: "default" },
    { id: "knowledge-durability", file: "knowledge_durability_test.js", channel: "default" },
    { id: "settings-durability", file: "settings_durability_test.js", channel: "default" },
    { id: "backup-durability", file: "backup_durability_test.js", channel: "default" },
    { id: "dashboard-api", file: "dashboard_test.js", channel: "default", set: "dashboard" },
    { id: "dashboard-data", file: "dashboard_data_test.js", channel: "default", set: "dashboard" },
    { id: "dashboard-resource", file: "dashboard_resource_test.js", channel: "default", set: "dashboard" },
    { id: "dashboard-events", file: "dashboard_events_test.js", channel: "default", set: "dashboard" },
    { id: "dashboard-admin", file: "dashboard_admin_test.js", channel: "default", set: "dashboard" },
    { id: "dashboard-server-live", file: "dashboard_server_live_test.js", channel: "default", set: "dashboard" },
    { id: "dashboard-parity", file: "dashboard_parity_test.js", channel: "default", set: "dashboard" },
    { id: "frontend-unit", file: "dashboard_frontend_test.mjs", channel: "default" },
    { id: "boot", file: "boot_test.js", channel: "default" },
    { id: "handler", file: "handler_test.js", channel: "default" },
    { id: "workflow", file: "workflow_test.js", channel: "default" },
    { id: "reliability", file: "reliability_test.js", channel: "default" },
    { id: "core", file: "core_test.js", channel: "default" },
    { id: "scoring", file: "scoring_test.js", channel: "default" },
    { id: "hardening", file: "hardening_test.js", channel: "default" },
    { id: "sendguard", file: "sendguard_test.js", channel: "default" },
    { id: "efficiency", file: "efficiency_test.js", channel: "default" },
    { id: "language", file: "language_test.js", channel: "default" },
    { id: "media", file: "media_test.js", channel: "default" },
    { id: "handoff", file: "handoff_test.js", channel: "default" },
    { id: "reviewbatch", file: "reviewbatch_test.js", channel: "default" },
    { id: "misses", file: "misses_test.js", channel: "default" },
    { id: "runtime-dependencies", file: "runtime_dependencies_test.cjs", channel: "default" },
    { id: "security-audit", file: "security_audit_test.cjs", channel: "default" },
    { id: "isolated-runner", file: "isolated_runner_test.cjs", channel: "default" },
    { id: "browser-network-guard", file: "browser_network_guard_test.mjs", channel: "default", skipInstall: true },
    { id: "quality-config", file: "quality_config_test.cjs", channel: "default" },
    { id: "platform", file: "platform_test.cjs", channel: "os" },
    { id: "frontend-browser", file: "dashboard_frontend_browser_test.mjs", channel: "browser" },
    { id: "fullstack-browser", file: "dashboard_fullstack_browser_test.mjs", channel: "browser" },
    { id: "performance", file: "dashboard_frontend_performance_test.mjs", channel: "performance" },
]

function selectSuites(selector) {
    if (selector === "default") return { build: false, suites: suites.filter(row => row.channel === "default") }
    if (selector === "os") return { build: false, suites: suites.filter(row => row.channel === "os") }
    if (selector === "browser" || selector === "browser-only") {
        return { build: selector === "browser", suites: suites.filter(row => row.channel === "browser") }
    }
    if (selector === "all") {
        return { build: true, suites: suites.filter(row => row.channel !== "performance") }
    }
    if (selector === "performance" || selector === "performance-only") {
        return { build: selector === "performance", suites: suites.filter(row => row.channel === "performance") }
    }
    if (selector === "dashboard") return { build: false, suites: suites.filter(row => row.set === "dashboard") }
    if (selector === "frontend-browser-only" || selector === "fullstack-browser-only") {
        const id = selector.endsWith("frontend-browser-only") ? "frontend-browser" : "fullstack-browser"
        return { build: false, suites: suites.filter(row => row.id === id) }
    }
    const match = suites.find(row => row.id === selector)
    if (!match) throw new Error(`Unknown test selector: ${selector}`)
    return { build: match.channel === "browser" || match.channel === "performance", suites: [match] }
}

module.exports = { suites, selectSuites }
