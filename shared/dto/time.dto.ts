import { Schema } from "effect"

/** One instant. The server formats `label` in its single time zone, so every client shows the same text. */
export const Moment = Schema.Struct({
  /** Milliseconds since the Unix epoch, for sorting only. */
  epoch: Schema.Int,
  label: Schema.String
})
export interface Moment extends Schema.Schema.Type<typeof Moment> {}
