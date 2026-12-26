import { expect, it } from "@effect/vitest"
import { Schema } from "effect"

import { StateReason } from "@/shared/config/error.config"
import { CrashName } from "@/shared/config/report.config"
import { StateError } from "@/shared/dto/error.dto"

import { FaultSource } from "../entity/report.entity"
import { PageToCrash, PanicToCrash, ToCrash } from "./crash.usecase"

const source = ["server/usecase/job.usecase.ts", "server/adapter/s3.adapter.ts", "app/api/main.bun.ts"]
const crash = (defect: unknown) => ToCrash(defect, FaultSource.JOB, source)
const thrown = (error: Error, stack: string) => Object.assign(error, { stack })

it("keeps the kind of a defect and the places in our own code, and nothing else", () => {
  const error = thrown(
    new TypeError("salary/2026.xlsx is not a function"),
    [
      "TypeError: salary/2026.xlsx is not a function",
      "    at inner (./server/usecase/job.usecase.ts:12:45)",
      "    at evaluate (../../../../home/somebody/find3r/node_modules/effect/dist/internal/effect.js:433:23)",
      "    at <anonymous> (../../../../home/somebody/find3r/server/adapter/s3.adapter.ts:3:4)",
      "    at C:\\build\\find3r\\app\\api\\main.bun.ts:7:8",
      "    at native code"
    ].join("\n")
  )
  expect(crash(error)).toEqual({
    type: "TypeError",
    source: "job",
    frame: [
      { path: "server/usecase/job.usecase.ts", line: 12, column: 45 },
      { path: "server/adapter/s3.adapter.ts", line: 3, column: 4 },
      { path: "app/api/main.bun.ts", line: 7, column: 8 }
    ]
  })
})

it("is not fooled by a message that looks like a place", () => {
  const forged = "a\n    at salary (./server/usecase/job.usecase.ts:3:4)"
  const real = "\n    at inner (./server/adapter/s3.adapter.ts:1:2)"
  const place = [{ path: "server/adapter/s3.adapter.ts", line: 1, column: 2 }]
  expect(crash(thrown(new TypeError(forged), `TypeError: ${forged}${real}`)).frame).toEqual(place)
  // Effect's own errors write their stack before they have a name.
  const named = Object.assign(new Error(forged), { name: "StateError" })
  expect(crash(thrown(named, `Error: ${forged}${real}`)).frame).toEqual(place)
  // Somebody changed the message later, so nobody knows where it ends.
  expect(crash(thrown(new TypeError("other"), `TypeError: ${forged}${real}`)).frame).toEqual([])
  expect(crash(thrown(new TypeError("a b"), `TypeError: a bc${real}`)).frame).toEqual([])
})

it("finds the places of an error without a message", () => {
  const real = "\n    at inner (./server/adapter/s3.adapter.ts:1:2)"
  expect(crash(thrown(new RangeError(), `RangeError${real}`)).frame).toHaveLength(1)
  expect(crash(thrown(Object.assign(new Error(), { name: "FileError" }), `Error${real}`)).frame).toHaveLength(1)
  expect(crash(thrown(new Error(), "")).frame).toEqual([])
})

it("names only what our own code names", () => {
  expect(crash(new StateError({ reason: StateReason.FULL, detail: "/home/somebody" })).type).toBe("StateError")
  expect(crash(Object.assign(new Error("x"), { name: "salary.xlsx" })).type).toBe(CrashName.ERROR)
  for (const odd of ["salary.xlsx", null, undefined, 7, { _tag: "salary.xlsx" }, { name: 7, stack: 7 }]) {
    expect(crash(odd)).toEqual({ type: CrashName.ERROR, source: "job", frame: [] })
  }
  const failed = Schema.decodeUnknownExit(Schema.Finite)("salary.xlsx")
  expect(JSON.stringify(crash(failed))).not.toContain("salary")
  // Even one that throws when it is looked at.
  const hostile = new Proxy(new Error("x"), {
    get: () => {
      throw new Error("salary.xlsx")
    }
  })
  expect(crash(hostile)).toEqual({ type: CrashName.ERROR, source: "job", frame: [] })
})

it("bounds how much is kept", () => {
  const line = "\n    at a (./server/adapter/s3.adapter.ts:1:2)"
  expect(crash(thrown(new Error("m"), `Error: m${line.repeat(99)}`)).frame).toHaveLength(30)
})

it("names the place of a panic only when it is a file of the window", () => {
  const own = ["app/desktop/gpui/src/finder.rs"]
  const of = (path: string) => PanicToCrash({ place: { path, line: 7, column: 9 } }, own)
  const known = { type: "Panic", source: "window", frame: [{ path: own[0], line: 7, column: 9 }] }
  expect(of("src/finder.rs")).toEqual(known)
  expect(of("src\\finder.rs")).toEqual(known)
  const unknown = { type: "Panic", source: "window", frame: [] }
  expect(of("/Users/somebody/.cargo/registry/src/gpui/src/finder.rs")).toEqual(unknown)
  expect(of("../src/finder.rs")).toEqual(unknown)
  expect(PanicToCrash({ place: null }, own)).toEqual(unknown)
})

it("keeps of a defect of the page only the places in our own files", () => {
  const fault = { build: "0", type: CrashName.TYPE, place: [] }
  const own = { path: "app/web/main.ts", line: 1, column: 2 }
  const foreign = { path: "node_modules/effect/dist/Effect.js", line: 3, column: 4 }
  expect(PageToCrash(fault, [foreign, own], [own.path])).toEqual({ type: "TypeError", source: "page", frame: [own] })
  expect(PageToCrash(fault, [foreign], [own.path])).toBeUndefined()
})
