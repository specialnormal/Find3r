import { Context, Schema, type Effect, type Option, type Scope } from "effect"

export const FileReason = {
  READ: "read",
  WRITE: "write",
  /** `create` found an existing file. */
  EXISTS: "exists",
  /** Another process holds the data directory. */
  LOCKED: "locked",
  /** The name leaves the data directory. */
  NAME: "name"
} as const

export class FileError extends Schema.TaggedError<FileError>()("FileError", {
  reason: Schema.Enum(FileReason),
  /** Relative to the data directory. */
  name: Schema.String,
  detail: Schema.String
}) {
  /** What a log shows, since a data directory in use ends the start before anything can map it. */
  override get message() {
    return this.detail
  }
}

/**
 * Small private files below the data directory. Names are relative, such as `remote/<id>.json`; absolute names
 * and `..` fail with `name`. Everything is private, see `privacy.adapter.ts`. A write that returned survives a power cut.
 */
export interface FileInterface {
  /**
   * Holds the data directory for this process until the scope closes. Fails with `locked` at once while another works
   * with it, and waits a moment for one that is about to end.
   */
  readonly lock: Effect.Effect<void, FileError, Scope.Scope>
  /**
   * For a holder that is about to end. From now on another process waits for the directory instead of failing. It stays
   * held until the scope closes.
   */
  readonly leave: Effect.Effect<void>
  /** Leaves, and ends as soon as another process waits. */
  readonly wanted: Effect.Effect<void>
  readonly read: (name: string) => Effect.Effect<Option.Option<string>, FileError>
  /** When the content last changed, as an epoch in milliseconds. */
  readonly modified: (name: string) => Effect.Effect<Option.Option<number>, FileError>
  /** Replaces the whole file or leaves the old one: temp file, fsync, rename, folder fsync. */
  readonly write: (name: string, content: string) => Effect.Effect<void, FileError>
  /** Like `write`, but fails with `exists` rather than replace. */
  readonly create: (name: string, content: string) => Effect.Effect<void, FileError>
  /** Adds to the end, creating the file if needed, then fsyncs. A crash may leave only part of `content`. */
  readonly append: (name: string, content: string) => Effect.Effect<void, FileError>
  /** File names directly in a folder, sorted. An absent folder is empty. Temporary files are hidden. */
  readonly list: (folder: string) => Effect.Effect<ReadonlyArray<string>, FileError>
  /** Succeeds for an absent file. */
  readonly remove: (name: string) => Effect.Effect<void, FileError>
}

export class File extends Context.Service<File, FileInterface>()("find3r/File") {}
