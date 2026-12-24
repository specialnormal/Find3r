import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { Store, StoreReason } from "./store.adapter"
import { StoreMemory, StoreMemoryLayer } from "./store.memory.adapter"
import { StoreSuite } from "./store.suite.adapter"

StoreSuite("memory", StoreMemoryLayer)

it.effect("can refuse a change and keeps what it had", () =>
  Effect.gen(function* () {
    const [store, memory] = [yield* Store, yield* StoreMemory]
    yield* memory.plant({ id: "a", sealed: "1" })
    yield* memory.failAfter(0)
    const failed = yield* Effect.flip(store.remove("a"))
    expect(failed.reason).toBe(StoreReason.WRITE)
    expect(failed.message).toBe(failed.detail)
    expect(yield* memory.content).toEqual({ a: "1" })
  }).pipe(Effect.provide(StoreMemoryLayer))
)
