import { Schema } from "effect"

import { ReportState } from "@/shared/config/report.config"

/** Error reports and usage counts, which go to the developer of Find3r. */
export const Report = Schema.Struct({
  state: Schema.Enum(ReportState),
  /** The user has not said anything yet, so the notice has to stay visible. */
  notice: Schema.Boolean
})
export interface Report extends Schema.Schema.Type<typeof Report> {}
