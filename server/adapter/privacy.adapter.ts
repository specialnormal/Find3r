import { Context, Schema, type Effect } from "effect"

import type { ValueOf } from "@/shared/config/value.config"

export const PrivacyKind = { FOLDER: "folder", FILE: "file" } as const
export type PrivacyKind = ValueOf<typeof PrivacyKind>

export const PrivacyCode = {
  EXISTS: "EEXIST",
  ABSENT: "ENOENT",
  DENIED: "EPERM",
  /** It was done and then read back, and others may still use it. Some disks know no owners. */
  OPEN: "OPEN",
  /** It only leads to another file, which somebody else may exchange. */
  LINK: "LINK"
} as const

/** Bytes that a file with a secret may have at most. Any key in text form is far shorter. */
export const SecretSize = 4_096

export class PrivacyError extends Schema.TaggedError<PrivacyError>()("PrivacyError", {
  path: Schema.String,
  /** As the system calls it, such as `EEXIST`. */
  code: Schema.String
}) {}

/** Keeps files and folders to the user alone. How that is done, and what proves it, differs by system. */
export interface PrivacyInterface {
  /**
   * Makes an empty file or folder that is closed from its first moment, so nothing secret is ever in an open one. What
   * is made in such a folder is closed too. Fails with `EEXIST` rather than replace, and leaves nothing when it fails.
   */
  readonly create: (path: string, kind: PrivacyKind) => Effect.Effect<void, PrivacyError>
  /**
   * Takes every right from others, and gives the user those to read and change it. On Windows it also makes the user its
   * owner when that is somebody who is not trusted. It would follow a link, so look first.
   */
  readonly close: (path: string, kind: PrivacyKind) => Effect.Effect<void, PrivacyError>
  /**
   * Whether nobody but the user may do anything with it. On Windows the system itself may as well, and what is closed
   * only through the folder above does not count, nor what belongs to somebody who is not trusted.
   */
  readonly isClosed: (path: string) => Effect.Effect<boolean, PrivacyError>
  /**
   * The content of a small file with a secret. Windows judges the very file that it then reads, and fails with `OPEN` or
   * `LINK`. Of a file over `SecretSize` it gives one byte more than that, so the caller can tell. The other systems read
   * whatever the user may read, see `RULES.md`.
   */
  readonly read: (path: string) => Effect.Effect<string, PrivacyError>
  /** What an administrator types to close a file that belongs to somebody else. */
  readonly repair: (path: string) => string
}

export class Privacy extends Context.Service<Privacy, PrivacyInterface>()("find3r/Privacy") {}
