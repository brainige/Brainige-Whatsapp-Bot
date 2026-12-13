import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";

const sharedRules = {
    ...js.configs.recommended.rules,
    "no-constant-condition": ["error", { checkLoops: false }],
    "no-empty": ["error", { allowEmptyCatch: true }],
    "no-useless-assignment": "off",
    "no-misleading-character-class": "off",
    "no-unused-vars": ["warn", { args: "after-used", caughtErrors: "none", ignoreRestSiblings: true }],
    "prefer-const": "warn",
    "no-eval": "error",
    "no-implied-eval": "error",
    "no-new-func": "error",
    "no-script-url": "error",
    "no-useless-call": "error",
    "no-useless-computed-key": "error",
    "no-useless-concat": "error",
    "no-useless-rename": "error",
    "no-with": "error",
};

export default [
    {
        ignores: [
            "node_modules/**",
            "dist/**",
            "coverage/**",
            "memory/**",
            "logs/**",
            "media/**",
            "llm_context/**",
            ".wwebjs_auth/**",
            ".worktrees/**",
            "whatsapp-bot-dashboard-frontend/**",
            "src/dashboard/dist/**",
        ],
    },
    {
        files: ["**/*.{js,cjs,mjs,jsx}"],
        languageOptions: {
            ecmaVersion: "latest",
            sourceType: "module",
            parserOptions: { ecmaFeatures: { jsx: true } },
            globals: {
                ...globals.node,
                ...globals.browser,
            },
        },
        plugins: {
            "react-hooks": reactHooks,
            "react-refresh": reactRefresh,
        },
        rules: sharedRules,
        linterOptions: {
            reportUnusedDisableDirectives: "error",
        },
    },
    {
        files: ["**/*.cjs"],
        languageOptions: {
            sourceType: "commonjs",
        },
    },
    {
        files: ["**/*.jsx"],
        rules: {
            ...sharedRules,
            "react-hooks/rules-of-hooks": "error",
            "react-hooks/exhaustive-deps": "warn",
            "react-refresh/only-export-components": [
                "error",
                { allowConstantExport: true, allowExportNames: ["useDashboard"] },
            ],
        },
    },
];
