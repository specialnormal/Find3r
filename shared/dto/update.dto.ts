import { Schema } from "effect"

import { UpdateState } from "@/shared/config/update.config"

import { Moment } from "./time.dto"

export const Update = Schema.Struct({
  /** False when `FIND3R_UPDATE_CHECK` turns it off. Then nobody is asked and nothing is offered. */
  enabled: Schema.Boolean,
  /** Whether to look once a day. Null until the user has said. */
  automatic: Schema.NullOr(Schema.Boolean),
  /** Null before the first look. */
  state: Schema.NullOr(Schema.Enum(UpdateState)),
  /** The version that is available. */
  latest: Schema.NullOr(Schema.String),
  /** The last look that got an answer. */
  checked: Schema.NullOr(Moment)
})
export interface Update extends Schema.Schema.Type<typeof Update> {}
