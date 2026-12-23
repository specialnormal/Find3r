import { Schema } from "effect"

import { ItemOutcome, JobKind, JobNotice, JobPhase, JobState, JournalStep } from "@/shared/config/job.config"
import { ConflictChoice, ConflictPolicy } from "@/shared/config/transfer.config"
import { JobId, JobRequest, PathRequest } from "@/shared/dto/job.dto"
import { Count } from "@/shared/dto/number.dto"
import { ObjectRef } from "@/shared/dto/object.dto"
import { RemoteId, RemoteSetting } from "@/shared/dto/remote.dto"
import { UploadRequest } from "@/shared/dto/upload.dto"

/** One end of an item. */
export const Place = Schema.TaggedUnion({
  Remote: { ref: ObjectRef },
  /** `name` is relative to `directory`, with `/` separators. */
  Disk: { directory: Schema.String, name: Schema.String }
})
export type Place = typeof Place.Type

/** Which server a remote led to when the job was planned. */
export const RemoteAddress = Schema.Struct({
  remoteId: RemoteId,
  /** An older version did not record it. */
  provider: Schema.optionalKey(RemoteSetting.fields.provider),
  endpoint: RemoteSetting.fields.endpoint,
  region: RemoteSetting.fields.region,
  addressing: RemoteSetting.fields.addressing
})
export interface RemoteAddress extends Schema.Schema.Type<typeof RemoteAddress> {}

/** See `Version`. */
const State = Schema.Struct({ etag: Schema.NullOr(Schema.String), size: Count, modifiedEpoch: Schema.Int })

/**
 * One line of `DATA_DIR/job/<id>.ndjson`, in the order it was written.
 *
 * Planning writes Header, every Item, then Sealed. A journal without Sealed never became a plan. Work writes an
 * Intent right before the request that puts an item in place, and not for the looks before it, and a Multipart before
 * the first part. A Refused takes an Intent back when the request certainly did nothing. A Done ends a step. The
 * Phase line for `delete` exists only when every item was verified.
 *
 * An Intent also reserves the object until the provider has answered, see `Hold`. An Unanswered says that nobody waits
 * for the answer any more, and an Answered that it came after all.
 */
export const JournalEntry = Schema.TaggedUnion({
  Header: {
    version: Schema.tag(1),
    jobId: JobId,
    kind: Schema.Enum(JobKind),
    request: Schema.Union([
      JobRequest,
      PathRequest,
      Schema.TaggedStruct("Upload", { upload: UploadRequest }),
      /** A new folder. It is no job of the user, but its one write needs a record like any other. */
      Schema.TaggedStruct("Folder", { ref: ObjectRef })
    ]),
    label: Schema.String,
    /** See `JobPlan`. An older version did not record it. */
    root: Schema.optionalKey(Schema.Struct({ count: Count, name: Schema.Array(Schema.String) })),
    target: Schema.NullOr(Schema.String),
    notice: Schema.Array(Schema.Enum(JobNotice)),
    /** Every remote the job uses. A job without it was planned by an older version and cannot start or resume. */
    address: Schema.optionalKey(Schema.Array(RemoteAddress)),
    epoch: Schema.Int
  },
  Item: {
    item: Count,
    /** Null for an upload from a browser. */
    source: Schema.NullOr(Place),
    /** Null for a delete. */
    target: Schema.NullOr(Place),
    size: Count,
    /** The source's ETag at planning. Null for a local file. */
    etag: Schema.NullOr(Schema.String),
    modifiedEpoch: Schema.Int,
    /** An empty object ending in `/`. Markers go last. */
    marker: Schema.Boolean,
    /** What occupied the target at planning. */
    existing: Schema.NullOr(State)
  },
  Sealed: { count: Count, size: Count },
  Started: { conflict: Schema.Enum(ConflictPolicy), epoch: Schema.Int },
  Phase: { phase: Schema.Enum(JobPhase) },
  Choice: { item: Count, choice: Schema.Enum(ConflictChoice), everyItem: Schema.Boolean },
  /** Written for every request. An older version recorded no time. */
  Intent: { item: Count, step: Schema.Enum(JournalStep), epoch: Schema.optionalKey(Schema.Int) },
  /** `target` is missing for a file on disk and in lines of an older version. */
  Refused: { item: Count, target: Schema.optionalKey(ObjectRef) },
  Unanswered: { item: Count, target: ObjectRef, epoch: Schema.Int },
  Answered: { item: Count, target: ObjectRef },
  Multipart: { item: Count, uploadId: Schema.String, target: ObjectRef, partSize: Count },
  Part: {
    item: Count,
    number: Count,
    etag: Schema.String,
    size: Count,
    /** SHA-256 of a browser's bytes, which nobody can read a second time. */
    digest: Schema.optionalKey(Schema.String)
  },
  /** `version` is the copy that a transfer has verified. A delete, skip or failure has null. */
  Done: {
    item: Count,
    step: Schema.Enum(JournalStep),
    outcome: Schema.Enum(ItemOutcome),
    version: Schema.NullOr(State),
    detail: Schema.String
  },
  State: { state: Schema.Enum(JobState), detail: Schema.NullOr(Schema.String), epoch: Schema.Int },
  /** The user is done with this job. Its record stays, unseen, while it still reserves an object. */
  Dismissed: {}
})
export type JournalEntry = typeof JournalEntry.Type

/** An entry with its place in the file, counted from 0. A gap, a repeat or a swap proves that lines were lost. */
export type JournalLine = JournalEntry & { readonly seq: number }

export const ToLine = (entry: ReadonlyArray<JournalEntry>, from = 0): ReadonlyArray<JournalLine> =>
  entry.map((one, index) => ({ ...one, seq: from + index }))

export interface Journal {
  readonly entry: ReadonlyArray<JournalLine>
  /** The last line was cut short by a crash and was left out. This is safe. */
  readonly torn: boolean
  /** Some other line was unreadable. `entry` stops before it and the job must not resume. */
  readonly damaged: boolean
  /** When the file was last changed. */
  readonly modifiedEpoch?: number
}
