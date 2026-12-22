import { configDefaults, defineConfig } from "vitest/config"

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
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
