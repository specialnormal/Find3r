import { existsSync, readFileSync } from "node:fs"

import { expect, it } from "@effect/vitest"

import { Platform } from "@/shared/config/feature.config"
import { SupportFile, SupportSale, SupportUrl } from "@/shared/config/support.config"

import { RecordSetting } from "./setting"

const on = (mac: boolean, windows: boolean) => ({ [Platform.MAC]: mac, [Platform.WINDOWS]: windows })

it("names a page to buy only for the systems it is sold for", () => {
  expect(RecordSetting(on(false, false)).support.buy).toEqual({ mac: null, windows: null })
  expect(RecordSetting(on(true, false)).support.buy).toEqual({ mac: SupportUrl.BUY, windows: null })
  expect(RecordSetting(on(false, true)).support.buy).toEqual({ mac: null, windows: SupportUrl.BUY })
})

// Installed copies keep these addresses for good, so the pages behind them must never move.
it("keeps the pages where installed copies look for them", () => {
  expect(SupportUrl).toEqual({
    HELP: "https://github.com/specialnormal/Find3r/blob/main/SUPPORT.md",
    BUY: "https://github.com/specialnormal/Find3r/blob/main/BUY.md"
  })
  expect(existsSync(SupportFile.HELP)).toBe(true)
  if (Object.values(SupportSale).some(Boolean)) expect(existsSync(SupportFile.BUY)).toBe(true)
})

it("sends questions about privacy to the page that says how to reach us", () => {
  expect(readFileSync("PRIVACY.md", "utf8")).toContain(`](${SupportFile.HELP}`)
})
