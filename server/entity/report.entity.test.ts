import { expect, it } from "@effect/vitest"
import { Option } from "effect"

import { TargetOf } from "./report.entity"

const of = (dsn: string) => TargetOf(JSON.stringify({ dsn, source: ["server/a.ts"] }))

it("reads to whom a release reports", () => {
  expect(of("https://abc123@o1.ingest.de.sentry.io/456")).toEqual(
    Option.some({
      address: "https://o1.ingest.de.sentry.io/api/456/envelope/",
      key: "abc123",
      source: ["server/a.ts"]
    })
  )
  expect(Option.getOrThrow(of("https://abc@sentry.test/below/7")).address).toBe(
    "https://sentry.test/below/api/7/envelope/"
  )
})

it("knows nobody unless a release was told", () => {
  for (const text of ["", "{", "null", "{}"]) expect(TargetOf(text)).toEqual(Option.none())
  for (const dsn of ["", "abc", "http://abc@sentry.test/7", "https://sentry.test/7", "https://abc@sentry.test/x"]) {
    expect(of(dsn)).toEqual(Option.none())
  }
})
