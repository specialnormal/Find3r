import { Data, Effect, FileSystem, Option } from "effect"

import { TargetOf } from "@/server/entity/report.entity"

export class ReportError extends Data.TaggedError("ReportError")<{ readonly message: string }> {}

/** Everything a packed program, the page and the window are compiled from. */
const SourceFolder = ["app/api", "app/desktop", "app/web", "client", "server", "shared"] as const
const isSource = (path: string) => /(?<!\.test)\.ts$/.test(path) || /^app\/desktop\/gpui\/src\/.+\.rs$/.test(path)

/**
 * What a release knows: to whom it reports, and which files are Find3r's own, because a report names no other. Undefined
 * without an address, so that nobody's own build reports to us.
 */
const reportBuild = Effect.fnUntraced(function* (dsn: string | undefined, isOwn: (path: string) => boolean) {
  if (!dsn) return undefined
  const file = yield* FileSystem.FileSystem
  const found = yield* Effect.forEach(SourceFolder, (folder) =>
    Effect.map(file.readDirectory(folder, { recursive: true }), (name) =>
      name.map((one) => `${folder}/${one.replaceAll("\\", "/")}`)
    )
  )
  const source = found.flat().filter(isOwn).sort()
  const build = JSON.stringify({ dsn, source })
  // A release that silently reports to nobody would look like one without any fault.
  if (Option.isNone(TargetOf(build))) return yield* new ReportError({ message: "FIND3R_REPORT_DSN is no Sentry DSN." })
  return build
})

/** The value `ReportBuild` gets, as `bun build --define` wants it. */
export const ReportDefine = (dsn: string | undefined) =>
  Effect.map(reportBuild(dsn, isSource), (build) => build && `FIND3R_REPORT_BUILD=${JSON.stringify(build)}`)

/** The source file in which Edge's service has the same. Of our TypeScript nothing is in it, so only the window's files are. */
export const ReportBlood = (dsn: string | undefined, source: string) =>
  Effect.flatMap(
    reportBuild(dsn, (path) => isSource(path) && path.startsWith("app/desktop/gpui/")),
    (build) => {
      if (build === undefined) return Effect.succeed(source)
      // A dollar sign would begin a value in a text of Blood.
      const text = JSON.stringify(build).replaceAll("$", "\\$")
      const next = source.replace(/^pub const REPORT_BUILD: str = ""$/m, () => `pub const REPORT_BUILD: str = ${text}`)
      return next === source
        ? Effect.fail(new ReportError({ message: "Edge's service has no place for the address." }))
        : Effect.succeed(next)
    }
  )
