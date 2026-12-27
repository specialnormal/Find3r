import { Context, type Option, type Redacted } from "effect"

import type { AppHost } from "@/shared/config/app.config"

export interface RuntimeSetting {
  readonly host: AppHost
  readonly pageBuild?: string | undefined
  /** The operator password after reading its file. None is legal only on loopback, and always on the Mac. */
  readonly password: Option.Option<Redacted.Redacted<string>>
}

/** Facts only the entrypoint knows. It provides this with `Layer.succeed`. */
export class RuntimeConfig extends Context.Service<RuntimeConfig, RuntimeSetting>()("find3r/RuntimeConfig") {}
