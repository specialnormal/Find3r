import { defineConfig } from "oxfmt"

export default defineConfig({
  semi: false,
  singleQuote: false,
  trailingComma: "none",
  arrowParens: "always",
  bracketSameLine: true,
  printWidth: 120,
  tabWidth: 2,
  sortPackageJson: false,
  sortImports: {
    newlinesBetween: true,
    internalPattern: ["@/", "package.json"],
    groups: ["builtin", "external", "internal", ["parent", "sibling", "index"], "unknown"]
  },
  ignorePatterns: [
    ".*",
    "**/*.md",
    "bun.lock",
    "dist",
    "app/desktop/gpui/**",
    "app/desktop/frame/**",
    "app/parity/*.json"
  ]
})
