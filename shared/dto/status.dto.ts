import { Schema } from "effect"

import { AppHost, AppWarning, KeySourceName } from "@/shared/config/app.config"

export const AppStatus = Schema.Struct({
  version: Schema.String,
  host: Schema.Enum(AppHost),
  /** Where the master key comes from. The key and its fingerprint are never sent. */
  keySource: Schema.Enum(KeySourceName),
  warning: Schema.Array(Schema.Enum(AppWarning)),
  /** The one zone every label uses. */
  timeZone: Schema.String
})
export interface AppStatus extends Schema.Schema.Type<typeof AppStatus> {}
