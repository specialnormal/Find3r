import { Effect, Layer, Stream } from "effect"

import { FaultLimit } from "@/client/config/page.config"
import { FaultRepository } from "@/client/repository/fault.repository"

/**
 * Tells the server of defects of the page. It stands beside the app and not in it, so that it is still there when the
 * app is not. The server alone knows whether the user wants that. A defect in a loop is told once.
 */
export const WatchFaultLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { heard, tell } = yield* FaultRepository
    const told = new Set<string>()
    yield* heard.pipe(
      Stream.filter((fault) => {
        const mark = JSON.stringify(fault)
        if (told.has(mark)) return false
        told.add(mark)
        return true
      }),
      Stream.take(FaultLimit.WINDOW),
      // None waits for another: one from while reports were off must not arrive after they were turned on.
      Stream.mapEffect(tell, { concurrency: FaultLimit.WINDOW }),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true })
    )
  })
)
