import { Schema, type Effect, type Scope, type Stream } from "effect"

export const DiskReason = {
  NOT_FOUND: "not-found",
  EXISTS: "exists",
  /** `..`, NUL, an absolute child name or a symlink that leaves the chosen folder. */
  UNSAFE: "unsafe",
  /** The file's size or modification time moved while it was being read. */
  CHANGED: "changed",
  /** The written byte count is not the expected one. */
  BYTE_COUNT: "byte-count",
  DENIED: "denied",
  FULL: "full",
  IO: "io"
} as const
export type DiskReason = (typeof DiskReason)[keyof typeof DiskReason]

export class DiskError extends Schema.TaggedError<DiskError>()("DiskError", {
  reason: Schema.Enum(DiskReason),
  path: Schema.String,
  detail: Schema.String
}) {}

export interface DiskFile {
  /** Absolute path. */
  readonly path: string
  /** Path below the walked root's parent, with `/` separators, so a dropped folder keeps its own name. */
  readonly name: string
  readonly folder: boolean
  readonly size: number
  readonly modifiedEpoch: number
}

/** What tells one version of a file from the next. */
export type DiskVersion = Pick<DiskFile, "size" | "modifiedEpoch">

export interface DiskSaveInput extends DiskShare {
  /** The folder the user chose. */
  readonly directory: string
  /** Destination below `directory`, with `/` separators. Missing folders are created. */
  readonly name: string
  /** Bytes that must arrive. */
  readonly size: number
  /**
   * The file that may be replaced. It is looked at again right before the rename, and any other file or folder with
   * this name fails with `exists`. Null replaces nothing.
   */
  readonly replace: DiskVersion | null
  /** Marks it as a file from elsewhere on a system that knows such a mark, before `modifiedEpoch` is read. */
  readonly foreign?: boolean
}

export interface DiskMoveInput {
  readonly directory: string
  readonly name: string
  /** Nobody may write the file from the moment it has its new name, so that an editor says so instead of saving. */
  readonly locked?: boolean
}

/** Who may use what is made. */
export interface DiskShare {
  /** Nobody but the user, from the first byte on. Otherwise it is as the user's settings say. */
  readonly private?: boolean
}

/** Begins the name of every file that is not whole yet. */
export const PartialPrefix = ".find3r-tmp-"

/** One disjoint byte range to write into a file via `saveRange`. */
export interface DiskRangePart<E, R> {
  readonly start: number
  readonly end: number
  readonly body: Effect.Effect<Stream.Stream<Uint8Array, E, R>, E, R | Scope.Scope>
}

/** The user's own files, for the desktop app only. */
export interface DiskAccess {
  /** The file, or the folder and everything below it, parents first. Symlinks are not followed or returned. */
  readonly walk: (path: string) => Stream.Stream<DiskFile, DiskError>
  /**
   * What is directly in this folder, by its name there, and nothing below. A symlink is listed as the file it is, not
   * as what it leads to, and a folder must not be one.
   */
  readonly child: (path: string) => Effect.Effect<ReadonlyArray<DiskFile>, DiskError>
  /**
   * None of the bytes are trustworthy until the stream ends: it then fails with `changed` if the file moved.
   * When `into` can hold the entire range, the bytes may be read directly into it and yielded as a view.
   */
  readonly read: (
    file: DiskFile,
    range: { readonly start: number; readonly end: number },
    into?: Uint8Array
  ) => Stream.Stream<Uint8Array, DiskError>
  /** Which of these names below `directory` exist, compared as this disk compares them. */
  readonly exist: (directory: string, name: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<DiskFile>, DiskError>
  /**
   * The nearest name that this disk can hold, for a name below a folder with `/` separators. Fitting twice changes
   * nothing more. Two names may become one, so ask `collide` afterwards.
   */
  readonly fit: (name: string) => string
  /** Names this disk would treat as one file, by case or Unicode form. Each group has two or more. */
  readonly collide: (name: ReadonlyArray<string>) => ReadonlyArray<ReadonlyArray<string>>
  /** Writes a sibling temporary file, checks the count, fsyncs, then renames. A failure leaves no partial file. */
  readonly save: <E, R>(
    input: DiskSaveInput,
    body: Stream.Stream<Uint8Array, E, R>
  ) => Effect.Effect<DiskFile, DiskError | E, R>
  /**
   * Writes disjoint byte ranges to a sibling temporary file in parallel, checks every range's count, fsyncs, then
   * renames. A failure leaves no partial file.
   */
  readonly saveRange: <E, R>(
    input: DiskSaveInput,
    range: ReadonlyArray<DiskRangePart<E, R>>,
    concurrency: number
  ) => Effect.Effect<DiskFile, DiskError | E, R>
  /** With `private`, folders on the way that exist already are closed to others too. */
  readonly makeFolder: (directory: string, name: string, share?: DiskShare) => Effect.Effect<void, DiskError>
  /** The same text for the same content only. Fails with `changed` unless the file is as described. */
  readonly digest: (file: DiskFile) => Effect.Effect<string, DiskError>
  /**
   * Gives a file or a folder another place, where the user may change it and nobody else may do anything. Never
   * replaces anything: a taken name fails with `exists`.
   */
  readonly move: (file: DiskFile, input: DiskMoveInput) => Effect.Effect<void, DiskError>
  /**
   * Deletes a file that is still as described, and otherwise fails with `changed`. A folder must be empty, or it fails
   * with `exists`. Succeeds for what is gone.
   */
  readonly remove: (file: DiskFile) => Effect.Effect<void, DiskError>
  /** Bytes that this user may still write to the disk that holds this path. */
  readonly free: (path: string) => Effect.Effect<number, DiskError>
  /** A private folder that is deleted with the scope. */
  readonly temporary: Effect.Effect<string, DiskError, Scope.Scope>
}
