import { defineConfig } from "oxlint"

export default defineConfig({
  plugins: ["eslint", "import", "typescript", "oxc", "unicorn"],
  jsPlugins: ["./lint/plugin.ts"],
  categories: { correctness: "error", suspicious: "off" },
  env: { builtin: true, browser: true, es2024: true },
  ignorePatterns: ["dist/**", ".*/**", "app/desktop/gpui/**"],
  rules: {
    "project/placement": "error",
    "project/direction": "error",
    "project/runtime": "error",
    "project/no-barrel": "error",
    "project/test-layer": "error",
    "import/no-cycle": ["error", { ignoreTypes: false }],
    "import/no-duplicates": ["error", { preferInline: true }],
    "import/no-commonjs": "error",
    "import/first": "error",
    "no-shadow": "off",
    "no-var": "error",
    "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    "prefer-const": "error",
    "require-yield": "error",
    "typescript/ban-ts-comment": "error",
    "typescript/consistent-type-assertions": ["error", { assertionStyle: "never" }],
    "typescript/consistent-type-imports": ["error", { prefer: "type-imports", fixStyle: "inline-type-imports" }],
    "typescript/no-explicit-any": "error",
    "typescript/no-non-null-assertion": "error",
    "typescript/no-namespace": "error",
    "typescript/no-unsafe-function-type": "error"
  }
})
