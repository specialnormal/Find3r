import { Clock, Context, Effect, Option, Schema } from "effect"

import { CrashName, ReportLimit } from "@/shared/config/report.config"
import type { ValueOf } from "@/shared/config/value.config"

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
export const CrashFrame = Schema.Struct({ path: Schema.String, line: Schema.Int, column: Schema.Int })
export interface CrashFrame extends Schema.Schema.Type<typeof CrashFrame> {}

/** What is left of a defect. No text of it is in here, because a text may name a file, a bucket or a key. */
export const Crash = Schema.Struct({
  type: Schema.Enum(CrashName),
  source: Schema.Enum(FaultSource),
  /** The innermost comes first. */
  frame: Schema.Array(CrashFrame).check(Schema.isMaxLength(ReportLimit.FRAME))
})
export interface Crash extends Schema.Schema.Type<typeof Crash> {}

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

/** Everything whose time is ever taken. */
export const TimeName = {
  /** From the start of the program until it takes calls. */
  READY: "app.ready",
  /** From opening a folder until its first rows are there. */
  LIST: "list.time",
  /** From the start of a job to its end. */
  JOB: "job.time"
} as const
export type TimeName = ValueOf<typeof TimeName>

/** What is added up of the work with storages. Only totals, and never what one file or one request was. */
export const TrafficName = {
  /** Files that arrived whole. */
  FILE: "transfer.file",
  /** Their bytes. */
  BYTE: "transfer.byte",
  /** Requests that were sent, whatever became of them. */
  REQUEST: "s3.request"
} as const
export type TrafficName = ValueOf<typeof TrafficName>

/** As Find3r sees it. A copy from one storage to another is both. */
export const TrafficDirection = { UPLOAD: "upload", DOWNLOAD: "download" } as const
export type TrafficDirection = ValueOf<typeof TrafficDirection>

/** The requests that are counted. What S3 knows about one object, its metadata too, is asked with HEAD. */
export const TrafficRequest = { LIST: "list", HEAD: "head" } as const
export type TrafficRequest = ValueOf<typeof TrafficRequest>

/** How many times of each are told at once. More are drawn by lot, and none can push out another. */
export const TimeSample: Readonly<Record<TimeName, number>> = {
  [TimeName.READY]: 1,
  [TimeName.LIST]: 40,
  [TimeName.JOB]: 9
}

/** A word of our own code. A name of a file or a bucket would seldom pass for one, and none is ever given. */
const Word = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,40}$/))
export const Attribute = Schema.Record(Schema.String, Word)
export type Attribute = Schema.Schema.Type<typeof Attribute>

export const Usage = Schema.Struct({
  name: Schema.Enum(UsageName),
  count: Schema.Int.check(Schema.isGreaterThan(0)),
  attribute: Attribute
})
export interface Usage extends Schema.Schema.Type<typeof Usage> {}

export const Timing = Schema.Struct({
  name: Schema.Enum(TimeName),
  /** Milliseconds, two digits of them. */
  value: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: ReportLimit.TIME })),
  attribute: Attribute
})
export interface Timing extends Schema.Schema.Type<typeof Timing> {}

export const Traffic = Schema.Struct({
  name: Schema.Enum(TrafficName),
  count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: ReportLimit.TOTAL })),
  attribute: Attribute
})
export interface Traffic extends Schema.Schema.Type<typeof Traffic> {}

/** A defect that was not told yet, or of which nobody knows whether it was. */
export const KeptCrash = Schema.Struct({
  /** 32 hexadecimal digits. The same each time it is sent, so that Sentry can tell a second one from a new one. */
  id: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  epoch: Schema.Finite,
  /** Of the Find3r that failed, which need not be the one that tells. */
  version: Schema.String,
  /** The day on which it was last sent. */
  tried: Schema.NullOr(Schema.String),
  crash: Crash
})
export interface KeptCrash extends Schema.Schema.Type<typeof KeptCrash> {}

/** The counts and times of one run, or of the runs of one day. */
export const Batch = Schema.Struct({
  epoch: Schema.Finite,
  version: Schema.String,
  count: Schema.Array(Usage),
  time: Schema.Array(Timing)
})
export interface Batch extends Schema.Schema.Type<typeof Batch> {}

/** The totals of one run, or of the runs of one day. Each is as it will be told, so the disk holds nothing finer. */
export const TrafficBatch = Schema.Struct({
  epoch: Schema.Finite,
  version: Schema.String,
  count: Schema.Array(Traffic)
})
export interface TrafficBatch extends Schema.Schema.Type<typeof TrafficBatch> {}

export const Pending = Schema.Struct({
  crash: Schema.Array(KeptCrash),
  batch: Schema.Array(Batch),
  /** Apart from `batch`, since a version that knows none of its names would throw away the defects as well. */
  traffic: Schema.optionalKey(Schema.Array(TrafficBatch))
})
export interface Pending extends Schema.Schema.Type<typeof Pending> {}
export const PendingNothing: Pending = { crash: [], batch: [] }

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
  used: Schema.NullOr(Schema.String),
  /** The `ReportNotice` that a yes was said to. Versions that took no time wrote none. */
  notice: Schema.optionalKey(Schema.Int),
  /** When the notice about times was first seen. */
  seen: Schema.optionalKey(Schema.Finite),
  /** When the notice about traffic was first seen. */
  traffic: Schema.optionalKey(Schema.Finite),
  /** What waits to be told. In the same file as the answer, so that one write takes back both. */
  pending: Schema.optionalKey(Pending)
})
export interface ReportRecord extends Schema.Schema.Type<typeof ReportRecord> {}

export const ReportNothing: ReportRecord = { choice: null, shown: null, day: null, crash: [], used: null }

/** What sentry.io may refuse on its own. */
export const SignalKind = { CRASH: "error", USAGE: "trace_metric" } as const
export type SignalKind = ValueOf<typeof SignalKind>

/** What became of a letter. */
export const SignalOutcome = {
  DONE: "done",
  /** Sentry does not want it, and would not another time. */
  REFUSED: "refused",
  /** Not now. */
  LIMITED: "limited",
  /** It cannot have arrived. */
  OFFLINE: "offline",
  /** It may have arrived. */
  UNKNOWN: "unknown"
} as const
export type SignalOutcome = ValueOf<typeof SignalOutcome>

/** Who hears of each count. Nobody, unless `ReporterLayer` is there. */
export const CurrentCounter = Context.Reference<(name: UsageName, attribute: Attribute) => void>(
  "find3r/CurrentCounter",
  { defaultValue: () => () => {} }
)

/** Not one of Effect's own metrics: those would count whatever the user said, and carry attributes from elsewhere. */
export const Count = (name: UsageName, attribute: Attribute): Effect.Effect<void> =>
  Effect.map(CurrentCounter, (count) => count(name, attribute))

/** Who hears how long something took, in milliseconds. */
export const CurrentTimer = Context.Reference<(name: TimeName, attribute: Attribute, millis: number) => void>(
  "find3r/CurrentTimer",
  { defaultValue: () => () => {} }
)
export const Time = (name: TimeName, attribute: Attribute, millis: number): Effect.Effect<void> =>
  Effect.map(CurrentTimer, (time) => time(name, attribute, millis))

/** Adds up traffic. It holds no name of anything. */
export interface TrafficMeter {
  readonly request: (kind: TrafficRequest) => void
  readonly file: (direction: TrafficDirection, size: number) => void
}
export const CurrentTrafficMeter = Context.Reference<TrafficMeter>("find3r/CurrentTrafficMeter", {
  defaultValue: () => ({ request: () => {}, file: () => {} })
})
export const CountRequest = (kind: TrafficRequest): Effect.Effect<void> =>
  Effect.map(CurrentTrafficMeter, (meter) => meter.request(kind))
/** For a whole file that has arrived. */
export const CountFile = (direction: TrafficDirection, size: number): Effect.Effect<void> =>
  Effect.map(CurrentTrafficMeter, (meter) => meter.file(direction, size))

/** Milliseconds from some moment on. Setting the clock does not change it. */
export const Elapsed = Effect.map(Clock.currentTimeNanos, (nano) => Number(nano) / 1e6)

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
