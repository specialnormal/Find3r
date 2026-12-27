import { Schema } from "effect"

import { AppHost, AppWarning, KeySourceName } from "@/shared/config/app.config"

/** What is kept of folders and previews. Null when there is no cache. */
export const CacheStat = Schema.Struct({ size: Schema.NullOr(Schema.Finite) })
export interface CacheStat extends Schema.Schema.Type<typeof CacheStat> {}

export const PageIdentity = Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/))

export const PageVersion = Schema.Struct({
  version: Schema.String,
  pageBuild: Schema.optionalKey(PageIdentity)
})

export const AppStatus = Schema.Struct({
  ...PageVersion.fields,
  host: Schema.Enum(AppHost),
  /** Where the master key comes from. The key and its fingerprint are never sent. */
  keySource: Schema.Enum(KeySourceName),
  warning: Schema.Array(Schema.Enum(AppWarning)),
  /** The one zone every label uses. */
  timeZone: Schema.String
})
export interface AppStatus extends Schema.Schema.Type<typeof AppStatus> {}
