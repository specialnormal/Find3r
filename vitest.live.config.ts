import { defineConfig } from "vitest/config"

/** Checks that need Bun's own runtime: `bun run test:live`. */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: { include: ["cmd/*.bun.test.ts"] }
})
