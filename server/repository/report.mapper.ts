import { Option, Schema } from "effect"

import { Pending, ReportNothing, ReportRecord, TrafficBatch } from "../entity/report.entity"

export const ReportText = Schema.fromJsonString(ReportRecord, { space: 2 })

/** What waits is read apart, for damage to it says nothing about the answer. */
const Written = Schema.fromJsonString(
  Schema.Struct({ ...ReportRecord.fields, pending: Schema.optionalKey(Schema.Unknown) })
)

/** Its traffic is read apart again, and damage to it says nothing about the rest. */
const WrittenPending = Schema.Struct({ ...Pending.fields, traffic: Schema.optionalKey(Schema.Unknown) })

const toPending = (written: unknown): Option.Option<Pending> =>
  Option.map(Schema.decodeUnknownOption(WrittenPending)(written), ({ traffic, ...pending }) =>
    Option.match(Schema.decodeUnknownOption(Schema.Array(TrafficBatch))(traffic), {
      onNone: () => pending,
      onSome: (found) => ({ ...pending, traffic: found })
    })
  )

/** Somebody may have said no in a text that can no longer be read, so it counts as a no. */
export const ReportUnreadable: ReportRecord = { ...ReportNothing, choice: false }

export const TextToReport = (text: string): ReportRecord =>
  Option.match(Schema.decodeOption(Written)(text), {
    onNone: () => ReportUnreadable,
    onSome: ({ pending, ...record }) =>
      Option.match(toPending(pending), {
        onNone: () => record,
        onSome: (found) => ({ ...record, pending: found })
      })
  })
