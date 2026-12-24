import { Context, Effect, Layer } from "effect"

import { DataPath } from "@/shared/config/app.config"

import { Place, type PlaceError } from "../adapter/place.adapter"
import { MovedText } from "./vault.repository"

/** Data directories as wholes, by absolute path. */
export interface PlaceRepositoryInterface {
  /** Whether Find3r has kept data here since version 0.4. */
  readonly isCurrent: (directory: string) => Effect.Effect<boolean>
  /** Whether any version has run here. A directory that only holds the mark of `mark` does not count. */
  readonly isUsed: (directory: string) => Effect.Effect<boolean>
  /** Whether what lies here came from a version before 0.4. */
  readonly isMoved: (directory: string) => Effect.Effect<boolean>
  readonly move: (from: string, to: string) => Effect.Effect<void, PlaceError>
  /** Tells a version before 0.4 that the data went elsewhere, so that it stops rather than start empty. */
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
      mark: (directory) => place.leave(directory, DataPath.VAULT, MovedText),
      hide: (directory) => place.leave(directory, DataPath.IGNORE, "*\n")
    })
  )
)
