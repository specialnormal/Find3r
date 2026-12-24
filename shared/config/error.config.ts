import type { ValueOf } from "./value.config"

/** Why a provider call failed, in terms the UI can act on. */
export const ProviderReason = {
  ACCESS_DENIED: "access-denied",
  INVALID_CREDENTIAL: "invalid-credential",
  CLOCK_SKEW: "clock-skew",
  NO_SUCH_BUCKET: "no-such-bucket",
  NO_SUCH_KEY: "no-such-key",
  NO_SUCH_UPLOAD: "no-such-upload",
  WRONG_REGION: "wrong-region",
  /** 412: the object changed since it was read, or the destination appeared. */
  PRECONDITION_FAILED: "precondition-failed",
  /** The provider refused the request because of a conditional header. */
  CONDITION_UNSUPPORTED: "condition-unsupported",
  NOT_IMPLEMENTED: "not-implemented",
  TOO_LARGE: "too-large",
  INVALID_PART: "invalid-part",
  INVALID_RANGE: "invalid-range",
  THROTTLED: "throttled",
  /** The outcome is unknown. Check with HEAD before trying again. */
  TIMEOUT: "timeout",
  UNREACHABLE: "unreachable",
  /** Fewer or more bytes arrived than the provider declared. */
  BYTE_COUNT: "byte-count",
  /** A success status carried an error body or an unreadable document. */
  PROTOCOL: "protocol",
  INTERNAL: "internal"
} as const
export type ProviderReason = ValueOf<typeof ProviderReason>

export const RemoteReason = {
  NAME: "name",
  ENDPOINT: "endpoint",
  /** Link-local and cloud metadata addresses are never contacted. */
  ENDPOINT_BLOCKED: "endpoint-blocked",
  /** Endpoint, region or addressing changed, so the secret must be entered again. */
  SECRET_REQUIRED: "secret-required",
  CREDENTIAL: "credential",
  /** Buckets have to be named, or named differently. The detail says which and why. */
  BUCKET: "bucket",
  /** A broken document cannot be edited, only removed. */
  BROKEN: "broken",
  /** A job still uses this remote. */
  IN_USE: "in-use",
  /** The remote points at another server than when this upload began. */
  CHANGED: "changed"
} as const
export type RemoteReason = ValueOf<typeof RemoteReason>

export const JobReason = {
  EMPTY: "empty",
  /** A folder cannot go into itself. */
  SELF_NESTING: "self-nesting",
  /** Source and destination are the same object, possibly through two remotes. */
  SAME_OBJECT: "same-object",
  DUPLICATE_TARGET: "duplicate-target",
  NAME: "name",
  KEY_TOO_LONG: "key-too-long",
  UNSAFE_PATH: "unsafe-path",
  /** The count confirmed by the user is not the count in the manifest. */
  COUNT_MISMATCH: "count-mismatch",
  PLAN_EXPIRED: "plan-expired",
  /** This id already names a job with a different request. */
  ID_REUSED: "id-reused",
  /** The action does not apply to the job's current state. */
  WRONG_STATE: "wrong-state",
  /** An earlier write to a destination got no answer and may still arrive there. */
  RESERVED: "reserved",
  /** A remote of this job points at another server than when it was planned. Only Dismiss is possible. */
  REMOTE_CHANGED: "remote-changed",
  /** The journal is damaged beyond a torn last line. Only Dismiss is possible. */
  JOURNAL_DAMAGED: "journal-damaged"
} as const
export type JobReason = ValueOf<typeof JobReason>

export const UploadReason = {
  NAME: "name",
  TOO_LARGE: "too-large",
  PART_NUMBER: "part-number",
  PART_SIZE: "part-size",
  PART_MISSING: "part-missing",
  SIZE_MISMATCH: "size-mismatch",
  /** The provider's answer was lost and what is there now cannot be proven to be this file. */
  UNCERTAIN: "uncertain",
  /** An earlier write to the destination got no answer and may still arrive there. */
  RESERVED: "reserved",
  ID_REUSED: "id-reused"
} as const
export type UploadReason = ValueOf<typeof UploadReason>

export const StateReason = {
  READ: "read",
  WRITE: "write",
  CORRUPT: "corrupt",
  /** A newer version wrote it. */
  NEWER: "newer",
  /** The disk is too full. */
  FULL: "full",
  /** Another process holds the data directory. */
  LOCKED: "locked",
  KEY_MISSING: "key-missing",
  KEY_WRONG: "key-wrong",
  KEY_INVALID: "key-invalid",
  KEY_UNAVAILABLE: "key-unavailable"
} as const
export type StateReason = ValueOf<typeof StateReason>
