import type { ValueOf } from "./value.config"

const mebibyte = 1024 * 1024
const gibibyte = 1024 * mebibyte

export const TransferLimit = {
  PART: 16 * mebibyte,
  PART_COUNT: 10_000,
  /** S3 refuses smaller parts except the last one. */
  PART_MINIMUM: 5 * mebibyte,
  /** Bytes buffered at once across the whole process. */
  BUDGET: 256 * mebibyte,
  /** Larger objects need a multipart copy. */
  COPY_SINGLE: 5 * gibibyte,
  /** S3's largest object. */
  OBJECT: 5 * 1024 * gibibyte,
  /** Longest wait for the answer to a write. Copying 5 GB or completing 10,000 parts can take minutes. */
  WRITE_MILLIS: 15 * 60 * 1_000,
  /**
   * How long a write without an answer keeps its destination reserved, from the moment nobody waited for it any more.
   * No answer can ever settle it, so this is a guess at how late a provider may still act.
   */
  LATE_MILLIS: 60 * 60 * 1_000,
  /** S3 keys are at most 1,024 UTF-8 bytes. */
  KEY_BYTE: 1_024
} as const

/** HTTP routes that carry bytes or session cookies. Everything else is RPC. */
export const HttpRoute = {
  RPC: "/rpc",
  LOGIN: "/session/login",
  LOGOUT: "/session/logout",
  SESSION: "/session",
  /** `GET ?remote=&bucket=&key=&mode=&bound=` with an optional Range header. `key` is the ObjectKey wire form. */
  OBJECT: "/content/object",
  /** `PUT /content/upload/:id/:part`, where part starts at 1. */
  UPLOAD: "/content/upload",
  HEALTH: "/health"
} as const
export type HttpRoute = ValueOf<typeof HttpRoute>

/** Every state-changing HTTP call sends this header, on top of the Origin check. */
export const HttpHeader = { CLIENT: "x-find3r-client", CLIENT_VALUE: "1" } as const

export const ContentMode = { ATTACHMENT: "attachment", INLINE: "inline" } as const
export type ContentMode = ValueOf<typeof ContentMode>

export const ConflictPolicy = {
  /** Stop and ask. Nothing is overwritten until the user answers. */
  ASK: "ask",
  KEEP_BOTH: "keep-both",
  REPLACE: "replace",
  SKIP: "skip"
} as const
export type ConflictPolicy = ValueOf<typeof ConflictPolicy>

export const ConflictChoice = {
  KEEP_BOTH: ConflictPolicy.KEEP_BOTH,
  REPLACE: ConflictPolicy.REPLACE,
  SKIP: ConflictPolicy.SKIP
} as const
export type ConflictChoice = ValueOf<typeof ConflictChoice>

export const SessionLimit = {
  AGE_MILLIS: 12 * 60 * 60 * 1_000,
  LOGIN_ATTEMPT: 5,
  LOGIN_WINDOW_MILLIS: 60_000,
  COOKIE: "find3r_session"
} as const
