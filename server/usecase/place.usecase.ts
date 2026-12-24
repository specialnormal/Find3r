import { Context, Effect, Layer } from "effect"

import { PlaceRepository } from "../repository/place.repository"

export interface PlaceUsecaseInterface {
  /**
   * The directory to run in when nobody named one: `current`, after the data of an older version has moved there from
   * `former`. `upgrade` must bring that directory up to date while it holds its lock, and let go of it. It runs first,
   * so that a refusal changes nothing, and so that the directory works wherever it ends up. When it cannot be moved it
   * is used where it is, and the next start tries again.
   */
  readonly settle: <E, R>(
    current: string,
    former: string,
    upgrade: (directory: string) => Effect.Effect<void, E, R>
  ) => Effect.Effect<string, E, R>
}

export class PlaceUsecase extends Context.Service<PlaceUsecase, PlaceUsecaseInterface>()("find3r/PlaceUsecase") {}

export const PlaceUsecaseLayer = Layer.effect(
  PlaceUsecase,
  Effect.gen(function* () {
    const place = yield* PlaceRepository
    /** Neither the mark nor the hiding is worth a start that fails. */
    const attempt = (work: ReturnType<typeof place.hide>) =>
      Effect.catch(work, ({ code }) => Effect.logWarning(`A file could not be left in the data directory: ${code}`))
    return PlaceUsecase.of({
      settle: Effect.fn("Place.settle")(function* (current, former, upgrade) {
        if (!(yield* place.isCurrent(current)) && (yield* place.isUsed(former))) {
          yield* upgrade(former)
          const moved = yield* place.move(former, current).pipe(
            Effect.as(true),
            Effect.catch(({ code }) =>
              Effect.as(Effect.logWarning(`The data stays where it was, since it could not be moved: ${code}`), false)
            )
          )
          if (!moved) return former
        }
        // At every start, since the last one may have ended between the move and the mark.
        if (yield* place.isMoved(current)) yield* attempt(place.mark(former))
        yield* attempt(place.hide(current))
        return current
      })
    })
  })
)
