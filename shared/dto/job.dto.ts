import { Schema } from "effect"

import { ItemOutcome, JobAction, JobKind, JobLimit, JobNotice, JobPhase, JobState } from "@/shared/config/job.config"
import { ConflictChoice } from "@/shared/config/transfer.config"

import { BucketName, EntryName, ObjectKey } from "./key.dto"
import { Count } from "./number.dto"
import { Location, ObjectRef, Selection } from "./object.dto"
import { QuestionId } from "./question.dto"
import { RemoteId } from "./remote.dto"
import { Moment } from "./time.dto"

/** Client-generated. The same id always means the same job, so a client may repeat any call safely. */
export const JobId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("JobId"))
export type JobId = typeof JobId.Type

export const JobSource = Schema.Struct({ remoteId: RemoteId, bucket: BucketName, selection: Selection })
export interface JobSource extends Schema.Schema.Type<typeof JobSource> {}

export const JobRequest = Schema.TaggedUnion({
  Copy: { source: JobSource, target: Location },
  Move: { source: JobSource, target: Location },
  /** Renames one object, or one folder with everything in it when the key ends in `/`. */
  Rename: { source: ObjectRef, name: EntryName },
  Delete: { source: JobSource }
})
export type JobRequest = typeof JobRequest.Type

const absolute = Schema.String.check(Schema.isPattern(/^\/[^\0]*$/), Schema.isMaxLength(4_096))

/** Native-only work on local paths. The browser never sends or receives a path. */
export const PathRequest = Schema.TaggedUnion({
  UploadPath: { path: Schema.Array(absolute).check(Schema.isBetweenLength(1, 1_000)), target: Location },
  DownloadPath: { source: JobSource, directory: absolute }
})
export type PathRequest = typeof PathRequest.Type

/** A destination that already exists. */
export const JobConflict = Schema.Struct({
  /** Position in the manifest. */
  item: Count,
  /** Readable destination, a key or a path relative to the chosen folder. */
  name: Schema.String,
  sourceSize: Count,
  targetSize: Count,
  targetModified: Moment
})
export interface JobConflict extends Schema.Schema.Type<typeof JobConflict> {}

/** What a waiting job asks about one conflict. */
export const JobQuestion = Schema.Struct({ questionId: QuestionId, ...JobConflict.fields })
export interface JobQuestion extends Schema.Schema.Type<typeof JobQuestion> {}

/** The frozen manifest in numbers. Everything the confirmation dialog shows comes from here. */
export const JobPlan = Schema.Struct({
  jobId: JobId,
  kind: Schema.Enum(JobKind),
  /** Items in the manifest, folder markers included. `JobStart` must repeat it. */
  count: Count,
  size: Count,
  /** Readable source, such as "report.pdf" or "3 items". */
  label: Schema.String,
  /** What the user chose and the plan holds. A folder is one, whatever is in it. */
  rootCount: Count,
  /** The first names of those, in the order they were chosen. */
  root: Schema.Array(Schema.String).check(Schema.isMaxLength(JobLimit.ROOT)),
  conflictCount: Count,
  /** The first conflicts, not all of them. */
  conflict: Schema.Array(JobConflict).check(Schema.isMaxLength(JobLimit.SAMPLE)),
  notice: Schema.Array(Schema.Enum(JobNotice)),
  /** An unstarted plan is dropped at this time. */
  expires: Moment
})
export interface JobPlan extends Schema.Schema.Type<typeof JobPlan> {}

export const PlanEvent = Schema.TaggedUnion({
  /** Still enumerating. */
  Counting: { count: Count, size: Count },
  /** The manifest is frozen. This is the last element. */
  Ready: { plan: JobPlan }
})
export type PlanEvent = typeof PlanEvent.Type

export const Job = Schema.Struct({
  jobId: JobId,
  kind: Schema.Enum(JobKind),
  state: Schema.Enum(JobState),
  phase: Schema.Enum(JobPhase),
  label: Schema.String,
  /** Readable destination. Null for a delete. */
  target: Schema.NullOr(Schema.String),
  count: Count,
  doneCount: Count,
  skippedCount: Count,
  failedCount: Count,
  /** Items whose copy is verified but whose source stayed. */
  keptCount: Count,
  size: Count,
  doneSize: Count,
  /** The item being worked on. */
  current: Schema.NullOr(Schema.String),
  /** Set while `state` is waiting. */
  conflict: Schema.NullOr(JobQuestion),
  /** Exactly the buttons the UI may offer now. */
  action: Schema.Array(Schema.Enum(JobAction)),
  /** Sanitized reason for a failed or interrupted job. */
  detail: Schema.NullOr(Schema.String),
  created: Moment,
  updated: Moment
})
export interface Job extends Schema.Schema.Type<typeof Job> {}

/** The answer to one question, or also to every later conflict in the job. Any other question refuses it. */
export const Resolution = Schema.Struct({
  questionId: QuestionId,
  choice: Schema.Enum(ConflictChoice),
  everyItem: Schema.Boolean
})
export interface Resolution extends Schema.Schema.Type<typeof Resolution> {}

/** Items that did not simply succeed. */
export const JobReport = Schema.Struct({
  total: Count,
  item: Schema.Array(
    Schema.Struct({ item: Count, name: Schema.String, outcome: Schema.Enum(ItemOutcome), detail: Schema.String })
  ).check(Schema.isMaxLength(JobLimit.SAMPLE))
})
export interface JobReport extends Schema.Schema.Type<typeof JobReport> {}

/** Payload of `FolderCreate` results and finished uploads: enough to select the new row. */
export const Created = Schema.Struct({ key: ObjectKey, name: Schema.String })
export interface Created extends Schema.Schema.Type<typeof Created> {}
