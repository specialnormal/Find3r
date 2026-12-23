import type { ValueOf } from "./value.config"

export const JobKind = {
  COPY: "copy",
  MOVE: "move",
  RENAME: "rename",
  DELETE: "delete",
  /** A browser upload. It appears in the job panel but is driven by `UploadStart`. */
  UPLOAD: "upload",
  /** Native only: files from disk. */
  UPLOAD_PATH: "upload-path",
  /** Native only: objects to disk. */
  DOWNLOAD_PATH: "download-path"
} as const
export type JobKind = ValueOf<typeof JobKind>

export const JobState = {
  /** The manifest is frozen and waits for `JobStart`. */
  PLANNED: "planned",
  /** Waiting for a job on an overlapping prefix. */
  QUEUED: "queued",
  RUNNING: "running",
  /** A conflict needs `JobResolve`. */
  WAITING: "waiting",
  SUCCEEDED: "succeeded",
  /** Finished with failed items. For a move this means nothing was deleted unless the delete phase had begun. */
  FAILED: "failed",
  CANCELED: "canceled",
  /** The process stopped mid-job, or the browser of an upload went away. The user picks Resume, Reselect or Dismiss. */
  INTERRUPTED: "interrupted"
} as const
export type JobState = ValueOf<typeof JobState>

export const JobPhase = {
  /** Copying and verifying. No source has been deleted. */
  TRANSFER: "transfer",
  /** Every copy is verified. Sources are being deleted. */
  DELETE: "delete"
} as const
export type JobPhase = ValueOf<typeof JobPhase>

export const JobAction = {
  CANCEL: "cancel",
  RESUME: "resume",
  DISMISS: "dismiss",
  RESOLVE: "resolve",
  /** Choose the file of an interrupted browser upload again. See `UploadDescribe`. */
  RESELECT: "reselect"
} as const
export type JobAction = ValueOf<typeof JobAction>

/** Facts the confirmation must state before the user agrees. */
export const JobNotice = {
  /**
   * Another writer could slip in: the provider has not proven its conditional writes, or the write cannot carry a
   * condition, as with Replace and copies inside one remote.
   */
  RACE: "race",
  /** Tags, ACLs, versions and object lock do not cross remotes. */
  METADATA_LOSS: "metadata-loss",
  /** A versioned bucket may keep older copies after a delete. */
  VERSION_KEPT: "version-kept",
  /** Some names collide on a case-insensitive or Unicode-normalizing disk. */
  NAME_COLLISION: "name-collision",
  /** Some names were changed, because this disk cannot hold them. */
  NAME_FITTED: "name-fitted",
  /** Keys with `.` or `..` segments are left out because they cannot be addressed safely. */
  UNADDRESSABLE: "unaddressable"
} as const
export type JobNotice = ValueOf<typeof JobNotice>

export const ItemOutcome = {
  DONE: "done",
  SKIPPED: "skipped",
  FAILED: "failed",
  /** The copy is verified but its source stayed because it changed or the delete failed. */
  SOURCE_KEPT: "source-kept"
} as const
export type ItemOutcome = ValueOf<typeof ItemOutcome>

export const JobLimit = {
  /** Conflicts and report rows returned at once. */
  SAMPLE: 100,
  /** Names a plan tells. */
  ROOT: 3,
  PROGRESS_MILLIS: 250,
  PLAN_MILLIS: 15 * 60 * 1_000,
  CONCURRENCY: 4
} as const

/** What the journal announces before touching the provider. */
export const JournalStep = { TRANSFER: "transfer", DELETE: "delete" } as const
export type JournalStep = ValueOf<typeof JournalStep>
