import { Context, DateTime, Effect, Layer, Option } from "effect"

import { AppHost, AppWarning } from "@/shared/config/app.config"
import { version } from "package.json"

import { RuntimeConfig } from "../config/runtime.config"
import type { Call } from "../entity/call.entity"
import { VaultUsecase } from "./vault.usecase"

export interface StatusUsecaseInterface {
  readonly get: Call<"AppStatus">
}

export class StatusUsecase extends Context.Service<StatusUsecase, StatusUsecaseInterface>()("find3r/StatusUsecase") {}

/** Unlocks the vault while it is built, because `AppStatus` cannot fail. */
export const StatusUsecaseLayer = Layer.effect(
  StatusUsecase,
  Effect.gen(function* () {
    const { host, password } = yield* RuntimeConfig
    const { source, warning } = yield* (yield* VaultUsecase).unlock
    const zone = yield* DateTime.CurrentTimeZone
    const open = host === AppHost.WEB && Option.isNone(password)
    const status = {
      version,
      host,
      keySource: source,
      warning: open ? [...warning, AppWarning.NO_PASSWORD] : warning,
      timeZone: DateTime.zoneToString(zone)
    }
    return StatusUsecase.of({ get: () => Effect.succeed(status) })
  })
)
