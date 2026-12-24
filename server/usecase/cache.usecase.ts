import { Context, Effect, Layer, Option } from "effect"

import type { Call } from "../entity/call.entity"
import { CacheRepository } from "../repository/cache.repository"

/** What Settings shows of the copies, and its only button for them. */
export interface CacheUsecaseInterface {
  readonly stat: Call<"CacheStat">
  readonly clear: Call<"CacheClear">
}

export class CacheUsecase extends Context.Service<CacheUsecase, CacheUsecaseInterface>()("find3r/CacheUsecase") {}

export const CacheUsecaseLayer = Layer.effect(
  CacheUsecase,
  Effect.map(CacheRepository, (cache) => {
    const stat = Effect.map(cache.size, (size) => ({ size: Option.getOrNull(size) }))
    return CacheUsecase.of({
      stat: () => stat,
      // After a failure there is no cache, so the size is null and nobody is told that it is empty.
      clear: () => Effect.flatMap(cache.renew, (isNew) => (isNew ? stat : Effect.succeed({ size: null })))
    })
  })
)
