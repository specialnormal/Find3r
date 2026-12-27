import { expect, it } from "@effect/vitest"
import { Effect, FileSystem, Option } from "effect"

import { TargetOf } from "@/server/entity/report.entity"

import { ReportBlood, ReportDefine } from "./report"

const disk = FileSystem.layerNoop({
  readDirectory: (folder) =>
    Effect.succeed(
      folder === "server"
        ? ["usecase\\job.usecase.ts", "usecase/job.usecase.test.ts", "usecase"]
        : folder === "app/desktop"
          ? ["gpui\\src\\view\\mod.rs", "gpui/tests/window.rs", "gpui/fake/main.rs"]
          : []
    )
})

it.effect("tells a release to whom it reports, and which files are its own", () =>
  Effect.gen(function* () {
    const define = yield* ReportDefine("https://abc@sentry.test/7")
    const [name, value] = [define?.slice(0, 20), define?.slice(20) ?? ""]
    expect(name).toBe("FIND3R_REPORT_BUILD=")
    // Bun reads the value as an expression, so it is the text of a text.
    expect(TargetOf(String(JSON.parse(value)))).toEqual(
      Option.some({
        address: "https://sentry.test/api/7/envelope/",
        key: "abc",
        source: ["app/desktop/gpui/src/view/mod.rs", "server/usecase/job.usecase.ts"]
      })
    )
  }).pipe(Effect.provide(disk))
)

it.effect("tells the service of Edge the same, with the files of the window alone", () =>
  Effect.gen(function* () {
    const source = 'namespace service\n\npub const REPORT_BUILD: str = ""\n'
    expect(yield* ReportBlood(undefined, source)).toBe(source)
    const next = yield* ReportBlood("https://abc@sentry.test/7", source)
    const text = /^pub const REPORT_BUILD: str = (".+")$/m.exec(next)?.[1] ?? ""
    expect(TargetOf(String(JSON.parse(text)))).toMatchObject(
      Option.some({ key: "abc", source: ["app/desktop/gpui/src/view/mod.rs"] })
    )
    const error = yield* Effect.flip(ReportBlood("https://abc@sentry.test/7", "namespace service\n"))
    expect(error.message).toBe("Edge's service has no place for the address.")
  }).pipe(Effect.provide(disk))
)

it.effect("leaves every other build without one, and refuses one that nobody can use", () =>
  Effect.gen(function* () {
    expect([yield* ReportDefine(undefined), yield* ReportDefine("")]).toEqual([undefined, undefined])
    const error = yield* Effect.flip(ReportDefine("sentry.test/7"))
    expect(error).toMatchObject({ _tag: "ReportError", message: "FIND3R_REPORT_DSN is no Sentry DSN." })
  }).pipe(Effect.provide(disk))
)
