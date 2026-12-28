import { Option, Predicate, Schema } from "effect"

import { CrashName, ReportLimit, ReportNoticeUnsaid, ReportState } from "@/shared/config/report.config"

/** Error reports, usage counts, timings and transfer totals, which go to the developer of Find3r. */
export const Report = Schema.Struct({
  state: Schema.Enum(ReportState),
  /** The user has not said anything yet, so the notice has to stay visible. */
  notice: Schema.Boolean
})
export interface Report extends Schema.Schema.Type<typeof Report> {}

/** The `ReportNotice` whose words the app shows. One of a later version is no error. */
const Notice = Schema.Int.check(Schema.isGreaterThan(0))
/** Who asks. An app from before this was asked sends nothing at all. */
export const ReportReader = Schema.Union([Schema.Struct({ notice: Notice }), Schema.Void])
export type ReportReader = Schema.Schema.Type<typeof ReportReader>
export const ReportChoice = Schema.Struct({ enabled: Schema.Boolean, notice: Schema.optionalKey(Notice) })
export interface ReportChoice extends Schema.Schema.Type<typeof ReportChoice> {}

/** What the user of that app has read. A tab may be older than its server, and nobody agrees to what it does not say. */
export const NoticeOf = (reader: { readonly notice?: number } | void): number => reader?.notice ?? ReportNoticeUnsaid

const isName = Schema.is(Schema.Enum(CrashName))

/** What a defect may be called. Reading it may run code of whoever made it, which may fail again. */
export const CrashNameOf = (defect: unknown): CrashName =>
  Option.getOrElse(
    Option.liftThrowable(() =>
      [
        Predicate.hasProperty(defect, "_tag") ? defect._tag : undefined,
        Predicate.hasProperty(defect, "name") ? defect.name : undefined
      ].find(isName)
    )(),
    () => undefined
  ) ?? CrashName.ERROR

const Position = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: ReportLimit.POSITION }))
const Spot = Schema.Struct({ line: Position, column: Position })

/** A defect of the page. Numbers and a name from our list, because whoever is signed in can send this. */
export const PageFault = Schema.Struct({
  /** Of which bundle the places are. */
  build: Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/)),
  type: Schema.Enum(CrashName),
  /** In the bundle, the innermost first. */
  place: Schema.Array(Spot).check(Schema.isMinLength(1), Schema.isMaxLength(ReportLimit.FRAME))
})
export interface PageFault extends Schema.Schema.Type<typeof PageFault> {}

/** A panic of the desktop window. Its message stays there. */
export const WindowFault = Schema.Struct({
  place: Schema.NullOr(
    Schema.Struct({ path: Schema.String.check(Schema.isMaxLength(ReportLimit.PATH)), ...Spot.fields })
  )
})
export interface WindowFault extends Schema.Schema.Type<typeof WindowFault> {}
