import { Context, Effect, Layer, Stream } from "effect"

import { Fault } from "@/client/adapter/fault.adapter"
import { FinderClient } from "@/client/adapter/finder.adapter"
import { FaultLimit } from "@/client/config/page.config"
import type { PageFault } from "@/shared/dto/report.dto"

import { DefectToFault } from "./fault.mapper"

export interface FaultRepositoryInterface {
  readonly heard: Stream.Stream<PageFault>
  /** Never fails. A defect that the server cannot be told of is lost. */
  readonly tell: (fault: PageFault) => Effect.Effect<void>
}

export class FaultRepository extends Context.Service<FaultRepository, FaultRepositoryInterface>()(
  "find3r/FaultRepository"
) {}

/**
 * Opens a socket of its own for each defect. The window's is no use: a defect of ours takes down the window, and its
 * socket with it, before anything could be told.
 */
export const FaultRepositoryFrom = (socket: Layer.Layer<FinderClient>) =>
  Layer.effect(
    FaultRepository,
    Effect.map(Fault, (fault) =>
      FaultRepository.of({
        heard: Stream.flatMap(fault.heard, (defect) => {
          const found = DefectToFault(defect, fault)
          return found ? Stream.succeed(found) : Stream.empty
        }),
        tell: (one) =>
          FinderClient.pipe(
            Effect.flatMap((client) => client.ReportPage(one)),
            // Not the window's own socket, which the same layer may have made.
            Effect.provide(socket, { local: true }),
            Effect.timeout(FaultLimit.TELL),
            Effect.ignoreCause
          )
      })
    )
  )
