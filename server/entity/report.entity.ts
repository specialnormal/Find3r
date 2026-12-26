import { Context, Effect, Option, Schema } from "effect"

import type { CrashName } from "@/shared/config/report.config"
import type { ValueOf } from "@/shared/config/value.config"

/** What is remembered between two starts. */
export const ReportRecord = Schema.Struct({
  /** Null until the user has said. */
  choice: Schema.NullOr(Schema.Boolean),
  /** When the notice was first seen. */
  shown: Schema.NullOr(Schema.Finite),
  /** The day of `crash`, such as 2026-12-26. */
  day: Schema.NullOr(Schema.String),
  /** Which defects were reported that day. */
  crash: Schema.Array(Schema.String),
  /** The last day that was counted as a day of use. */
  used: Schema.NullOr(Schema.String)
})
export interface ReportRecord extends Schema.Schema.Type<typeof ReportRecord> {}

export const ReportNothing: ReportRecord = { choice: null, shown: null, day: null, crash: [], used: null }

/** The part of the core in which a defect happened. */
export const FaultSource = {
  /** An answer to a client. */
  CALL: "call",
  JOB: "job",
  UPLOAD: "upload",
  LISTING: "listing",
  SELECTION: "selection",
  PREVIEW: "preview",
  GIFT: "gift",
  CACHE: "cache",
  /** The desktop window, which is another program. */
  WINDOW: "window",
  /** The web page. */
  PAGE: "page"
} as const
export type FaultSource = ValueOf<typeof FaultSource>

export const CurrentFaultSource = Context.Reference<FaultSource>("find3r/CurrentFaultSource", {
  defaultValue: () => FaultSource.CALL
})

/** For work that nobody waits for. Its defects would otherwise reach nobody. */
export const Watched =
  (source: FaultSource) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    effect.pipe(Effect.withErrorReporting({ defectsOnly: true }), Effect.provideService(CurrentFaultSource, source))

/** A place in our own code. */
export interface CrashFrame {
  readonly path: string
  readonly line: number
  readonly column: number
}
/** What is left of a defect. No text of it is in here, because a text may name a file, a bucket or a key. */
export interface Crash {
  readonly type: CrashName
  readonly source: FaultSource
  /** The innermost comes first. */
  readonly frame: ReadonlyArray<CrashFrame>
}

/** Everything that is ever counted. Each value of an attribute is a word from our own code. */
export const UsageName = {
  /** Find3r started. */
  START: "app.start",
  /** A day on which Find3r ran. Added up, it tells how many copies are in use, without a number for any of them. */
  DAY: "app.day",
  JOB: "job.end",
  REMOTE: "remote.connect",
  FAILURE: "call.failure"
} as const
export type UsageName = ValueOf<typeof UsageName>

export interface Usage {
  readonly name: UsageName
  readonly count: number
  readonly attribute: Readonly<Record<string, string>>
}

/** Who hears of each count. Nobody, unless `ReporterLayer` is there. */
export const CurrentCounter = Context.Reference<(name: UsageName, attribute: Usage["attribute"]) => void>(
  "find3r/CurrentCounter",
  { defaultValue: () => () => {} }
)

/** Not one of Effect's own metrics: those would count whatever the user said, and carry attributes from elsewhere. */
export const Count = (name: UsageName, attribute: Usage["attribute"]): Effect.Effect<void> =>
  Effect.map(CurrentCounter, (count) => count(name, attribute))

/** To whom a build reports, and which files it was made of. */
export interface ReportTarget {
  /** Where envelopes go. */
  readonly address: string
  /** Public by design: it only allows sending. */
  readonly key: string
  readonly source: ReadonlyArray<string>
}

/** What a release was built with, as text. Any other build has none, so it reports to nobody. */
const Build = Schema.fromJsonString(Schema.Struct({ dsn: Schema.String, source: Schema.Array(Schema.String) }))

/** A DSN is `https://<key>@<host>/<project>`. Anything else is nobody. */
export const TargetOf = (build: string): Option.Option<ReportTarget> =>
  Option.flatMap(Schema.decodeOption(Build)(build), ({ dsn, source }) => {
    const url = URL.canParse(dsn) ? new URL(dsn) : undefined
    const [, before = "", project] = /^(.*)\/(\d+)$/.exec(url?.pathname ?? "") ?? []
    return url?.protocol === "https:" && /^\w+$/.test(url.username) && project !== undefined
      ? Option.some({ address: `${url.origin}${before}/api/${project}/envelope/`, key: url.username, source })
      : Option.none()
  })

/** On what Find3r runs. */
export interface ReportOrigin {
  readonly version: string
  readonly host: string
  readonly system: string
  readonly processor: string
}
