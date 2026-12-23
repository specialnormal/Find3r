import { Schema } from "effect"

import { JobKind, JobNotice, JobPhase, JobState } from "@/shared/config/job.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import type { Job, JobPlan, JobRequest } from "@/shared/dto/job.dto"
import { Location } from "@/shared/dto/object.dto"

import { CountText, ItemText, ShortName, SizeText } from "./format.usecase"
import { PlaceName } from "./place.usecase"
import { Choice } from "./selection.usecase"

interface Verb {
  readonly doing: string
  readonly done: string
  readonly button: string
}

const verb = {
  [JobKind.COPY]: { doing: "Copying", done: "Copied", button: "Copy" },
  [JobKind.MOVE]: { doing: "Moving", done: "Moved", button: "Move" },
  [JobKind.RENAME]: { doing: "Renaming", done: "Renamed", button: "Rename" },
  [JobKind.DELETE]: { doing: "Deleting", done: "Deleted", button: "Delete" },
  [JobKind.UPLOAD]: { doing: "Uploading", done: "Uploaded", button: "Upload" },
  [JobKind.UPLOAD_PATH]: { doing: "Uploading", done: "Uploaded", button: "Upload" },
  [JobKind.DOWNLOAD_PATH]: { doing: "Downloading", done: "Downloaded", button: "Download" }
} as const satisfies Record<JobKind, Verb>

const notice = {
  [JobNotice.RACE]:
    "The provider does not guard every step against a late change. If another program writes the same names right now, one of the two versions is lost.",
  [JobNotice.METADATA_LOSS]: "Tags, access rules, versions and object locks do not travel to another remote.",
  [JobNotice.VERSION_KEPT]: "This bucket may keep older versions of what you delete.",
  [JobNotice.NAME_COLLISION]: "Some names differ only in upper and lower case or in accents and may collide.",
  [JobNotice.NAME_FITTED]: "Some names are changed, because this disk cannot hold them.",
  [JobNotice.UNADDRESSABLE]:
    "Items with a “.” or “..” in their path are left out, because they cannot be reached safely."
} as const satisfies Record<JobNotice, string>

export interface Confirmation {
  readonly title: string
  readonly body: string
  /** A line for each of the first names, and one that counts the rest. A single item is in the title already. */
  readonly name: ReadonlyArray<string>
  readonly notice: ReadonlyArray<string>
  readonly button: string
  readonly destructive: boolean
  /** Names already taken at the destination. With any, the user picks what happens to them. */
  readonly conflict: ReadonlyArray<string>
  readonly conflictMore: number
}

const quoted = ({ label, rootCount }: JobPlan) => (rootCount === 1 ? `“${label}”` : label)

const nameOf = ({ root, rootCount }: JobPlan): ReadonlyArray<string> => {
  if (rootCount <= 1 || root.length === 0) return []
  const known = root.map((one) => `“${ShortName(one)}”`)
  return rootCount > root.length ? [...known, `and ${CountText(rootCount - root.length)} more`] : known
}

/** The words of the confirmation. They come from the frozen plan, never from the screen. */
export const ConfirmationOf = (plan: JobPlan, target: Location | null): Confirmation => {
  const { button } = verb[plan.kind]
  const destructive = plan.kind === JobKind.DELETE
  const size = plan.size > 0 ? ` (${SizeText(plan.size)})` : ""
  const place = target ? ` to “${PlaceName(target)}”` : ""
  // The question counts a folder as one item. Without a word, a larger number here would seem to contradict it.
  const inside = plan.count > plan.rootCount ? "With everything inside, " : ""
  return {
    title: `${button} ${quoted(plan)}${place}?`,
    body: destructive
      ? `${inside}${ItemText(plan.count)}${size} will be deleted from the bucket. You cannot undo this.`
      : `${inside}${ItemText(plan.count)}${size}.`,
    name: nameOf(plan),
    notice: plan.notice.map((item) => notice[item]),
    button,
    destructive,
    conflict: plan.conflict.map(({ name }) => name),
    conflictMore: Math.max(plan.conflictCount - plan.conflict.length, 0)
  }
}

/** A delete is always confirmed. Other work starts at once unless there is something the user should know first. */
export const NeedConfirm = ({ conflictCount, count, kind, notice: list }: JobPlan) =>
  kind === JobKind.DELETE || conflictCount > 0 || list.length > 0 || (kind === JobKind.RENAME && count > 1)

const active: ReadonlySet<JobState> = new Set([JobState.QUEUED, JobState.RUNNING, JobState.WAITING])
export const IsActive = ({ state }: Job) => active.has(state)

export const JobTitle = ({ kind, label, state, target }: Job) => {
  const { doing, done } = verb[kind]
  const place = target === null || kind === JobKind.RENAME ? "" : ` to ${target}`
  return `${state === JobState.SUCCEEDED ? done : doing} ${label}${place}`
}

/** From 0 to 1, or null while there is nothing to measure. Bytes say more than items when there are any. */
export const JobProgress = ({ count, doneCount, doneSize, size }: Job): number | null => {
  if (size > 0) return Math.min(doneSize / size, 1)
  return count > 0 ? Math.min(doneCount / count, 1) : null
}

const tail = ({ failedCount, keptCount, skippedCount }: Job) =>
  [
    skippedCount > 0 && `${CountText(skippedCount)} skipped`,
    failedCount > 0 && `${CountText(failedCount)} failed`,
    keptCount > 0 && `${CountText(keptCount)} kept at the source`
  ].filter((text) => text !== false)

export const JobLine = (job: Job): string => {
  const { count, detail, doneCount, doneSize, phase, size, state } = job
  const item = `${CountText(doneCount)} of ${ItemText(count)}`
  const byte = size > 0 ? `${SizeText(doneSize)} of ${SizeText(size)}` : undefined
  const head = {
    [JobState.PLANNED]: "Not started",
    [JobState.QUEUED]: "Waiting for another job on the same folder",
    [JobState.RUNNING]:
      phase === JobPhase.DELETE && job.kind !== JobKind.DELETE
        ? "Every copy is verified. Removing the originals"
        : (byte ?? item),
    [JobState.WAITING]: "Waiting for your answer",
    [JobState.SUCCEEDED]: size > 0 ? `${ItemText(count)}, ${SizeText(size)}` : ItemText(count),
    [JobState.FAILED]: detail ?? "Stopped with errors",
    [JobState.CANCELED]: `Canceled after ${item}`,
    [JobState.INTERRUPTED]: detail ?? `Find3r stopped after ${item}`
  }[state]
  return [head, ...tail(job)].join(" · ")
}

/** Where a request writes to, for the confirmation's title. */
export const TargetOf = (request: JobRequest): Location | null =>
  request._tag === "Copy" || request._tag === "Move" ? request.target : null

/** Items waiting for Paste. The place is kept because it may be another bucket than the one on screen. */
export const Clipboard = Schema.Struct({ source: Location, choice: Choice })
export interface Clipboard extends Schema.Schema.Type<typeof Clipboard> {}

export const PolicyText = {
  [ConflictPolicy.KEEP_BOTH]: "Keep Both",
  [ConflictPolicy.REPLACE]: "Replace",
  [ConflictPolicy.SKIP]: "Skip",
  [ConflictPolicy.ASK]: "Ask for Each"
} as const satisfies Record<ConflictPolicy, string>
