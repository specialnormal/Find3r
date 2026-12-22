import { Schema } from "effect"

import { ItemOutcome, JobAction, JobKind, JobPhase, JobState, JournalStep } from "@/shared/config/job.config"
import { TransferLimit, type ConflictChoice, type ConflictPolicy } from "@/shared/config/transfer.config"
import type { JobId } from "@/shared/dto/job.dto"
import { DisplayKey, NormalKey } from "@/shared/dto/key.dto"
import { ObjectRef } from "@/shared/dto/object.dto"
import type { RemoteId } from "@/shared/dto/remote.dto"

import type { Connection } from "../entity/connection.entity"
import { Place, type Journal, type JournalEntry, type JournalLine } from "../entity/job.entity"
import { IsVersion, type ObjectAddress, type UploadedPart, type Version } from "../entity/object.entity"
import { IsSameAddress } from "./address.usecase"

const { LATE_MILLIS, WRITE_MILLIS } = TransferLimit

type EntryOf<Tag extends JournalEntry["_tag"]> = Extract<JournalEntry, { readonly _tag: Tag }>
export type HeaderEntry = EntryOf<"Header">
export type ItemEntry = EntryOf<"Item">

/** The verified or failed end of one step of one item. */
export interface StepResult {
  readonly outcome: ItemOutcome
  /** The verified copy. */
  readonly version: Version | null
  readonly detail: string
}

export interface OpenUpload {
  readonly uploadId: string
  readonly target: ObjectRef
  readonly partSize: number
  readonly part: Map<number, UploadedPart & { readonly digest?: string }>
}

export interface ItemState {
  /** The manifest line. Keep Both writes the line again with the free name it found. */
  entry: ItemEntry
  transfer: StepResult | undefined
  removal: StepResult | undefined
  /**
   * A request that would put our copy of this source version at this very destination was sent, and its outcome is
   * unknown. Only a look can tell.
   */
  attempted: boolean
  upload: OpenUpload | undefined
  /** The user's answer for this item. */
  choice: ConflictChoice | undefined
}

/** Running totals, so that a view of a job with a million items costs nothing. */
export interface Tally {
  done: number
  skipped: number
  failed: number
  kept: number
  size: number
}

/**
 * An object that a request of this job may still change, although nobody waits for its answer. Requests for one object
 * run one at a time, so at most one is open. Those before it that never got an answer are in `late`.
 */
export interface Hold {
  readonly item: number
  readonly ref: ObjectRef
  /** `lost` when nobody waits for the answer any more, and `noted` when the journal says so. */
  readonly open: { readonly until: number; readonly lost: boolean; readonly noted: boolean } | undefined
  /** When the last of the earlier requests counts as gone. 0 without one. */
  readonly late: number
  /** The time of one of them is a guess, since version 0.1.0 wrote none. It may have been free for others already. */
  readonly guessed: boolean
}

/**
 * The name under which changes of one object take turns and are reserved. A bucket goes by its name alone, since two
 * remotes may be one server, and a key by its normal form, since that may be one object.
 */
export const ObjectName = ({ bucket, key }: ObjectAddress): string => `${bucket}/${NormalKey(key)}`

const holdName = (item: number, ref: ObjectRef) => `${item} ${ObjectName(ref)}`

/**
 * The requests of this job that somebody still waits for. When its work has ended, nobody does, so they were answered:
 * one without an answer is on record as such.
 */
export const PendingOf = ({ hold }: JobFold): ReadonlyArray<{ readonly item: number; readonly ref: ObjectRef }> =>
  Array.from(hold.values()).flatMap(({ item, open, ref }) => (open && !open.lost ? [{ item, ref }] : []))

/**
 * The lines that the journal still owes: a request was lost, but the disk refused to say so or the program stopped
 * first. They go before whatever is written next, or a later Done would look like the answer, and an end that was only
 * inferred would move.
 */
export const OwedBy = ({ hold }: JobFold): ReadonlyArray<JournalEntry> =>
  Array.from(hold.values()).flatMap(({ item, open, ref }) =>
    open?.lost && !open.noted ? [{ _tag: "Unanswered", item, target: ref, epoch: open.until - LATE_MILLIS }] : []
  )

/** A request of this job got no answer, and the disk refused to note it. */
export const Lose = (fold: JobFold, { epoch, item, target }: EntryOf<"Unanswered">): void =>
  settle(fold, item, target, (open) => open && { until: epoch + LATE_MILLIS, lost: true, noted: false })

/**
 * Whether this item keeps this object from everyone else, so that nobody but it can have written there. The request
 * that somebody waits for keeps nobody out once its lock is released.
 */
export const IsHeld = ({ hold }: JobFold, item: number, ref: ObjectRef, now: number): boolean => {
  const found = hold.get(holdName(item, ref))
  return found !== undefined && !found.guessed && Math.max(found.late, found.open?.lost ? found.open.until : 0) > now
}

/**
 * The objects that this job keeps from everyone else, with the time when each is free. `ended` when nobody waits for
 * its requests any more, whatever its record could still be told.
 */
export const ReservedBy = (
  fold: JobFold,
  now: number,
  ended = !IsActive(fold)
): ReadonlyArray<{ readonly ref: ObjectRef; readonly until: number }> =>
  Array.from(fold.hold.values()).flatMap(({ late, open, ref }) => {
    // While a job works, its open request is an ordinary one, and whoever wants the object waits its turn.
    const until = Math.max(late, open && (open.lost || ended) ? open.until : 0)
    return until > now ? [{ ref, until }] : []
  })

/** Everything a journal says about a job. */
export interface JobFold {
  readonly jobId: JobId
  header: HeaderEntry | undefined
  readonly item: ItemState[]
  /** The number of the next line. */
  seq: number
  sealed: { readonly count: number; readonly size: number } | undefined
  started: { readonly conflict: ConflictPolicy; readonly epoch: number } | undefined
  phase: JobPhase
  /** An answer given for every later conflict. */
  blanket: ConflictChoice | undefined
  state: JobState
  detail: string | null
  updated: number
  damaged: boolean
  /** When the record itself was last changed, for lines of an older version that carry no time. */
  modified: number
  /** By item and object. Only what is not settled is in it. */
  readonly hold: Map<string, Hold>
  dismissed: boolean
  readonly tally: Tally
}

export const EmptyFold = (jobId: JobId): JobFold => ({
  jobId,
  header: undefined,
  item: [],
  seq: 0,
  sealed: undefined,
  started: undefined,
  phase: JobPhase.TRANSFER,
  blanket: undefined,
  state: JobState.PLANNED,
  detail: null,
  updated: 0,
  damaged: false,
  modified: 0,
  hold: new Map(),
  dismissed: false,
  tally: { done: 0, skipped: 0, failed: 0, kept: 0, size: 0 }
})

const active: ReadonlySet<JobState> = new Set([JobState.QUEUED, JobState.RUNNING, JobState.WAITING])
export const IsActive = ({ state }: Pick<JobFold, "state">) => active.has(state)

export const RemoteOf = (request: HeaderEntry["request"]): ReadonlyArray<RemoteId> => {
  switch (request._tag) {
    case "Copy":
    case "Move":
      return [request.source.remoteId, request.target.remoteId]
    case "Rename":
    case "Delete":
    case "DownloadPath":
      return [request.source.remoteId]
    case "UploadPath":
      return [request.target.remoteId]
    case "Upload":
      return [request.upload.location.remoteId]
    case "Folder":
      return [request.ref.remoteId]
  }
}

/** Whether a remote still leads to the server that the job was planned for. */
export const IsPlanned = (
  { header }: Pick<JobFold, "header">,
  remoteId: RemoteId,
  now: Pick<Connection, "endpoint" | "region" | "addressing">
): boolean => header?.address?.some((one) => one.remoteId === remoteId && IsSameAddress(one, now)) ?? false

export const OutcomeOf = ({ removal, transfer }: ItemState): StepResult | undefined => removal ?? transfer

const field = {
  [ItemOutcome.DONE]: "done",
  [ItemOutcome.SKIPPED]: "skipped",
  [ItemOutcome.FAILED]: "failed",
  [ItemOutcome.SOURCE_KEPT]: "kept"
} as const satisfies Record<ItemOutcome, keyof Tally>

const count = ({ tally }: JobFold, item: ItemState, step: 1 | -1) => {
  const outcome = OutcomeOf(item)?.outcome
  if (outcome === undefined) return
  tally[field[outcome]] += step
  if (outcome === ItemOutcome.DONE || outcome === ItemOutcome.SOURCE_KEPT) tally.size += step * item.entry.size
}

const change = (fold: JobFold, item: ItemState, edit: () => void) => {
  count(fold, item, -1)
  edit()
  count(fold, item, 1)
}

const isSameObject = Schema.toEquivalence(Schema.UndefinedOr(ObjectRef))
const isSamePlace = Schema.toEquivalence(Schema.NullOr(Place))
/** Whether two lines of an item are about the same source version and the same destination. */
const isSameWork = (left: ItemEntry, right: ItemEntry) =>
  isSamePlace(left.source, right.source) && isSamePlace(left.target, right.target) && IsVersion(left, right)

const placeOf = ({ source, target }: ItemEntry, step: JournalStep): ObjectRef | undefined => {
  const place = step === JournalStep.DELETE ? source : target
  return place?._tag === "Remote" ? place.ref : undefined
}

/** Changes what is known about one object. An entry that says nothing any more goes. */
const settle = (
  { hold }: JobFold,
  item: number,
  ref: ObjectRef | undefined,
  edit: (open: Hold["open"]) => Hold["open"]
) => {
  if (!ref) return
  const name = holdName(item, ref)
  const found = hold.get(name)
  if (!found) return
  const open = edit(found.open)
  if (open || found.late > 0) hold.set(name, { ...found, open })
  else hold.delete(name)
}

/** Adds one journal line. Replaying a file and running a job both go through here, so they cannot disagree. */
export const ApplyEntry = (fold: JobFold, line: JournalEntry): void => {
  const item = "item" in line ? fold.item[line.item] : undefined
  fold.seq++
  switch (line._tag) {
    case "Header":
      fold.header = line
      fold.updated = line.epoch
      if (line.kind === JobKind.DELETE) fold.phase = JobPhase.DELETE
      return
    case "Item":
      if (item) {
        // What was sent to one name says nothing about an object under another.
        if (!isSameWork(item.entry, line)) item.attempted = false
        item.entry = line
      } else {
        fold.item[line.item] = {
          entry: line,
          transfer: undefined,
          removal: undefined,
          attempted: false,
          upload: undefined,
          choice: undefined
        }
      }
      return
    case "Sealed":
      fold.sealed = line
      return
    case "Started":
      fold.started = line
      fold.updated = line.epoch
      return
    case "Phase":
      fold.phase = line.phase
      return
    case "Choice":
      if (item) item.choice = line.choice
      if (line.everyItem) fold.blanket = line.choice
      return
    case "Intent":
      if (item) {
        if (line.step === JournalStep.TRANSFER) item.attempted = true
        const ref = placeOf(item.entry, line.step)
        if (!ref) return
        const name = holdName(line.item, ref)
        const { guessed = false, late = 0, open } = fold.hold.get(name) ?? {}
        const until = (line.epoch ?? Math.max(fold.updated, fold.modified)) + WRITE_MILLIS + LATE_MILLIS
        // Another one is sent, so the one before it never got its answer.
        fold.hold.set(name, {
          item: line.item,
          ref,
          open: { until, lost: false, noted: false },
          late: Math.max(late, open?.until ?? 0),
          guessed: guessed || line.epoch === undefined
        })
      }
      return
    case "Refused":
      if (!item) return
      // A request that was left behind may be refused when the item has another destination by now.
      if (!line.target || isSameObject(placeOf(item.entry, JournalStep.TRANSFER), line.target)) item.attempted = false
      settle(fold, line.item, line.target ?? placeOf(item.entry, JournalStep.TRANSFER), () => undefined)
      return
    case "Unanswered": {
      const until = line.epoch + LATE_MILLIS
      settle(fold, line.item, line.target, (open) => open && { until, lost: true, noted: true })
      // Those before it were given up earlier, whatever a line without a time made of them.
      const found = fold.hold.get(holdName(line.item, line.target))
      if (found) fold.hold.set(holdName(line.item, line.target), { ...found, late: Math.min(found.late, until) })
      return
    }
    case "Answered":
      settle(fold, line.item, line.target, () => undefined)
      return
    case "Dismissed":
      fold.dismissed = true
      return
    case "Multipart":
      if (item) item.upload = { ...line, part: new Map() }
      return
    case "Part":
      item?.upload?.part.set(line.number, line)
      return
    case "Done": {
      if (!item) return
      const { detail, outcome, version } = line
      change(fold, item, () => {
        if (line.step === JournalStep.DELETE) item.removal = { detail, outcome, version }
        else item.transfer = { detail, outcome, version }
      })
      // It ended well, so the request that somebody waited for has been answered. One that was lost has not: only the
      // provider or the time ends its reservation. `OwedBy` makes sure that the journal knows which it is.
      if (outcome === ItemOutcome.DONE) {
        settle(fold, line.item, placeOf(item.entry, line.step), (open) => (open?.lost ? open : undefined))
      }
      // After a failure the provider may still hold a late copy, so the next attempt must look first.
      if (line.step === JournalStep.TRANSFER && outcome !== ItemOutcome.FAILED) {
        item.attempted = false
        item.upload = undefined
      }
      return
    }
    case "State":
      fold.state = line.state
      fold.detail = line.detail
      fold.updated = line.epoch
      if (line.state !== JobState.QUEUED) return
      // Starting again retries what did not work. Verified copies and the user's skips stay as they are.
      for (const each of fold.item) {
        const again = ({ outcome }: StepResult) => outcome === ItemOutcome.FAILED || outcome === ItemOutcome.SOURCE_KEPT
        change(fold, each, () => {
          if (each.transfer && again(each.transfer)) each.transfer = undefined
          if (each.removal && again(each.removal)) each.removal = undefined
        })
      }
  }
}

const settled: ReadonlySet<ItemOutcome | undefined> = new Set([ItemOutcome.DONE, ItemOutcome.SKIPPED])

/**
 * Whether a line can come after the ones before it. Its number shows that none is missing, repeated or moved, whatever
 * the lines say. The rest is a second look at what they say. Without it a job could copy or delete again what someone
 * has put back since.
 */
const follows = (fold: JobFold, line: JournalLine): boolean => {
  const { header, item, phase, sealed, started } = fold
  if (line.seq !== fold.seq) return false
  if (line._tag === "Header") return header === undefined
  if (!header) return false
  if (!sealed) {
    if (line._tag === "Item") return line.item === item.length
    const size = item.reduce((total, { entry }) => total + entry.size, 0)
    return line._tag === "Sealed" && line.count === item.length && line.size === size
  }
  if (line._tag === "Started") return started === undefined
  if (!started) return false
  switch (line._tag) {
    case "Sealed":
      return false
    case "State":
    case "Dismissed":
      return true
    case "Phase": {
      const moves = header.kind === JobKind.MOVE || header.kind === JobKind.RENAME
      const ready = item.every(({ transfer }) => settled.has(transfer?.outcome))
      return moves && phase === JobPhase.TRANSFER && line.phase === JobPhase.DELETE && ready
    }
    case "Item":
      return item[line.item]?.entry.size === line.size
    case "Intent":
    case "Done":
      return line.item < item.length && line.step === phase
    default:
      return line.item < item.length
  }
}

/** What an earlier run of the program left behind. A job it was running is interrupted and waits for the user. */
export const ReadJournal = (jobId: JobId, { damaged, entry, modifiedEpoch }: Journal): JobFold => {
  const fold = EmptyFold(jobId)
  fold.modified = modifiedEpoch ?? 0
  const gap = entry.findIndex((line) => {
    if (!follows(fold, line)) return true
    ApplyEntry(fold, line)
    return false
  })
  // Whatever was on its way then has nobody left who waits for it.
  for (const [name, found] of fold.hold) {
    if (found.open) fold.hold.set(name, { ...found, open: { ...found.open, lost: true } })
  }
  fold.damaged = damaged || gap >= 0 || fold.header === undefined
  if (fold.damaged) {
    if (fold.state === JobState.PLANNED || IsActive(fold)) fold.state = JobState.INTERRUPTED
    fold.detail = "The record of this job is damaged, so it cannot continue."
  } else if (fold.started && (IsActive(fold) || fold.state === JobState.PLANNED)) {
    fold.state = JobState.INTERRUPTED
    fold.detail = "Find3r stopped while this job was running."
  }
  return fold
}

/** The buttons a job may offer. The usecase refuses everything else. */
export const ActionOf = (fold: JobFold): ReadonlyArray<JobAction> => {
  if (fold.state === JobState.WAITING) return [JobAction.RESOLVE, JobAction.CANCEL]
  if (IsActive(fold)) return [JobAction.CANCEL]
  const done = fold.state === JobState.SUCCEEDED || fold.state === JobState.PLANNED
  if (done || fold.damaged) return [JobAction.DISMISS]
  // The server cannot read a browser's file again, so only the browser can continue an upload.
  if (fold.header?.kind === JobKind.UPLOAD) {
    return fold.state === JobState.INTERRUPTED ? [JobAction.RESELECT, JobAction.DISMISS] : [JobAction.DISMISS]
  }
  return [JobAction.RESUME, JobAction.DISMISS]
}

/** Readable text for one end of an item. */
export const PlaceName = (place: Place): string => (place._tag === "Disk" ? place.name : DisplayKey(place.ref.key))

export const ItemName = ({ source, target }: ItemEntry): string => {
  const place = source ?? target
  return place ? PlaceName(place) : ""
}
