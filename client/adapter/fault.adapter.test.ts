import { afterEach, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect"
import { vi } from "vitest"

import { Fault, FaultLayer, FaultLoggerLayer } from "./fault.adapter"

afterEach(() => vi.unstubAllGlobals())

/** A browser as far as this needs one. */
const browser = () => {
  const page = new EventTarget()
  vi.stubGlobal("addEventListener", page.addEventListener.bind(page))
  vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page))
  return (type: string, field: object) => page.dispatchEvent(Object.assign(new Event(type), field))
}

it.effect("hears what nobody caught, and what was logged as a defect, until the page is left", () =>
  Effect.gen(function* () {
    const fire = browser()
    const scope = yield* Scope.make()
    const context = yield* Layer.buildWithScope(FaultLoggerLayer.pipe(Layer.provideMerge(FaultLayer)), scope)
    const got: Array<unknown> = []
    const listening = yield* Fault.pipe(
      Effect.flatMap(({ heard }) => Stream.runForEach(heard, (defect) => Effect.sync(() => got.push(defect)))),
      Effect.provide(context),
      Effect.forkChild({ startImmediately: true })
    )
    fire("error", { error: "thrown" })
    fire("unhandledrejection", { reason: "rejected" })
    yield* Effect.logError("Failure in view", Cause.combine(Cause.fail("expected"), Cause.die("drawn"))).pipe(
      Effect.provide(context)
    )
    yield* Effect.logError("only words").pipe(Effect.provide(context))
    yield* Effect.yieldNow
    expect(got).toEqual(["thrown", "rejected", "drawn"])

    yield* Scope.close(scope, Exit.void)
    fire("error", { error: "later" })
    yield* Effect.yieldNow
    expect(got).toHaveLength(3)
    yield* Fiber.interrupt(listening)
  })
)
