import { Context, Effect, Layer, Logger, PubSub, Stream } from "effect"

import { FaultLimit, PageBuild } from "@/client/config/page.config"

export interface FaultInterface {
  readonly build: string
  /** The address of the bundle, as it stands in a stack. */
  readonly script: string
  readonly note: (defect: unknown) => void
  /** Every defect of the page from now on. One that nobody listens for is forgotten. */
  readonly heard: Stream.Stream<unknown>
}

/** What goes wrong in the page itself. */
export class Fault extends Context.Service<Fault, FaultInterface>()("find3r/Fault") {}

export const FaultFrom = ({ build, script }: Pick<FaultInterface, "build" | "script">) =>
  Layer.effect(
    Fault,
    Effect.map(PubSub.sliding<unknown>(FaultLimit.WAIT), (heard) =>
      Fault.of({
        build,
        script,
        note: (defect) => void PubSub.publishUnsafe(heard, defect),
        heard: Stream.fromPubSub(heard)
      })
    )
  )

/** What the browser says nobody caught. */
const listen = Layer.effectDiscard(
  Effect.gen(function* () {
    const { note } = yield* Fault
    const onError = (event: ErrorEvent) => note(event.error)
    const onRejection = (event: PromiseRejectionEvent) => note(event.reason)
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        globalThis.addEventListener("error", onError)
        globalThis.addEventListener("unhandledrejection", onRejection)
      }),
      () =>
        Effect.sync(() => {
          globalThis.removeEventListener("error", onError)
          globalThis.removeEventListener("unhandledrejection", onRejection)
        })
    )
  })
)

/** effect/ui catches what a component throws and only logs it. An expected failure is no defect. */
export const FaultLoggerLayer = Layer.unwrap(
  Effect.map(Fault, ({ note }) =>
    Logger.layer(
      [
        Logger.make(({ cause }) => {
          for (const reason of cause.reasons) if (reason._tag === "Die") note(reason.defect)
        })
      ],
      { mergeWithExisting: true }
    )
  )
)

export const FaultLayer = listen.pipe(
  Layer.provideMerge(Layer.suspend(() => FaultFrom({ build: PageBuild, script: import.meta.url })))
)
