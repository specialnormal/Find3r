import { expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Option, Redacted } from "effect"

import { AppHost, AppWarning, KeySourceName } from "@/shared/config/app.config"
import { version } from "package.json"

import { RuntimeConfig, type RuntimeSetting } from "../config/runtime.config"
import { VaultMemoryRepositoryLayer } from "../repository/vault.memory.repository"
import { StatusUsecase, StatusUsecaseLayer } from "./status.usecase"
import { VaultUsecaseLayer } from "./vault.usecase"

const status = (setting: RuntimeSetting) =>
  Effect.flatMap(StatusUsecase, (usecase) => usecase.get(undefined)).pipe(
    Effect.provide(
      StatusUsecaseLayer.pipe(
        Layer.provide([
          Layer.provide(VaultUsecaseLayer, VaultMemoryRepositoryLayer),
          Layer.succeed(RuntimeConfig, setting),
          DateTime.layerCurrentZoneNamed("Asia/Bangkok")
        ])
      )
    )
  )

it.effect("names the key source and warns about a web server without a password", () =>
  Effect.gen(function* () {
    expect(yield* status({ host: AppHost.WEB, password: Option.none() })).toEqual({
      version,
      host: AppHost.WEB,
      keySource: KeySourceName.DATA_FILE,
      warning: [AppWarning.KEY_BESIDE_DATA, AppWarning.NO_PASSWORD],
      timeZone: "Asia/Bangkok"
    })
    const secured = yield* status({ host: AppHost.WEB, password: Option.some(Redacted.make("a")) })
    const desktop = yield* status({ host: AppHost.DESKTOP, password: Option.none() })
    expect([secured.warning, desktop.warning]).toEqual([[AppWarning.KEY_BESIDE_DATA], [AppWarning.KEY_BESIDE_DATA]])
  })
)
