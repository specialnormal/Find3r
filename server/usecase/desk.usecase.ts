import { Context, Effect, Layer, Option, Semaphore } from "effect"

import { LookDefault } from "@/shared/config/look.config"

import type { Call } from "../entity/call.entity"
import { DeskRepository } from "../repository/desk.repository"

/** The Mac window's place and look. The web app keeps its own in the browser. */
export interface DeskUsecaseInterface {
  readonly recall: Call<"DeskRecall">
  readonly save: Call<"DeskSave">
}

export class DeskUsecase extends Context.Service<DeskUsecase, DeskUsecaseInterface>()("find3r/DeskUsecase") {}

export const DeskUsecaseLayer = Layer.effect(
  DeskUsecase,
  Effect.gen(function* () {
    const desk = yield* DeskRepository
    /** Two saves in flight end in the order they were asked for. */
    const gate = yield* Semaphore.make(1)
    return DeskUsecase.of({
      recall: () =>
        desk.recall.pipe(
          // A window must open even if its memory is gone.
          Effect.tapError(({ detail }) => Effect.logWarning(`The last window cannot be read: ${detail}`)),
          Effect.orElseSucceed(() => Option.none()),
          Effect.map(Option.getOrElse(() => ({ place: null, look: LookDefault })))
        ),
      save: (next) => gate.withPermit(desk.save(next))
    })
  })
)
