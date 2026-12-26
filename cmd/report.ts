import { Data, Effect, FileSystem, Option } from "effect"

import { TargetOf } from "@/server/entity/report.entity"

export class ReportError extends Data.TaggedError("ReportError")<{ readonly message: string }> {}

/** Everything a packed program, the page and the window are compiled from. */
const SourceFolder = ["app/api", "app/desktop", "app/web", "client", "server", "shared"] as const
const isSource = (path: string) => /(?<!\.test)\.ts$/.test(path) || /^app\/desktop\/gpui\/src\/.+\.rs$/.test(path)

/**
 * The value `ReportBuild` gets in a release: to whom it reports, and which files are Find3r's own, because a report names
 * no other. Undefined without an address, so that nobody's own build reports to us.
 */
export const ReportDefine = Effect.fnUntraced(function* (dsn: string | undefined) {
  if (!dsn) return undefined
  const file = yield* FileSystem.FileSystem
  const found = yield* Effect.forEach(SourceFolder, (folder) =>
    Effect.map(file.readDirectory(folder, { recursive: true }), (name) =>
      name.map((one) => `${folder}/${one.replaceAll("\\", "/")}`)
    )
  )
  const source = found.flat().filter(isSource).sort()
  const build = JSON.stringify({ dsn, source })
  // A release that silently reports to nobody would look like one without any fault.
  if (Option.isNone(TargetOf(build))) return yield* new ReportError({ message: "FIND3R_REPORT_DSN is no Sentry DSN." })
  return `FIND3R_REPORT_BUILD=${JSON.stringify(build)}`
})
