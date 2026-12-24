import { Context, Schema, type Effect, type Option, type Scope } from "effect"

export class PlaceError extends Schema.TaggedError<PlaceError>()("PlaceError", {
  /** The system's code, such as `EXDEV`. */
  code: Schema.String
}) {}

/** Whole data directories, by absolute path. What is in the one in use belongs to `File`, once its lock is held. */
export interface PlaceInterface {
  /** Whether the directory holds a file of this name. What cannot be looked at counts as absent. */
  readonly holds: (directory: string, name: string) => Effect.Effect<boolean>
  /** Renames a directory, and makes the folders above its new name. Replaces nothing but an empty one. */
  readonly move: (from: string, to: string) => Effect.Effect<void, PlaceError>
  /** Puts a private file there and makes the folder if need be. A file of that name stays as it is. */
  readonly leave: (directory: string, name: string, content: string) => Effect.Effect<void, PlaceError>
  /** The same, in place of any file of that name. */
  readonly put: (directory: string, name: string, content: string) => Effect.Effect<void, PlaceError>
  readonly read: (directory: string, name: string) => Effect.Effect<Option.Option<string>, PlaceError>
  /** The files in a folder of the directory. Empty when there is no such folder. */
  /** Keeps every version of Find3r out of the directory. Fails at once when one runs there. */
  readonly hold: (directory: string) => Effect.Effect<void, PlaceError, Scope.Scope>
  readonly list: (directory: string, folder: string) => Effect.Effect<ReadonlyArray<string>, PlaceError>
}

export class Place extends Context.Service<Place, PlaceInterface>()("find3r/Place") {}
