import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { BucketName } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { CacheMemoryRepositoryLayer } from "../repository/cache.memory.repository"
import { CacheRepository } from "../repository/cache.repository"
import { CacheUsecase, CacheUsecaseLayer } from "./cache.usecase"

const owner = {
  remoteId: RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"),
  endpoint: "https://a.test",
  scope: "s"
}

it.effect("tells what is kept, and clears it", () =>
  Effect.gen(function* () {
    const [cache, usecase] = [yield* CacheRepository, yield* CacheUsecase]
    yield* cache.bucket.save(owner, [], { bucket: [{ name: BucketName.make("photo"), epoch: null }] })
    expect(yield* usecase.stat(undefined)).toEqual({ size: 1 })
    expect(yield* usecase.clear(undefined)).toEqual({ size: 0 })
  }).pipe(Effect.provide(CacheUsecaseLayer.pipe(Layer.provideMerge(CacheMemoryRepositoryLayer))))
)

it.effect("never calls a cache empty that could not be cleared", () =>
  Effect.gen(function* () {
    expect(yield* (yield* CacheUsecase).clear(undefined)).toEqual({ size: null })
  }).pipe(
    Effect.provide(
      CacheUsecaseLayer.pipe(
        Layer.provide(
          Layer.effect(
            CacheRepository,
            Effect.map(CacheRepository, (cache) =>
              CacheRepository.of({ ...cache, renew: Effect.succeed(false), size: Effect.succeedSome(7) })
            )
          ).pipe(Layer.provide(CacheMemoryRepositoryLayer))
        )
      )
    )
  )
)
