import { Context, Schema, type Effect } from "effect"

export class PlaceError extends Schema.TaggedError<PlaceError>()("PlaceError", {
  /** The system's code, such as `EXDEV`. */
  code: Schema.String
}) {}

/** Whole data directories, by absolute path. What is in one belongs to `File`, once its lock is held. */
export interface PlaceInterface {
  /** Whether the directory holds a file of this name. What cannot be looked at counts as absent. */
  readonly holds: (directory: string, name: string) => Effect.Effect<boolean>
  /** Renames a directory, and makes the folders above its new name. Replaces nothing but an empty one. */
  readonly move: (from: string, to: string) => Effect.Effect<void, PlaceError>
  /** Puts a private file there and makes the folder if need be. A file of that name stays as it is. */
  readonly leave: (directory: string, name: string, content: string) => Effect.Effect<void, PlaceError>
}

export class Place extends Context.Service<Place, PlaceInterface>()("find3r/Place") {}
