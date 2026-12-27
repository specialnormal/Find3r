import { Option, Schema } from "effect"

import { Pending, ReportNothing, ReportRecord } from "../entity/report.entity"

export const ReportText = Schema.fromJsonString(ReportRecord, { space: 2 })

/** What waits is read apart, for damage to it says nothing about the answer. */
const Written = Schema.fromJsonString(
  Schema.Struct({ ...ReportRecord.fields, pending: Schema.optionalKey(Schema.Unknown) })
)

/** Somebody may have said no in a text that can no longer be read, so it counts as a no. */
export const ReportUnreadable: ReportRecord = { ...ReportNothing, choice: false }

export const TextToReport = (text: string): ReportRecord =>
  Option.match(Schema.decodeOption(Written)(text), {
    onNone: () => ReportUnreadable,
    onSome: ({ pending, ...record }) =>
      Option.match(Schema.decodeUnknownOption(Pending)(pending), {
        onNone: () => record,
        onSome: (found) => ({ ...record, pending: found })
      })
  })
