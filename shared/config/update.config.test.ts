import { expect, it } from "@effect/vitest"

import { ArchiveName } from "./update.config"

it("names each package after its version", () => {
  // Installed versions ask for these names, so a change leaves every one of them without news.
  expect(Object.values(ArchiveName).map((name) => name("0.2.0"))).toEqual([
    "Find3r-0.2.0-macos-arm64.zip",
    "Find3r-0.2.0-windows-x64.zip",
    "find3r-server-0.2.0-linux-arm64.tar.gz",
    "find3r-server-0.2.0-linux-x64.tar.gz"
  ])
})
