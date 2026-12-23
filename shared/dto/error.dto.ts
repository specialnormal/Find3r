import { Schema } from "effect"

import { JobReason, ProviderReason, RemoteReason, StateReason, UploadReason } from "@/shared/config/error.config"

import { ObjectKey } from "./key.dto"
import { ReplaceQuestion } from "./question.dto"

/**
 * Every failure that crosses the wire. `reason` drives the UI; free text is only ever `detail`, which is
 * already sanitized: it never holds a credential, a signature, a signed URL or a server path.
 */

/** The storage provider refused, failed or could not be reached. */
export class ProviderError extends Schema.TaggedError<ProviderError>()("ProviderError", {
  reason: Schema.Enum(ProviderReason),
  detail: Schema.String,
  status: Schema.NullOr(Schema.Int)
}) {}

export class RemoteNotFound extends Schema.TaggedError<RemoteNotFound>()("RemoteNotFound", {
  remoteId: Schema.String
}) {}

/** The remote cannot be saved, used or removed as asked. */
export class RemoteInvalid extends Schema.TaggedError<RemoteInvalid>()("RemoteInvalid", {
  reason: Schema.Enum(RemoteReason),
  detail: Schema.String
}) {}

export class ObjectNotFound extends Schema.TaggedError<ObjectNotFound>()("ObjectNotFound", { key: Schema.String }) {}

/**
 * Something is at this key that the user has not agreed to replace. Nothing was written. Upload calls ask
 * about the version that is there; without a `question`, start again with Ask.
 */
export class ObjectConflict extends Schema.TaggedError<ObjectConflict>()("ObjectConflict", {
  key: ObjectKey,
  question: Schema.optionalKey(ReplaceQuestion)
}) {}

/** The object changed since it was last read. Nothing was written or deleted. */
export class ObjectChanged extends Schema.TaggedError<ObjectChanged>()("ObjectChanged", { key: ObjectKey }) {}

/** The key has a `.` or `..` segment, which HTTP would rewrite into another key. */
export class ObjectUnaddressable extends Schema.TaggedError<ObjectUnaddressable>()("ObjectUnaddressable", {
  key: Schema.String
}) {}

/** The server no longer holds this listing. Open its location again. */
export class ListingExpired extends Schema.TaggedError<ListingExpired>()("ListingExpired", {
  listingId: Schema.String
}) {}

/** Rows moved since the client's revision. Discard those rows and ask again with `current`. */
export class RevisionStale extends Schema.TaggedError<RevisionStale>()("RevisionStale", {
  listingId: Schema.String,
  current: Schema.Int
}) {}

/** The server no longer holds this selection. Select again. */
export class ManifestExpired extends Schema.TaggedError<ManifestExpired>()("ManifestExpired", {
  manifestId: Schema.String
}) {}

export class JobNotFound extends Schema.TaggedError<JobNotFound>()("JobNotFound", { jobId: Schema.String }) {}

/** The job cannot be planned, started or changed as asked. No object was touched by this call. */
export class JobRejected extends Schema.TaggedError<JobRejected>()("JobRejected", {
  reason: Schema.Enum(JobReason),
  detail: Schema.String
}) {}

export class UploadNotFound extends Schema.TaggedError<UploadNotFound>()("UploadNotFound", {
  uploadId: Schema.String
}) {}

/** The upload cannot start or finish. Except for `uncertain`, the destination key was not written. */
export class UploadRejected extends Schema.TaggedError<UploadRejected>()("UploadRejected", {
  reason: Schema.Enum(UploadReason),
  detail: Schema.String
}) {}

/** Find3r's own data directory, key or local disk failed. */
export class StateError extends Schema.TaggedError<StateError>()("StateError", {
  reason: Schema.Enum(StateReason),
  detail: Schema.String
}) {
  /** What a log shows. */
  override get message() {
    return this.detail
  }
}

/** The session ended or was never opened. Show the login page. */
export class SessionExpired extends Schema.TaggedError<SessionExpired>()("SessionExpired", {}) {}

/** The password was wrong. */
export class LoginRefused extends Schema.TaggedError<LoginRefused>()("LoginRefused", {}) {}

/** Too many attempts. Wait before trying again. */
export class LoginLimited extends Schema.TaggedError<LoginLimited>()("LoginLimited", {
  retryAfterMillis: Schema.Int
}) {}
