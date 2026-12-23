import { expect, it } from "@effect/vitest"
import { DateTime, Effect, Fiber, Layer } from "effect"

import { BucketName, ObjectKey } from "@/shared/dto/key.dto"

import { JobMemoryFrom } from "../repository/job.memory.repository"
import { JobRegistry, JobRegistryLayer } from "./registry.usecase"

const world = JobRegistryLayer.pipe(
  Layer.provide([JobMemoryFrom(new Map()), DateTime.layerCurrentZoneNamed("Asia/Bangkok")])
)
const at = (key: string) => ({ bucket: BucketName.make("photo"), key: ObjectKey.make(key) })

it.effect("changes that rely on the same objects take turns, in whatever order they name them", () =>
  Effect.gen(function* () {
    const { alone } = yield* JobRegistry
    const busy = new Set<string>()
    const work = (...key: ReadonlyArray<string>) =>
      alone(
        key.map(at),
        Effect.gen(function* () {
          for (const name of new Set(key)) {
            expect(busy.has(name)).toBe(false)
            busy.add(name)
          }
          yield* Effect.repeat(Effect.yieldNow, { times: 5 })
          for (const name of key) busy.delete(name)
        })
      )
    const all = yield* Effect.forEach(
      [["a"], ["a", "b"], ["b", "a"], ["b", "c"], ["c", "a"], ["a", "a"], ["b"]],
      (key) => Effect.forkChild(work(...key))
    )
    yield* Effect.repeat(Effect.yieldNow, { times: 200 })
    expect(all.filter((fiber) => fiber.pollUnsafe() === undefined)).toEqual([])
    yield* Effect.forEach(all, (fiber) => Fiber.join(fiber))
  }).pipe(Effect.provide(world))
)
