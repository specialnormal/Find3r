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

export interface DiskSaveInput {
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
}

/** The user's own files, on the Mac only. */
export interface DiskAccess {
  /** The file, or the folder and everything below it, parents first. Symlinks are not followed or returned. */
  readonly walk: (path: string) => Stream.Stream<DiskFile, DiskError>
  /** None of the bytes are trustworthy until the stream ends: it then fails with `changed` if the file moved. */
  readonly read: (
    file: DiskFile,
    range: { readonly start: number; readonly end: number }
  ) => Stream.Stream<Uint8Array, DiskError>
  /** Which of these names below `directory` exist, compared as this disk compares them. */
  readonly exist: (directory: string, name: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<DiskFile>, DiskError>
  /** Names this disk would treat as one file, by case or Unicode form. Each group has two or more. */
  readonly collide: (name: ReadonlyArray<string>) => ReadonlyArray<ReadonlyArray<string>>
  /** Writes a sibling temporary file, checks the count, fsyncs, then renames. A failure leaves no partial file. */
  readonly save: <E, R>(
    input: DiskSaveInput,
    body: Stream.Stream<Uint8Array, E, R>
  ) => Effect.Effect<DiskFile, DiskError | E, R>
  readonly makeFolder: (directory: string, name: string) => Effect.Effect<void, DiskError>
  /** A private folder that is deleted with the scope. */
  readonly temporary: Effect.Effect<string, DiskError, Scope.Scope>
}
