import { Context, Effect, Layer, Option } from "effect"

import { DataPath } from "@/shared/config/app.config"

import { Place, PlaceError } from "../adapter/place.adapter"
import { IsMoved, MovedText } from "./vault.repository"

/** Data directories as wholes, by absolute path. */
export interface PlaceRepositoryInterface {
  /** Whether Find3r has kept data here since version 0.4. */
  readonly isCurrent: (directory: string) => Effect.Effect<boolean>
  /** Whether any version has run here. A directory that only holds the mark of `mark` does not count. */
  readonly isUsed: (directory: string) => Effect.Effect<boolean>
  /** Whether what lies here came from a version before 0.4. */
  readonly isMoved: (directory: string) => Effect.Effect<boolean>
  readonly move: (from: string, to: string) => Effect.Effect<void, PlaceError>
  /**
   * Tells a version before 0.4 that the data went elsewhere, so that it stops rather than start empty. One that did start
   * before the mark was there is stopped too, unless it has remotes of its own here: those are somebody's.
   */
  readonly mark: (directory: string) => Effect.Effect<void, PlaceError>
  /** Keeps the directory out of a Git repository around it. */
  readonly hide: (directory: string) => Effect.Effect<void, PlaceError>
}

export class PlaceRepository extends Context.Service<PlaceRepository, PlaceRepositoryInterface>()(
  "find3r/PlaceRepository"
) {}

export const PlaceLayer = Layer.effect(
  PlaceRepository,
  Effect.map(Place, (place) =>
    PlaceRepository.of({
      isCurrent: (directory) => place.holds(directory, DataPath.STORE),
      // Every version makes it before anything else, and nobody deletes it.
      isUsed: (directory) => place.holds(directory, DataPath.LOCK),
      isMoved: (directory) => place.holds(directory, DataPath.VAULT),
      move: place.move,
      mark: Effect.fn("PlaceRepository.mark")(function* (directory) {
        const found = yield* place.read(directory, DataPath.VAULT)
        if (Option.exists(found, IsMoved)) return
        if (Option.isNone(found)) return yield* place.leave(directory, DataPath.VAULT, MovedText)
        // That version may still run, and it must not save a remote that nobody would see again.
        yield* place.hold(directory)
        if ((yield* place.list(directory, DataPath.REMOTE)).length > 0) {
          return yield* new PlaceError({ code: `An older version of Find3r keeps remotes in ${directory}` })
        }
        yield* place.put(directory, DataPath.VAULT, MovedText)
      }, Effect.scoped),
      hide: (directory) => place.leave(directory, DataPath.IGNORE, "*\n")
    })
  )
)
