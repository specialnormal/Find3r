import { expect, it } from "@effect/vitest"

import { ReportBuild } from "./report.config"

it("names nobody unless a release put it in place", () => {
  expect(ReportBuild).toBe("")
})
