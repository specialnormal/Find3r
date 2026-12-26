import { Option, Schema } from "effect"

import { ReportNothing, ReportRecord } from "../entity/report.entity"

export const ReportText = Schema.fromJsonString(ReportRecord, { space: 2 })

/** Somebody may have said no in a text that can no longer be read, so it counts as a no. */
export const ReportUnreadable: ReportRecord = { ...ReportNothing, choice: false }

export const TextToReport = (text: string): ReportRecord =>
  Option.getOrElse(Schema.decodeOption(ReportText)(text), () => ReportUnreadable)
