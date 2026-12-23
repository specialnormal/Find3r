import { configDefaults, defineConfig } from "vitest/config"

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    pool: "threads",
    // Tests that move whole parts take 3 to 6 seconds on a shared CI machine. A test that hangs still fails.
    testTimeout: 30_000,
    exclude: [...configDefaults.exclude, "**/*.bun.test.ts", "app/desktop/gpui/**", ".eval/**", ".build/**"],
    coverage: {
      provider: "v8",
      reportsDirectory: ".eval/coverage",
      include: ["{app,client,cmd,lint,server,shared}/**/*.{ts,tsx}"],
      // Bun modules cannot load in Vitest. deploy/smoke.sh exercises them against real services.
      exclude: ["**/*.bun.ts", "**/*.bun.*.ts", "**/*.test.{ts,tsx}", "**/*.suite.*.ts", "app/desktop/gpui/**"],
      thresholds: { statements: 90, branches: 90, functions: 90, lines: 90 }
    }
  }
})
