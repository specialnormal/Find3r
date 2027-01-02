import { Clock, DateTime, Deferred, Effect, Fiber, Latch, Option, Result, Schema, Semaphore, Stream } from "effect"
import { SecureRandom } from "effect/crypto"

import { ProviderReason } from "@/shared/config/error.config"
import { ItemOutcome, JobKind, JobLimit, JobPhase, JobState, JournalStep } from "@/shared/config/job.config"
import { RetryConfig } from "@/shared/config/retry.config"
import { ConflictPolicy, TransferLimit, type ConflictChoice } from "@/shared/config/transfer.config"
import type { StateError } from "@/shared/dto/error.dto"
import { NormalKey, ObjectKey, ParentPrefix } from "@/shared/dto/key.dto"
import { ObjectRef, type Location } from "@/shared/dto/object.dto"
import { JoinPath } from "@/shared/dto/path.dto"
import { QuestionId } from "@/shared/dto/question.dto"
import type { RemoteId } from "@/shared/dto/remote.dto"

import type { Connection } from "../entity/connection.entity"
import { DiskReason, type DiskFile } from "../entity/disk.entity"
import { JournalEntry, type Place } from "../entity/job.entity"
import { ToMoment } from "../entity/moment.entity"
import {
  IsVersion,
  type ObjectAddress,
  type ObjectHead,
  type ObjectHeader,
  type UploadedPart,
  type Version
} from "../entity/object.entity"
import { FaultSource, Watched } from "../entity/report.entity"
import { Expectation, ObjectRepository, type Attempt } from "../repository/object.repository"
import { PathRepository } from "../repository/path.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { ByteBudget } from "./budget.usecase"
import {
  IsHeld,
  IsPlanned,
  ItemName,
  PendingOf,
  PlaceName,
  RemoteOf,
  type ItemState,
  type JobFold,
  type StepResult
} from "./journal.usecase"
import { ListingUsecase } from "./listing.usecase"
import { AlternateName, ContentTypeOf } from "./media.usecase"
import { JobRegistry, type JobRecord } from "./registry.usecase"
import {
  Carries,
  Cut,
  End,
  IsRefusal,
  IsSameHeader,
  IsTransient,
  MakePartPool,
  MakeReader,
  OnRecord,
  PartSize,
  Pause,
  RangeSize,
  RetryWrite,
  StepFailed,
  ToStepFailed,
  type StepCause
} from "./step.usecase"

const WorkConfig = {
  /** Bytes per request of a copy inside one remote. The provider moves them, so nothing is buffered. */
  COPY_PART: 512 * 1024 * 1024,
  /** Parts uploaded, copied or downloaded at once for one large item. Uploads stay bounded by `ByteBudget`. */
  PART_CONCURRENCY: 4,
  /** Failures in a row that mean the provider is down, so trying the remaining items is pointless. */
  OUTAGE: 8,
  /** Times one item may find its destination changed again before it gives up. */
  ROUND: 10,
  /** Names tried for Keep Both. */
  ALTERNATE: 1_000,
  /** A changed listing refreshes after this long without another change. */
  REFRESH_QUIET_MILLIS: 15_000,
  /** Listings changed continuously refresh at least this often. */
  REFRESH_MILLIS: 30_000,
  /** How long a cancel or a stop waits for the answer to a request in flight. Docker allows ten seconds in all. */
  GRACE_MILLIS: 2_000
} as const

/** The job cannot go on: its journal cannot be written, or the provider is gone. Nothing more is attempted. */
class Halted extends Schema.TaggedError<Halted>()("Halted", { detail: Schema.String }) {}

/** What occupies a destination. */
interface Found extends Version {
  readonly folder: boolean
  /** Only of an object. */
  readonly header?: ObjectHeader
}

/** What one attempt at a destination came to. Undefined means that something else is there now: look again. */
type Landing =
  | {
      readonly etag: string | null
      /** What a remote has there now. Seen before anybody else here had a turn. */
      readonly now?: Found | undefined
      /** Compares the copy with its source, where the answer of the provider does not prove it. */
      readonly confirm?: (copy: Version) => Effect.Effect<void, StepFailed>
    }
  | undefined

/** The servers of one run. A remote that cannot be used fails each item that needs it. */
export type Binding = ReadonlyMap<RemoteId, Result.Result<Connection, StepFailed>>

/** What a request that was left behind has to know. */
interface Ticket {
  left: boolean
  /** The request itself went out, after every check before it. */
  sent: boolean
}

interface Run {
  readonly record: JobRecord
  readonly connection: Binding
  /** Destinations that belong to this job, so that Keep Both never picks one of them. */
  readonly claimed: Set<string>
  /** What the user has agreed to replace while the job ran, by destination. */
  readonly agreed: Map<string, Found>
  readonly asking: Semaphore.Semaphore
  /** Listings changed since the last refresh, by location. */
  readonly dirty: Map<string, Location>
  /** Every location this run changed, so that the end forces their final refresh. */
  readonly changed: Map<string, Location>
  /** Wakes the refresh loop when a change is noted. */
  readonly pulse: Latch.Latch
  /** When the first change of the current batch was noted. */
  dirtySince: number
  /** When the latest change was noted. */
  lastDirty: number
  outage: number
}

const failed = (detail: string) => new StepFailed({ detail, outage: false })

const claimOf = (place: Place) => (place._tag === "Remote" ? place.ref.key : place.name.normalize("NFC").toLowerCase())

/** The same for a name that must be free on every server, also on one that takes two spellings for one object. */
const freeOf = (place: Place) => (place._tag === "Remote" ? NormalKey(place.ref.key) : claimOf(place))

const isSameObject = Schema.toEquivalence(ObjectRef)

const matches = (expected: Version | null | undefined, found: Found) =>
  !!expected && !found.folder && IsVersion(expected, found)

/**
 * Carries out started jobs. The order of its steps is what protects data:
 *
 * 1. An intent is on disk before the request that writes, so an unknown outcome is checked and never guessed.
 * 2. A copy counts only after the destination was read back and matches.
 * 3. The delete phase is on disk only when every copy counts. One failed copy means no delete at all.
 * 4. Right before a delete the destination must still be that copy and the source still be what was copied.
 *
 * Every request that changes something is uninterruptible by itself and everything around it can be interrupted,
 * so resuming works from any point. A cancel or a stop waits a moment for the requests in flight. One that gets no
 * answer by then goes on without the job, see `patient`, and keeps its object reserved.
 */
export const MakeWorker = Effect.gen(function* () {
  const remote = yield* RemoteRepository
  const object = yield* ObjectRepository
  const path = yield* PathRepository
  const listing = yield* ListingUsecase
  const registry = yield* JobRegistry
  const budget = yield* ByteBudget
  const zone = yield* DateTime.CurrentTimeZone
  const random = yield* SecureRandom.SecureRandom
  const reader = yield* MakeReader

  const write = (run: Run, ...entry: ReadonlyArray<JournalEntry>) =>
    Effect.mapError(
      registry.write(run.record, entry),
      ({ detail }: StateError) => new Halted({ detail: `The job's record cannot be written. ${detail}` })
    )

  /** Why nobody but the owner of an earlier request without an answer may use this object now. */
  const reserved = (run: Run, ref: ObjectRef) =>
    Effect.mapError(
      registry.reserved([ref], run.record.fold.jobId),
      ({ detail }) => new Halted({ detail: `The records of other jobs cannot be read. ${detail}` })
    )
  const claim = (run: Run, ref: ObjectRef) =>
    Effect.flatMap(reserved(run, ref), (busy) => (busy === undefined ? Effect.void : failed(busy)))

  /** The record of the one request that puts this item in place, or deletes its source. */
  const attemptOf =
    (
      run: Run,
      item: ItemState,
      ticket: Ticket,
      step: JournalStep = JournalStep.TRANSFER
    ): Attempt<Halted | StepFailed> =>
    (request) => {
      const { source, target } = item.entry
      const place = step === JournalStep.DELETE ? source : target
      const going = Effect.andThen(
        Effect.sync(() => (ticket.sent = true)),
        request
      )
      const sent = OnRecord(item, (line) => write(run, line), going, { step, isLeft: () => ticket.left })
      if (place?._tag !== "Remote") return Effect.uninterruptible(sent)
      return claim(run, place.ref).pipe(
        Effect.andThen(connect(run, place.ref.remoteId)),
        Effect.flatMap((owner) => listing.write(owner, place.ref, sent)),
        Effect.uninterruptible
      )
    }

  /**
   * Runs one request in a fiber of its own, so that a cancel or a stop need not wait for a provider that has gone
   * silent. The request cannot be called back and may still work, so that fiber lives on until it ends, outside every
   * scope, and keeps the locks it holds. What it might change is reserved in the journal, which also outlives this
   * process. A request not yet sent is not sent any more. `late` runs after a request that was left behind.
   */
  const patient = <A, E>(
    run: Run,
    work: (ticket: Ticket) => Effect.Effect<A, E>,
    {
      change,
      grace = WorkConfig.GRACE_MILLIS,
      late = Effect.void
    }: {
      /** The object that the request puts in place or deletes. */
      readonly change?: { readonly item: ItemState; readonly ref: ObjectRef }
      readonly grace?: number
      readonly late?: Effect.Effect<void>
    } = {}
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const ticket: Ticket = { left: false, sent: false }
        const fiber = yield* Effect.forkDetach(Effect.interruptible(work(ticket)), { startImmediately: true })
        const leave = Effect.gen(function* () {
          fiber.interruptUnsafe()
          const ended = yield* Effect.interruptible(Fiber.await(fiber)).pipe(Effect.timeoutOption(grace))
          // Not one of an earlier run: its hour must not begin again.
          const pending = PendingOf(run.record.fold).find(
            ({ item, ref }) => item === change?.item.entry.item && isSameObject(ref, change.ref)
          )
          if (Option.isSome(ended)) {
            // Nobody else is left to say so, and after a restart it would look as if no answer had come.
            if (!pending) return
            const line = JournalEntry.cases.Answered.make({ item: pending.item, target: pending.ref })
            return yield* Effect.ignore(write(run, line))
          }
          ticket.left = true
          // Without an Intent it was not sent, and `OnRecord` does not send it any more.
          if (!change || pending) run.record.silent++
          if (pending) {
            const epoch = yield* Clock.currentTimeMillis
            const line = JournalEntry.cases.Unanswered.make({ item: pending.item, target: pending.ref, epoch })
            yield* Effect.ignore(write(run, line))
          }
          const settle = Fiber.await(fiber).pipe(
            Effect.andThen(late),
            // The listing was refreshed when the job ended, which was before this.
            Effect.andThen(
              change ? listing.invalidateNow({ ...change.ref, prefix: ParentPrefix(change.ref.key) }) : Effect.void
            )
          )
          yield* Effect.forkDetach(Watched(FaultSource.JOB)(settle))
        })
        return yield* restore(Fiber.join(fiber)).pipe(
          Effect.onInterrupt(() => leave),
          // However it ended, the provider may have changed something that a listing has to show.
          Effect.ensuring(change ? touched(run, change.ref) : Effect.void)
        )
      })
    )

  /**
   * Looks up every remote of a job, once. A run works with these connections to its end and never asks again, so a
   * remote that is edited meanwhile cannot send any part of the job to another server.
   */
  const bind = Effect.fnUntraced(function* (fold: JobFold) {
    const connection = new Map<RemoteId, Result.Result<Connection, StepFailed>>()
    for (const remoteId of new Set(fold.header ? RemoteOf(fold.header.request) : [])) {
      const found = yield* Effect.result(remote.connect(remoteId))
      if (Result.isFailure(found) && found.failure._tag === "StateError") return yield* found.failure
      connection.set(remoteId, Result.mapError(found, ToStepFailed))
    }
    const moved = Array.from(connection).some(
      ([remoteId, found]) => Result.isSuccess(found) && !IsPlanned(fold, remoteId, found.success)
    )
    return { connection, moved }
  })

  const connect = ({ connection }: Run, remoteId: RemoteId): Effect.Effect<Connection, StepFailed> => {
    const found = connection.get(remoteId)
    return found ? Effect.fromResult(found) : failed("The remote does not belong to this job.")
  }

  const touched = (run: Run, { bucket, key, remoteId }: ObjectRef) =>
    Effect.gen(function* () {
      const prefix = ParentPrefix(key)
      const location = { remoteId, bucket, prefix }
      const now = yield* Clock.currentTimeMillis
      run.dirty.set(`${remoteId}/${bucket}/${prefix}`, location)
      run.changed.set(`${remoteId}/${bucket}/${prefix}`, location)
      if (run.dirtySince === 0) run.dirtySince = now
      run.lastDirty = now
      run.pulse.openUnsafe()
    })
  /**
   * Sends the pending changes to the listings. The end of a run forces every location it changed, while a periodic
   * refresh only sends what changed since the last one.
   */
  const refresh = Effect.fnUntraced(function* (run: Run, force: boolean) {
    const location = Array.from((force ? run.changed : run.dirty).values())
    if (force) run.changed.clear()
    run.dirty.clear()
    run.dirtySince = 0
    run.lastDirty = 0
    if (location.length === 0) return
    const notify = force ? listing.invalidateNow : listing.invalidate
    yield* Effect.forEach(location, notify, { discard: true })
  })
  /** Refreshes a changed batch after it rests, and at least every `REFRESH_MILLIS` while changes continue. */
  const refreshLoop = (run: Run) =>
    Effect.gen(function* () {
      for (;;) {
        run.pulse.closeUnsafe()
        if (run.dirty.size === 0) {
          yield* run.pulse.await
          continue
        }
        const now = yield* Clock.currentTimeMillis
        const due = Math.min(
          run.lastDirty + WorkConfig.REFRESH_QUIET_MILLIS,
          run.dirtySince + WorkConfig.REFRESH_MILLIS
        )
        if (now >= due) {
          yield* refresh(run, false)
          continue
        }
        yield* Effect.timeoutOption(run.pulse.await, due - now)
      }
    })

  const moved = ({ record }: Run, { entry }: ItemState, size: number) => {
    record.moving.set(entry.item, size)
    return registry.touch(record)
  }

  const look = (run: Run, place: Place): Effect.Effect<Option.Option<Found>, StepFailed> =>
    Effect.gen(function* () {
      if (place._tag === "Remote") {
        const connection = yield* connect(run, place.ref.remoteId)
        const head = yield* object.head(connection, place.ref)
        return Option.map(head, ({ etag, header, modifiedEpoch, size }) => ({
          etag,
          size,
          modifiedEpoch,
          folder: false,
          header
        }))
      }
      const [file] = yield* path.exist(place.directory, [place.name])
      return Option.map(Option.fromUndefinedOr(file), ({ folder, modifiedEpoch, size }) => ({
        etag: null,
        size,
        modifiedEpoch,
        folder
      }))
    }).pipe(Effect.mapError(ToStepFailed))

  /** The planned source. Reading it fails when it is no longer the version that was planned. */
  const sourceEnd = Effect.fnUntraced(function* (run: Run, { entry }: ItemState) {
    const { marker, modifiedEpoch, size, source } = entry
    if (!source) return yield* failed("The item has no source.")
    if (source._tag === "Remote") {
      const connection = yield* connect(run, source.ref.remoteId)
      return End.Remote({ connection, address: source.ref, version: entry })
    }
    const { directory, name } = source
    return End.Disk({ file: { path: JoinPath(directory, name), name, folder: marker, size, modifiedEpoch } })
  })

  const targetEnd = Effect.fnUntraced(function* (run: Run, place: Place, found: Version) {
    if (place._tag === "Remote") {
      const connection = yield* connect(run, place.ref.remoteId)
      return End.Remote({ connection, address: place.ref, version: found })
    }
    const file: DiskFile = {
      path: JoinPath(place.directory, place.name),
      name: place.name,
      folder: false,
      size: found.size,
      modifiedEpoch: found.modifiedEpoch
    }
    return End.Disk({ file })
  })

  const sameRemote = ({ source, target }: ItemState["entry"]) =>
    source?._tag === "Remote" && target?._tag === "Remote" && source.ref.remoteId === target.ref.remoteId

  /** The metadata that a copy must end up with. */
  const headerFor = Effect.fnUntraced(function* (run: Run, item: ItemState) {
    const { source } = item.entry
    if (source?._tag === "Remote") return (yield* headSource(run, item)).header
    const header: ObjectHeader = { contentType: ContentTypeOf(source ? PlaceName(source) : ""), metadata: {} }
    return header
  })

  /**
   * Whether an object that appeared after an unknown outcome is our copy: the same bytes with the same metadata. That
   * can be told only while nobody else may write there, so under the lock of the request or while it is reserved.
   */
  const isOurs = Effect.fnUntraced(function* (run: Run, item: ItemState, place: Place, found: Found) {
    const { entry } = item
    if (found.folder || found.size !== entry.size) return false
    if (found.header && !IsSameHeader(yield* headerFor(run, item), found.header)) return false
    if (entry.size === 0) return true
    if (sameRemote(entry) && found.etag === entry.etag) return true
    const [left, right] = [yield* sourceEnd(run, item), yield* targetEnd(run, place, found)]
    return yield* reader.same(left, right, entry.size, TransferLimit.PART)
  })

  /**
   * Sends one write until its outcome is known. When a request that left us got no clear answer, now or in an earlier
   * run, the destination is read: our copy means done, nothing or the old object means send again, and anything else
   * belongs to someone else. A failed look before the request leaves no such doubt.
   */
  const deliver = (
    run: Run,
    item: ItemState,
    place: Place,
    old: Found | undefined,
    send: Effect.Effect<NonNullable<Landing>, StepCause | StepFailed | Halted>
  ): Effect.Effect<Landing, StepFailed | Halted> =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis
      for (let attempt = 0; ; attempt++) {
        const sent = yield* Effect.result(send)
        if (Result.isSuccess(sent)) return sent.success
        const error = sent.failure
        // Also a look that failed under the lock of the write. It has been tried again there, and now that the lock is
        // released, an equal object may be anyone's.
        if (error._tag === "Halted" || error._tag === "StepFailed") return yield* error
        const taken =
          error._tag === "ObjectConflict" ||
          error._tag === "ObjectChanged" ||
          (error._tag === "DiskError" && error.reason === DiskReason.EXISTS)
        if (item.attempted) {
          const found = yield* look(run, place)
          if (Option.isSome(found) && !matches(old, found.value)) {
            // For a remote `under` has looked already, when nobody else could have come in between.
            const ours = place._tag === "Disk" && (yield* isOurs(run, item, place, found.value))
            return ours ? { etag: found.value.etag } : undefined
          }
        }
        if (taken) {
          // Source and destination may have the same key in two buckets, so only a look tells which one changed.
          yield* checkSource(run, item)
          return undefined
        }
        if (
          !IsTransient(error) ||
          attempt >= RetryConfig.ATTEMPTS - 1 ||
          (yield* Clock.currentTimeMillis) - started >= TransferLimit.WRITE_MILLIS
        ) {
          return yield* ToStepFailed(error)
        }
        yield* Pause(attempt)
      }
    })

  /**
   * Holds these objects for one write and for the look at what it left, so that what is found there is ours. After an
   * unclear answer that needs more: this very request was sent, right after a look that found the name free, or the
   * name has been reserved for us since. An equal object found otherwise may be anyone's.
   */
  const under = <E extends StepCause | StepFailed | Halted>(
    run: Run,
    item: ItemState,
    place: Extract<Place, { readonly _tag: "Remote" }>,
    old: Found | undefined,
    ticket: Ticket,
    held: ReadonlyArray<ObjectAddress>,
    request: Effect.Effect<{ readonly etag: string | null }, E>
  ) =>
    registry.alone(
      held,
      Effect.gen(function* () {
        const sent = yield* Effect.result(request)
        if (Result.isSuccess(sent)) {
          const { etag } = sent.success
          const seen = yield* Effect.result(look(run, place))
          const now = Result.isSuccess(seen) ? Option.getOrUndefined(seen.success) : undefined
          if (now?.etag !== etag || now.size !== item.entry.size) yield* answered(run, item, place.ref)
          return Result.isSuccess(seen) ? { etag, now } : yield* seen.failure
        }
        const error = sent.failure
        if (error._tag === "Halted" || error._tag === "StepFailed") return yield* error
        const kept = IsHeld(run.record.fold, item.entry.item, place.ref, yield* Clock.currentTimeMillis)
        if (!item.attempted || !(kept || (ticket.sent && !IsRefusal(error)))) return yield* error
        const now = Option.getOrUndefined(yield* look(run, place))
        const ours = now && !matches(old, now) && (yield* isOurs(run, item, place, now))
        return ours ? { etag: now.etag, now } : yield* error
      })
    )

  /**
   * Goes on record as soon as a copy cannot be verified, since no Done follows that would say so. After a restart the
   * request would look like one without an answer, and an equal object that somebody puts there later like our copy.
   */
  const answered = (run: Run, { entry: { item } }: ItemState, target: ObjectRef) =>
    write(run, JournalEntry.cases.Answered.make({ item, target }))

  const headSource = Effect.fnUntraced(function* (run: Run, { entry }: ItemState) {
    const { source } = entry
    if (source?._tag !== "Remote") return yield* failed("The item has no source object.")
    const connection = yield* connect(run, source.ref.remoteId)
    const head = yield* Effect.mapError(object.head(connection, source.ref), ToStepFailed)
    if (Option.isNone(head)) return yield* failed("The source no longer exists.")
    if (!IsVersion(entry, head.value)) return yield* failed("The source changed after you confirmed.")
    return head.value
  })
  const checkSource = (run: Run, item: ItemState) =>
    item.entry.source?._tag === "Remote" ? Effect.asVoid(headSource(run, item)) : Effect.void

  /** The upload to continue, with the parts that both the journal and the provider know. */
  const openUpload = Effect.fnUntraced(function* (
    run: Run,
    item: ItemState,
    connection: Connection,
    target: ObjectRef,
    header: ObjectHeader,
    partSize: number
  ) {
    const { upload } = item
    // Parts belong to the one object they were sent for.
    if (upload && isSameObject(upload.target, target)) {
      const address = { ...upload.target, uploadId: upload.uploadId }
      const listed = yield* object.listPart(connection, address).pipe(
        Effect.catchIf(
          (error) => error.reason === ProviderReason.NO_SUCH_UPLOAD,
          () => Effect.undefined
        ),
        Effect.mapError(ToStepFailed)
      )
      if (listed) {
        // A part without its journal line may hold bytes nobody checked.
        const part = listed.filter(({ etag, number, size }) => {
          const known = upload.part.get(number)
          return known?.etag === etag && known.size === size
        })
        return { address, part: new Map(part.map((one) => [one.number, one])), partSize: upload.partSize }
      }
    } else if (upload) yield* abort(run, item)

    const created = yield* patient(run, (ticket) =>
      object.createUpload(connection, { ...target, header }).pipe(
        // Losing the id between these two steps would leave parts nobody can find again. When the job has gone on
        // without it, only this fiber knows it.
        Effect.tap(({ uploadId }) => {
          const line = JournalEntry.cases.Multipart.make({ item: item.entry.item, uploadId, target, partSize })
          const drop = Effect.ignore(object.abortUpload(connection, { ...target, uploadId }))
          return ticket.left ? drop : Effect.tapError(write(run, line), () => drop)
        }),
        Effect.uninterruptible,
        RetryWrite,
        Effect.mapError((error) => (error._tag === "Halted" ? error : ToStepFailed(error)))
      )
    )
    return { address: created, part: new Map<number, UploadedPart>(), partSize }
  })

  /** Ends an unfinished multipart upload, so that its parts stop using space. */
  const abort = Effect.fnUntraced(function* (run: Run, item: ItemState, grace?: number) {
    const { upload } = item
    if (!upload) return
    const connection = yield* connect(run, upload.target.remoteId)
    const address = { ...upload.target, uploadId: upload.uploadId }
    const work = Effect.uninterruptible(object.abortUpload(connection, address))
    yield* Effect.mapError(
      patient(run, () => work, grace === undefined ? {} : { grace }),
      ToStepFailed
    )
    item.upload = undefined
  })

  const sendPart = <R>(
    run: Run,
    item: ItemState,
    send: Effect.Effect<UploadedPart, StepCause | StepFailed, R>,
    size: number
  ) =>
    Effect.uninterruptible(send).pipe(
      Effect.mapError(ToStepFailed),
      Effect.filterOrFail(
        (part) => part.size === size,
        () => failed("The provider stored a part of the wrong size.")
      ),
      Effect.tap((part) => write(run, JournalEntry.cases.Part.make({ item: item.entry.item, ...part })))
    )

  /** Sends an item to a remote in the way its size and source ask for. */
  const upload = Effect.fnUntraced(function* (
    run: Run,
    item: ItemState,
    place: Extract<Place, { readonly _tag: "Remote" }>,
    old: Found | undefined
  ) {
    const { entry } = item
    const { size } = entry
    const { ref } = place
    const connection = yield* connect(run, ref.remoteId)
    const expect = old ? Expectation.Present({ version: old }) : Expectation.Absent()
    const change = { item, ref }
    const source = yield* sourceEnd(run, item)
    const inside = source._tag === "Remote" && sameRemote(entry)

    if (inside && size <= TransferLimit.COPY_SINGLE) {
      const input = { source: source.address, version: source.version, target: ref, expect }
      const copy = (ticket: Ticket) =>
        under(
          run,
          item,
          place,
          old,
          ticket,
          [source.address, ref],
          object.copy(connection, { ...input, attempt: attemptOf(run, item, ticket) })
        )
      return yield* deliver(run, item, place, old, patient(run, copy, { change }))
    }

    const header = yield* headerFor(run, item)
    /** Digests of what was read, to compare with what the other remote stored. */
    const known = new Map<number, string>()
    const remember = (start: number, byte: Uint8Array) =>
      source._tag === "Remote"
        ? Effect.map(reader.digestOf(byte), (digest) => void known.set(start, digest))
        : Effect.void

    if (!inside && size <= TransferLimit.PART) {
      const range = { start: 0, end: size - 1 }
      const copy = Effect.fnUntraced(function* (ticket: Ticket) {
        const attempt = attemptOf(run, item, ticket)
        // An empty file is read as well, because reading is what finds out that it is no longer empty.
        const empty = entry.marker || (size === 0 && source._tag === "Remote")
        const byte = empty ? new Uint8Array() : yield* reader.take(source, range)
        yield* remember(0, byte)
        return yield* object.write(connection, { ...ref, byte, header, expect, attempt })
      })
      // The object first and its bytes second: whoever holds bytes waits for nobody.
      const landing = yield* deliver(
        run,
        item,
        place,
        old,
        patient(run, (ticket) => under(run, item, place, old, ticket, [ref], budget.within(size, copy(ticket))), {
          change
        })
      )
      return checked(run, item, place, source, landing, known, TransferLimit.PART)
    }

    const wanted = PartSize(size, inside ? WorkConfig.COPY_PART : TransferLimit.PART)
    if (!inside && wanted > budget.limit) {
      return yield* failed("The object is too large to pass through this server.")
    }
    const { address, part, partSize } = yield* openUpload(run, item, connection, ref, header, wanted)
    let done = 0
    yield* Effect.scoped(
      Effect.gen(function* () {
        const pool = yield* MakePartPool(inside ? 0 : partSize, WorkConfig.PART_CONCURRENCY)
        yield* Effect.forEach(
          Cut(size, partSize),
          (range, index) =>
            Effect.gen(function* () {
              const number = index + 1
              const length = RangeSize(range)
              if (part.get(number)?.size !== length) {
                const send = inside
                  ? sendPart(
                      run,
                      item,
                      object.copyPart(connection, {
                        source: source.address,
                        version: source.version,
                        target: address,
                        number,
                        range
                      }),
                      length
                    )
                  : budget.within(
                      length,
                      pool.use(length, (buffer) =>
                        Effect.gen(function* () {
                          const byte = yield* reader.take(source, range, buffer)
                          yield* remember(range.start, byte)
                          return yield* sendPart(
                            run,
                            item,
                            object.uploadPart(connection, { ...address, number, byte }),
                            length
                          )
                        })
                      )
                    )
                // A part that arrives after its upload was aborted would stay there and cost money.
                const late = Effect.ignore(object.abortUpload(connection, address))
                part.set(number, yield* patient(run, () => send, { late }))
              }
              done += length
              yield* moved(run, item, done)
            }),
          { concurrency: inside ? 1 : WorkConfig.PART_CONCURRENCY, discard: true }
        )
      })
    )
    const ordered = Array.from(part.values()).sort((left, right) => left.number - right.number)
    const complete = (ticket: Ticket) =>
      under(
        run,
        item,
        place,
        old,
        ticket,
        [ref],
        object.completeUpload(connection, {
          ...address,
          part: ordered,
          expect,
          attempt: attemptOf(run, item, ticket)
        })
      )
    const landing = yield* deliver(run, item, place, old, patient(run, complete, { change }))
    return inside ? landing : checked(run, item, place, source, landing, known, partSize)
  })

  /** Has a copy from another remote read back and compared, because ETags of two remotes say nothing. */
  const checked = (
    run: Run,
    item: ItemState,
    place: Place,
    source: End,
    landing: Landing,
    known: ReadonlyMap<number, string>,
    partSize: number
  ): Landing =>
    source._tag === "Disk" || !landing
      ? landing
      : {
          ...landing,
          confirm: Effect.fnUntraced(function* (copy) {
            const end = yield* targetEnd(run, place, copy)
            if (yield* reader.same(source, end, item.entry.size, partSize, known)) return
            return yield* failed("The copy does not match its source.")
          })
        }

  const download = Effect.fnUntraced(function* (
    run: Run,
    item: ItemState,
    place: Extract<Place, { readonly _tag: "Disk" }>,
    old: Found | undefined
  ) {
    const { directory, name } = place
    const { size } = item.entry
    const source = yield* sourceEnd(run, item)
    if (source._tag !== "Remote") return yield* failed("The item has no source object.")
    let done = 0
    const save = Effect.scoped(
      Effect.gen(function* () {
        // The disk checks the count, syncs and renames, so a cut download never shows up as a file.
        const replace = old ? { size: old.size, modifiedEpoch: old.modifiedEpoch } : null
        if (size > TransferLimit.PART) {
          yield* path.saveRange(
            { directory, name, size, replace },
            Cut(size, TransferLimit.PART).map((range) => ({
              start: range.start,
              end: range.end,
              body: Effect.map(
                object.read(source.connection, { ...source.address, version: source.version, range }),
                ({ body }) =>
                  Stream.tap(body, (chunk) => {
                    done += chunk.length
                    return moved(run, item, done)
                  })
              )
            })),
            WorkConfig.PART_CONCURRENCY
          )
        } else {
          const { body } = yield* object.read(source.connection, { ...source.address, version: source.version })
          const counted = Stream.tap(body, (chunk) => {
            done += chunk.length
            return moved(run, item, done)
          })
          yield* path.save({ directory, name, size, replace }, counted)
        }
        return { etag: null }
      })
    )
    /** Only the disk itself can fail after the file is in place. A body that breaks off never gets that far. */
    const isRefusal = (error: StepCause) => error._tag !== "DiskError" || error.reason === DiskReason.EXISTS
    return yield* deliver(
      run,
      item,
      place,
      old,
      Effect.suspend(() => {
        done = 0
        return OnRecord(item, (line) => write(run, line), save, { isRefusal })
      })
    )
  })

  const finish = (run: Run, { entry }: ItemState, step: JournalStep, result: StepResult) => {
    run.record.moving.delete(entry.item)
    return write(run, JournalEntry.cases.Done.make({ item: entry.item, step, ...result }))
  }
  const fine = (copy: Version | null): StepResult => ({
    outcome: ItemOutcome.DONE,
    version: copy && { etag: copy.etag, size: copy.size, modifiedEpoch: copy.modifiedEpoch },
    detail: ""
  })

  /** Shows one conflict and waits for its answer. Other items go on meanwhile. */
  const ask = (run: Run, { entry }: ItemState, place: Place, found: Found) => {
    const { record } = run
    const { fold } = record
    const before = fold.blanket
    return run.asking.withPermit(
      Effect.gen(function* () {
        // An answer for every item was given while this one waited its turn.
        if (fold.blanket !== before) return
        const answer = yield* Deferred.make<ConflictChoice>()
        const questionId = QuestionId.make(yield* random.uuidV4())
        const targetModified = yield* ToMoment(found.modifiedEpoch)
        record.question = {
          conflict: {
            questionId,
            item: entry.item,
            name: PlaceName(place),
            sourceSize: entry.size,
            targetSize: found.size,
            targetModified
          },
          answer
        }
        // Not in the journal: after a restart every unfinished job is interrupted anyway.
        fold.state = JobState.WAITING
        record.untimed = true
        yield* registry.touch(record)
        yield* Deferred.await(answer)
        run.agreed.set(claimOf(place), found)
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            record.question = undefined
            if (fold.state === JobState.WAITING) fold.state = JobState.RUNNING
            return registry.touch(record)
          })
        ),
        Effect.provideService(DateTime.CurrentTimeZone, zone)
      )
    )
  }

  /** Gives an item a free name beside the occupied one, on disk before it is used. */
  const rename = Effect.fnUntraced(function* (run: Run, { entry }: ItemState, place: Place) {
    for (let serial = 2; serial < WorkConfig.ALTERNATE; serial++) {
      let next: Place
      if (place._tag === "Disk") next = { ...place, name: AlternateName(place.name, serial, (text) => text) }
      else {
        const key = Schema.decodeOption(ObjectKey)(AlternateName(place.ref.key, serial))
        if (Option.isNone(key)) return yield* failed("The new name would be too long.")
        next = { ...place, ref: { ...place.ref, key: key.value } }
      }
      const claim = freeOf(next)
      if (run.claimed.has(claim)) continue
      // Claimed before looking, because another item may be choosing at the same moment.
      run.claimed.add(claim)
      // A name that looks free may still get its object from a request that was never answered.
      if (next._tag === "Remote" && (yield* reserved(run, next.ref)) !== undefined) continue
      if (Option.isNone(yield* look(run, next))) return yield* write(run, { ...entry, target: next, existing: null })
    }
    return yield* failed("No free name was found.")
  })

  const transfer = Effect.fnUntraced(function* (run: Run, item: ItemState) {
    const { fold } = run.record
    for (let round = 0; round < WorkConfig.ROUND;) {
      const { entry } = item
      const { target } = entry
      if (!target) return yield* failed("The item has no destination.")
      // What a look shows now, somebody else's late write may still replace.
      if (target._tag === "Remote") yield* claim(run, target.ref)
      const seen = Option.getOrUndefined(yield* look(run, target))
      const land = (copy: Version | null) =>
        Effect.suspend(() =>
          Effect.andThen(
            target._tag === "Remote" ? touched(run, target.ref) : Effect.void,
            finish(run, item, JournalStep.TRANSFER, fine(copy))
          )
        )

      if (seen) {
        // The provider may have finished what an earlier attempt could not confirm. Once the name was free for others,
        // an equal object may be theirs, and only the user can tell.
        const old = matches(entry.existing, seen)
        const held = target._tag === "Disk" || IsHeld(fold, entry.item, target.ref, yield* Clock.currentTimeMillis)
        if (item.attempted && held && !old && (yield* isOurs(run, item, target, seen))) {
          yield* abort(run, item)
          return yield* land(seen)
        }
        // Two folders of one name become one, so an existing marker is as good as ours.
        if (entry.marker && (seen.folder || (target._tag === "Remote" && seen.size === 0))) return yield* land(seen)

        const choice = item.choice ?? fold.blanket ?? fold.started?.conflict ?? ConflictPolicy.ASK
        if (choice === ConflictPolicy.SKIP) {
          // Its result line ends the item, and nobody would look for the parts afterwards.
          yield* abort(run, item)
          return yield* finish(run, item, JournalStep.TRANSFER, {
            outcome: ItemOutcome.SKIPPED,
            version: null,
            detail: "The destination already exists."
          })
        }
        if (choice === ConflictPolicy.KEEP_BOTH) {
          if (entry.marker) return yield* failed("Something else has the name of this folder.")
          yield* rename(run, item, target)
          round++
          continue
        }
        // Asked or not, a folder is never replaced by a file.
        if (seen.folder && choice === ConflictPolicy.REPLACE) return yield* failed("A folder has this name.")
        // Replace covers what the user saw. An object that came or changed later is a new question.
        if (choice === ConflictPolicy.ASK || !(old || matches(run.agreed.get(claimOf(target)), seen))) {
          yield* ask(run, item, target, seen)
          continue
        }
      }

      round++
      if (entry.marker && target._tag === "Disk") {
        yield* Effect.mapError(path.makeFolder(target.directory, target.name), ToStepFailed)
        return yield* land(null)
      }
      const landing =
        target._tag === "Remote" ? yield* upload(run, item, target, seen) : yield* download(run, item, target, seen)
      if (!landing) continue
      if (target._tag === "Disk") return yield* land(null)
      const { now } = landing
      if (now?.etag !== landing.etag || now.size !== entry.size) {
        return yield* failed("The copy could not be verified.")
      }
      if (landing.confirm) {
        yield* Effect.tapError(landing.confirm(now), () => answered(run, item, target.ref))
      }
      return yield* land(now)
    }
    return yield* failed("The destination kept changing.")
  })

  /** The copy that makes a source needless. Fails when it is not there exactly as it was verified. */
  const safeCopy = Effect.fnUntraced(function* (run: Run, { entry, transfer }: ItemState, source: ObjectRef) {
    const { target } = entry
    if (target?._tag !== "Remote" || transfer?.outcome !== ItemOutcome.DONE || !transfer.version) {
      return yield* failed("The copy was not verified.")
    }
    const [from, to] = [yield* connect(run, source.remoteId), yield* connect(run, target.ref.remoteId)]
    if (object.locate(from, source) === object.locate(to, target.ref)) {
      return yield* failed("Source and destination are the same.")
    }
    const copy = yield* Effect.mapError(object.head(to, target.ref), ToStepFailed)
    if (Option.isNone(copy)) return yield* failed("The copy is no longer there.")
    // Also when it looks like our own copy, written once more by a request that was late. Nobody can tell.
    if (!IsVersion(transfer.version, copy.value)) {
      return yield* failed("The copy has changed since it was verified, so the original stays.")
    }
    yield* claim(run, target.ref)
    return copy.value
  })

  /** Compares both ends with the source seen by the very look that its delete relies on. */
  const accept = Effect.fnUntraced(function* ({ entry }: ItemState, copy: ObjectHead, own: ObjectHead) {
    const { source, target } = entry
    if (source?._tag !== "Remote" || target?._tag !== "Remote") return yield* failed("The copy was not verified.")
    const [from, to] = [source.ref, target.ref]
    // Two remotes may be two names of one bucket, and two spellings two names of one object on a server that nobody
    // told to be R2. Deleting the source would then delete the copy.
    const apart = sameRemote(entry) && from.bucket !== to.bucket
    if (!apart && NormalKey(from.key) === NormalKey(to.key) && IsVersion(own, copy)) {
      return yield* failed("Source and destination look like the same object.")
    }
    // Someone may have written the same bytes with other metadata within the same second, which no version shows.
    // Providers give a new folder different types, which mean nothing.
    const { contentType: _, ...plain } = own.header
    if (!Carries(entry.marker ? plain : own.header, copy.header)) {
      return yield* failed("The copy does not have all the metadata of its source.")
    }
  })

  const remove = Effect.fnUntraced(function* (run: Run, item: ItemState) {
    const { entry } = item
    const { source } = entry
    const kind = run.record.fold.header?.kind
    if (source?._tag !== "Remote") return yield* failed("The item has no source object.")
    const { ref } = source
    const connection = yield* connect(run, ref.remoteId)
    // A missing object is no answer to an earlier delete, which may still remove what comes there next.
    const gone = Effect.suspend(() =>
      Effect.andThen(touched(run, ref), finish(run, item, JournalStep.DELETE, fine(null)))
    )
    const { target } = entry
    // Nobody here can replace either end between the checks and the delete. Both are checked again for every try,
    // because minutes may have passed since the last one.
    const removal = (ticket: Ticket) => {
      const plain = { ...ref, version: entry, attempt: attemptOf(run, item, ticket, JournalStep.DELETE) }
      return kind === JobKind.DELETE
        ? registry.alone([ref], object.remove(connection, plain))
        : registry.alone(
            target?._tag === "Remote" ? [ref, target.ref] : [ref],
            Effect.flatMap(safeCopy(run, item, ref), (copy) =>
              object.remove(connection, { ...plain, accept: (own) => accept(item, copy, own) })
            )
          )
    }
    // Asked here already, because a request without an answer may hold its turn for minutes.
    for (const place of kind === JobKind.DELETE ? [source] : [source, target]) {
      if (place?._tag === "Remote") yield* claim(run, place.ref)
    }
    const started = yield* Clock.currentTimeMillis
    for (let attempt = 0; ; attempt++) {
      const removed = yield* Effect.result(patient(run, removal, { change: { item, ref } }))
      if (Result.isSuccess(removed)) return yield* gone
      if (removed.failure._tag === "Halted") return yield* removed.failure
      if (removed.failure._tag === "StepFailed") {
        const left = yield* Effect.mapError(object.head(connection, ref), ToStepFailed)
        // An earlier try may have deleted it although its answer was lost.
        return Option.isNone(left) ? yield* gone : yield* removed.failure
      }
      if (
        !IsTransient(removed.failure) ||
        attempt >= RetryConfig.ATTEMPTS - 1 ||
        (yield* Clock.currentTimeMillis) - started >= TransferLimit.WRITE_MILLIS
      ) {
        return yield* ToStepFailed(removed.failure)
      }
      yield* Pause(attempt)
    }
  })

  /** Runs one step of one item and records its failure, so that the others go on. */
  const guard = (run: Run, item: ItemState, step: JournalStep, effect: Effect.Effect<void, StepFailed | Halted>) =>
    Effect.gen(function* () {
      run.record.current = ItemName(item.entry)
      const result = yield* Effect.result(effect)
      if (Result.isFailure(result)) {
        const error = result.failure
        if (error._tag === "Halted") return yield* error
        run.outage = error.outage ? run.outage + 1 : 0
        if (run.outage >= WorkConfig.OUTAGE) return yield* new Halted({ detail: error.detail })
        // The copy of a move is safe by now; only its source is left over.
        const kept = step === JournalStep.DELETE && run.record.fold.header?.kind !== JobKind.DELETE
        const outcome = kept ? ItemOutcome.SOURCE_KEPT : ItemOutcome.FAILED
        yield* finish(run, item, step, { outcome, version: null, detail: error.detail })
      } else run.outage = 0
    })

  const sweep = (run: Run, item: ReadonlyArray<ItemState>, step: JournalStep) =>
    Effect.forEach(
      item,
      (one) => guard(run, one, step, step === JournalStep.TRANSFER ? transfer(run, one) : remove(run, one)),
      { concurrency: JobLimit.CONCURRENCY, discard: true }
    )

  const work = Effect.fnUntraced(function* (run: Run) {
    const { fold } = run.record
    const kind = fold.header?.kind
    const moves = kind === JobKind.MOVE || kind === JobKind.RENAME
    const plain = fold.item.filter(({ entry }) => !entry.marker)
    const marker = fold.item.filter(({ entry }) => entry.marker)

    if (fold.phase === JobPhase.TRANSFER) {
      for (const group of [plain, marker]) {
        const waiting = group.filter((item) => !item.transfer)
        yield* sweep(run, waiting, JournalStep.TRANSFER)
      }
      if (!moves || fold.tally.failed > 0) return
      const safe = fold.item.every(
        ({ transfer }) => transfer?.outcome === ItemOutcome.DONE || transfer?.outcome === ItemOutcome.SKIPPED
      )
      if (!safe) return yield* new Halted({ detail: "Some copies were not verified, so nothing was deleted." })
      yield* write(run, JournalEntry.cases.Phase.make({ phase: JobPhase.DELETE }))
    }
    // A folder's marker goes after everything in it, so a stop half way leaves the folder visible.
    for (const group of [plain, marker]) {
      const waiting = group.filter(
        ({ removal, transfer }) => !removal && (kind === JobKind.DELETE || transfer?.outcome === ItemOutcome.DONE)
      )
      yield* sweep(run, waiting, JournalStep.DELETE)
    }
  })

  const summary = ({ record }: Run) => {
    const { failed, kept } = record.fold.tally
    const items = (count: number) => (count === 1 ? "1 item" : `${count} items`)
    if (failed > 0) {
      const kind = record.fold.header?.kind
      const moves = kind === JobKind.MOVE || kind === JobKind.RENAME
      return `${items(failed)} failed.${moves ? " Nothing was deleted." : ""}`
    }
    return kept > 0 ? `${items(kept)} copied, but the original stayed.` : undefined
  }

  const makeRun = (record: JobRecord, connection: Binding): Effect.Effect<Run> =>
    Effect.gen(function* () {
      const [asking, pulse] = yield* Effect.all([Semaphore.make(1), Latch.make()])
      return {
        record,
        connection,
        claimed: new Set(record.fold.item.flatMap(({ entry }) => (entry.target ? [freeOf(entry.target)] : []))),
        agreed: new Map(),
        asking,
        dirty: new Map(),
        changed: new Map(),
        pulse,
        dirtySince: 0,
        lastDirty: 0,
        outage: 0
      }
    })

  return {
    /** `moved` when a remote leads to another server than the job was planned for. */
    bind,
    /** Works until the job is settled. An interruption leaves it as it is, for `abort` or the next start. */
    run: Effect.fnUntraced(function* (record: JobRecord, connection: Binding) {
      const run = yield* makeRun(record, connection)
      const begin = Effect.mapError(
        registry.enter(record, JobState.RUNNING),
        ({ detail }) => new Halted({ detail: `The job's record cannot be written. ${detail}` })
      )
      const result = yield* Effect.result(Effect.andThen(begin, Effect.raceFirst(work(run), refreshLoop(run)))).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            record.current = null
            record.moving.clear()
            return refresh(run, true)
          })
        )
      )
      const detail = Result.isFailure(result) ? result.failure.detail : summary(run)
      const state = detail === undefined ? JobState.SUCCEEDED : JobState.FAILED
      yield* registry.enter(record, state, detail).pipe(
        Effect.catch(() =>
          Effect.suspend(() => {
            // The disk refuses even this. The job is over all the same, and after a restart it is interrupted.
            record.fold.state = JobState.FAILED
            record.fold.detail = detail ?? "The job's record cannot be written."
            return registry.touch(record)
          })
        )
      )
    }),
    /**
     * Aborts every unfinished multipart upload of a job that is not running. Tries all of them and returns the
     * first failure as text.
     */
    abort: Effect.fnUntraced(function* (record: JobRecord) {
      const open = record.fold.item.filter(({ upload }) => upload !== undefined)
      if (open.length === 0) return undefined
      const bound = yield* Effect.result(bind(record.fold))
      if (Result.isFailure(bound)) return bound.failure.detail
      if (bound.success.moved) return "The remote leads to another server than when this job was planned."
      const run = yield* makeRun(record, bound.success.connection)
      let left: string | undefined
      for (const item of open) {
        const result = yield* Effect.interruptible(abort(run, item, 0)).pipe(
          Effect.result,
          Effect.timeoutOption(WorkConfig.GRACE_MILLIS)
        )
        // The others would wait just as long. The journal keeps them for the next try.
        if (Option.isNone(result)) return "The provider did not answer."
        if (Result.isFailure(result.value)) left ??= result.value.failure.detail
      }
      return left
    })
  }
})
