import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect } from "effect"

import { ReportDefine } from "./report"

/**
 * Prints what `bun build --define` gets, or nothing. Only the release workflow sets FIND3R_REPORT_DSN.
 *
 *   report=$(bun --no-env-file cmd/report.bun.ts)
 *   bun build ${report:+--define "$report"} …
 */
const program = Effect.gen(function* () {
  const define = yield* ReportDefine(process.env["FIND3R_REPORT_DSN"])
  if (define !== undefined) yield* Console.log(define)
})

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
