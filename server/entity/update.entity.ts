import { Schema } from "effect"

/** What is remembered between two starts. */
export const UpdateRecord = Schema.Struct({
  automatic: Schema.NullOr(Schema.Boolean),
  /** The last time anybody was asked, whether they answered or not. */
  asked: Schema.NullOr(Schema.Finite),
  /** The last answer: the newest version, and whether it has a package for this computer. */
  found: Schema.NullOr(Schema.Struct({ epoch: Schema.Finite, version: Schema.String, ready: Schema.Boolean }))
})
export interface UpdateRecord extends Schema.Schema.Type<typeof UpdateRecord> {}

export const UpdateNothing: UpdateRecord = { automatic: null, asked: null, found: null }
