import { defineConfig } from "vitest/config"

/** Checks that need Bun's own runtime: `bun run test:live`. */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  // Those that run together mostly wait for a real clock.
  test: { include: ["cmd/*.bun.test.ts"], maxConcurrency: 9 }
})
