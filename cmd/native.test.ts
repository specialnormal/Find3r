import { readFileSync } from "node:fs"
import { join } from "node:path"

import { Schema } from "effect"
import { expect, it } from "vitest"

import { MarkOf, NativeLock, SumProblem } from "./native"

const lock = Schema.decodeSync(Schema.fromJsonString(NativeLock))(
  readFileSync(join(import.meta.dirname, "../edge/service/native/lock.json"), "utf8")
)

it("names every library once, over HTTPS and with its version in the address", () => {
  expect(lock.library.map(({ name }) => name).toSorted()).toEqual(["sqlite", "tf-psa-crypto", "utf8proc"])
  for (const { url, version } of lock.library) {
    expect(url).toMatch(/^https:/)
    // SQLite writes 3.55.0 as 3550000.
    const digits = version.split(".").map((part, at) => (at === 0 ? part : part.padStart(2, "0")))
    expect([version, `${digits.join("")}00`].some((one) => url.includes(one))).toBe(true)
  }
})

it("refuses other bytes and tells a new version from the old one", () => {
  const [library] = lock.library
  if (!library) throw new Error("no library")
  expect(SumProblem(library, library.sha256)).toBeUndefined()
  expect(SumProblem(library, "0".repeat(64))).toContain(library.name)
  expect(MarkOf(library)).not.toBe(MarkOf({ ...library, version: "0" }))
})
