import { Clock, Context, DateTime, Effect, Layer, Semaphore, type Deferred, type Fiber, Stream } from "effect"

import { StateReason } from "@/shared/config/error.config"
import { ItemOutcome, JobKind, JobLimit, JobState, JournalStep } from "@/shared/config/job.config"
import type { ConflictChoice } from "@/shared/config/transfer.config"
import { StateError } from "@/shared/dto/error.dto"
import type { Job, JobId, JobQuestion } from "@/shared/dto/job.dto"
import { DisplayKey } from "@/shared/dto/key.dto"

import { JournalEntry, ToLine } from "../entity/job.entity"
import { ToMoment } from "../entity/moment.entity"
import type { ObjectAddress } from "../entity/object.entity"
import { Count, CountFile, Elapsed, Time, TimeName, TrafficDirection, UsageName } from "../entity/report.entity"
import { JobRepository } from "../repository/job.repository"
import {
  ActionOf,
  ApplyEntry,
  EmptyFold,
  IsActive,
  Lose,
  ObjectName,
  OwedBy,
  PendingOf,
  ReadJournal,
  ReservedBy,
  type JobFold
} from "./journal.usecase"
import { Follow, MakeFlight, MakeMutex, MakeSignal, type Flight, type Signal } from "./signal.usecase"

/** A job in memory: what its journal says, plus what only a running process knows. */
export interface JobRecord {
  readonly fold: JobFold
  readonly signal: Signal
  readonly serial: number
  /** The question a waiting job shows, and where its answer goes. */
  question: { readonly conflict: JobQuestion; readonly answer: Deferred.Deferred<ConflictChoice> } | undefined
  current: string | null
  /** Bytes moved of items in progress, by item number. */
  readonly moving: Map<number, number>
  worker: Fiber.Fiber<void> | undefined
  /** The requests of a browser upload that are on their way. */
  readonly flight: Flight
  /** Lines get their numbers, reach the disk and count in memory in one order. */
  readonly gate: Semaphore.Semaphore
  /** When the browser of an upload was last heard. Undefined until the first look after a start. */
  heard: number | undefined
  /** A dismissal failed to abort an upload once. The user may insist. */
  warned: boolean
  /** Requests that a cancel left behind because the provider did not answer them. */
  silent: number
  /** When it began to run, as `Elapsed` tells it. */
  began: number | undefined
  /** It also waited for an answer, or was taken up again, so from its start to its end is not how long it took. */
  untimed: boolean
}

export interface JobRegistryInterface {
  /** Every job and plan. The first call reads the journals; it is tried again after a failure. */
  readonly all: Effect.Effect<ReadonlyArray<JobRecord>, StateError>
  readonly find: (jobId: JobId) => Effect.Effect<JobRecord | undefined, StateError>
  /** Whether a record of this id exists, also one of a dismissed job. */
  readonly has: (jobId: JobId) => Effect.Effect<boolean, StateError>
  /** Writes a complete journal, then shows the job. An interrupted or failed write leaves nothing. */
  readonly create: (jobId: JobId, entry: ReadonlyArray<JournalEntry>) => Effect.Effect<JobRecord, StateError>
  /**
   * Makes lines durable and only then applies them, so memory never runs ahead of the disk. Only that a request got no
   * answer counts even when the disk refuses it, and is written with the next lines.
   */
  readonly write: (record: JobRecord, entry: ReadonlyArray<JournalEntry>) => Effect.Effect<void, StateError>
  /** Changes the state. Once a job has ended, each request that is still open counts as answered. */
  readonly enter: (record: JobRecord, state: JobState, detail?: string) => Effect.Effect<void, StateError>
  /** Announces a change that is not in the journal, such as progress. */
  readonly touch: (record: JobRecord) => Effect.Effect<void>
  /**
   * Forgets a job. While it still reserves an object, its record stays on disk and is only hidden; `forget` removes it
   * later.
   */
  readonly drop: (record: JobRecord) => Effect.Effect<void, StateError>
  /** Removes the records of dropped jobs that reserve nothing any more. */
  readonly forget: Effect.Effect<void, StateError>
  /**
   * Says why one of these objects must not be written now: a request that never got an answer may still write or
   * delete it, whatever a look shows. Undefined when all are free. A job does not stand in its own way. Ask it again
   * inside `alone`, right before the request.
   */
  readonly reserved: (
    object: ReadonlyArray<ObjectAddress>,
    own?: JobId
  ) => Effect.Effect<string | undefined, StateError>
  /** Commands for one job run one at a time, whichever usecase they come from. */
  readonly exclusive: <A, E, R>(jobId: JobId, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /**
   * One change of an object at a time, whichever job or upload makes it: the last look and the change behind it are
   * one step for everyone here, also on a provider that ignores conditions. Name every object that the change relies
   * on. They go by `ObjectName` and are taken in one order, so that two callers cannot wait for each other. Never nest
   * it, and never ask for it while holding bytes of the budget.
   */
  readonly alone: <A, E, R>(
    object: ReadonlyArray<ObjectAddress>,
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R>
  readonly view: (record: JobRecord) => Effect.Effect<Job>
  /** Started jobs, newest first. */
  readonly list: Effect.Effect<ReadonlyArray<Job>, StateError>
  readonly feed: Stream.Stream<ReadonlyArray<Job>, StateError>
}

/** The one place that holds jobs. `JobUsecase` and `TransferUsecase` share it, because an upload is a job too. */
export class JobRegistry extends Context.Service<JobRegistry, JobRegistryInterface>()("find3r/JobRegistry") {}

const make = Effect.gen(function* () {
  const job = yield* JobRepository
  const zone = yield* DateTime.CurrentTimeZone
  const gate = yield* Semaphore.make(1)
  const signal = yield* MakeSignal
  const mutex = MakeMutex<JobId>()
  const changing = MakeMutex<string>()
  const held = new Map<JobId, JobRecord>()
  let loaded = false
  let closed = false
  let serial = 0

  const adopt = (fold: JobFold) =>
    Effect.map(MakeSignal, (own) => {
      const record: JobRecord = {
        fold,
        signal: own,
        serial: ++serial,
        question: undefined,
        current: null,
        moving: new Map(),
        worker: undefined,
        flight: MakeFlight(),
        gate: Semaphore.makeUnsafe(1),
        heard: undefined,
        warned: false,
        silent: 0,
        began: undefined,
        untimed: false
      }
      held.set(fold.jobId, record)
      return record
    })

  const forgetIn = Effect.fnUntraced(function* (record: Iterable<JobRecord>) {
    const now = yield* Clock.currentTimeMillis
    for (const { fold } of Array.from(record)) {
      // A folder whose end the disk refused still looks active.
      const alive = IsActive(fold) && OwedBy(fold).length === 0
      if (!fold.dismissed || alive || ReservedBy(fold, now, true).length > 0) continue
      yield* job.remove(fold.jobId)
      held.delete(fold.jobId)
    }
  })

  const load = Effect.gen(function* () {
    if (loaded) return
    const found: JobFold[] = []
    for (const jobId of yield* job.list) {
      const journal = yield* job.read(jobId).pipe(Effect.catchTag("JobNotFound", () => Effect.undefined))
      if (journal === undefined) continue
      const fold = ReadJournal(jobId, journal)
      // Planning stopped before the manifest was complete, so nobody ever confirmed it.
      if (!fold.damaged && fold.sealed === undefined) yield* job.remove(jobId)
      else found.push(fold)
    }
    yield* Effect.forEach(
      found,
      (fold) =>
        Effect.map(adopt(fold), (record) => {
          record.untimed = fold.started !== undefined
        }),
      { discard: true }
    )
    yield* Effect.ignore(forgetIn(held.values()))
    loaded = true
  }).pipe(gate.withPermit)

  const touch = (record: JobRecord) => Effect.andThen(record.signal.bump, signal.bump)

  /** Only what the user started: a new folder is written like a job, but is none. An interrupted job may still go on. */
  const countEnd = ({ began, fold: { header }, untimed }: JobRecord, state: JobState) => {
    if (!header || header.request._tag === "Folder" || state === JobState.INTERRUPTED) return Effect.void
    const attribute = { kind: header.kind, state }
    const count = Count(UsageName.JOB, attribute)
    return began === undefined || untimed
      ? count
      : Effect.andThen(
          count,
          Effect.flatMap(Elapsed, (now) => Time(TimeName.JOB, attribute, now - began))
        )
  }
  /** A file whose copy has arrived, once. What stays inside one remote does not pass through here. */
  const countItem = ({ fold }: JobRecord, line: JournalEntry) => {
    if (line._tag !== "Done" || line.step !== JournalStep.TRANSFER || line.outcome !== ItemOutcome.DONE) return []
    const item = fold.item[line.item]
    if (!item || item.entry.marker || item.transfer?.outcome === ItemOutcome.DONE) return []
    const { size, source, target } = item.entry
    const from = source?._tag === "Remote" ? source.ref.remoteId : undefined
    const to = target?._tag === "Remote" ? target.ref.remoteId : undefined
    if (from === to) return []
    return [
      ...(from === undefined ? [] : [CountFile(TrafficDirection.DOWNLOAD, size)]),
      ...(to === undefined ? [] : [CountFile(TrafficDirection.UPLOAD, size)])
    ]
  }
  const begin = (record: JobRecord) =>
    Effect.map(Elapsed, (now) => {
      if (record.began !== undefined) record.untimed = true
      record.began = now
    })

  const write = (record: JobRecord, entry: ReadonlyArray<JournalEntry>) =>
    Effect.suspend(() => {
      const line = [...OwedBy(record.fold), ...entry]
      return record.fold.damaged || closed
        ? // What the damage hides is not known, so nothing may be written behind it.
          Effect.fail(
            new StateError({
              reason: StateReason.WRITE,
              detail: closed ? "Find3r is stopping." : "The job's record is damaged."
            })
          )
        : Effect.as(job.append(record.fold.jobId, ToLine(line, record.fold.seq)), line)
    }).pipe(
      Effect.catchTag("JobNotFound", () =>
        Effect.fail(new StateError({ reason: StateReason.WRITE, detail: "The job's record is missing." }))
      ),
      Effect.flatMap((written) => {
        const ended: Effect.Effect<void>[] = []
        for (const line of written) {
          if (line._tag === "State" && IsActive(record.fold) && !IsActive(line))
            ended.push(countEnd(record, line.state))
          if (line._tag === "State" && line.state === JobState.RUNNING) ended.push(begin(record))
          ended.push(...countItem(record, line))
          ApplyEntry(record.fold, line)
        }
        return Effect.andThen(Effect.all(ended, { discard: true }), touch(record))
      }),
      Effect.tapError(() =>
        Effect.sync(() => {
          for (const line of entry) if (line._tag === "Unanswered") Lose(record.fold, line)
        })
      ),
      record.gate.withPermit,
      Effect.uninterruptible
    )

  /** What a job that has ended has to say about its requests. */
  const answered = ({ fold }: JobRecord) =>
    PendingOf(fold).map(({ item, ref }) => JournalEntry.cases.Answered.make({ item, target: ref }))

  const view = (record: JobRecord): Effect.Effect<Job> =>
    Effect.gen(function* () {
      const { fold } = record
      const { header, sealed, tally } = fold
      const moving = Array.from(record.moving.values()).reduce((total, size) => total + size, 0)
      return {
        jobId: fold.jobId,
        // Without a header nothing is known about the job except that it was there.
        kind: header?.kind ?? JobKind.COPY,
        state: fold.state,
        phase: fold.phase,
        label: header?.label ?? "Unreadable job",
        target: header?.target ?? null,
        count: sealed?.count ?? fold.item.length,
        doneCount: tally.done,
        skippedCount: tally.skipped,
        failedCount: tally.failed,
        keptCount: tally.kept,
        size: sealed?.size ?? 0,
        doneSize: tally.size + moving,
        current: IsActive(fold) ? record.current : null,
        conflict: record.question?.conflict ?? null,
        action: ActionOf(fold),
        detail: fold.detail,
        created: yield* ToMoment(fold.started?.epoch ?? header?.epoch ?? 0),
        updated: yield* ToMoment(fold.updated)
      }
    }).pipe(Effect.provideService(DateTime.CurrentTimeZone, zone))

  const isShown = ({ fold }: JobRecord) => !fold.dismissed
  const all = Effect.map(load, () => Array.from(held.values()).filter(isShown))

  const reserved: JobRegistryInterface["reserved"] = Effect.fnUntraced(
    function* (object, own) {
      yield* load
      const now = yield* Clock.currentTimeMillis
      const taken = new Map<string, number>()
      for (const { fold } of held.values()) {
        if (fold.hold.size === 0 || fold.jobId === own) continue
        for (const { ref, until } of ReservedBy(fold, now)) {
          taken.set(ObjectName(ref), Math.max(until, taken.get(ObjectName(ref)) ?? 0))
        }
      }
      if (taken.size === 0) return undefined
      const found = object.find((one) => taken.has(ObjectName(one)))
      if (!found) return undefined
      const { label } = yield* ToMoment(taken.get(ObjectName(found)) ?? now)
      return `The provider never answered an earlier change of ${DisplayKey(found.key)}, which may still happen. The name is free again after ${label}.`
    },
    Effect.provideService(DateTime.CurrentTimeZone, zone)
  )

  // A request that outlives this run must not write behind the lines of the next one.
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      closed = true
      return Effect.forEach(held.values(), (record) => record.gate.withPermit(Effect.void), { discard: true })
    })
  )
  const list = Effect.flatMap(all, (record) => {
    const epoch = ({ fold }: JobRecord) => fold.started?.epoch ?? fold.header?.epoch ?? 0
    const started = record
      .filter(({ fold }) => fold.state !== JobState.PLANNED)
      .sort((left, right) => epoch(right) - epoch(left) || right.serial - left.serial)
    return Effect.forEach(started, view)
  })

  return JobRegistry.of({
    all,
    has: (jobId) => Effect.map(load, () => held.has(jobId)),
    find: (jobId) =>
      Effect.map(load, () => {
        const found = held.get(jobId)
        return found && isShown(found) ? found : undefined
      }),
    create: (jobId, entry) =>
      Effect.gen(function* () {
        yield* load
        const fold = EmptyFold(jobId)
        for (const line of entry) ApplyEntry(fold, line)
        return yield* Effect.uninterruptibleMask((restore) =>
          restore(job.create(jobId, Stream.fromIterable(ToLine(entry)))).pipe(
            // The interruption may come after the last byte was written.
            Effect.onInterrupt(() => Effect.ignore(job.remove(jobId))),
            Effect.andThen(adopt(fold)),
            Effect.tap((record) => (fold.state === JobState.RUNNING ? begin(record) : Effect.void)),
            Effect.tap(touch)
          )
        )
      }),
    write,
    enter: (record, state, detail) =>
      Effect.flatMap(Clock.currentTimeMillis, (epoch) =>
        write(record, [
          ...(IsActive({ state }) ? [] : answered(record)),
          JournalEntry.cases.State.make({ state, detail: detail ?? null, epoch })
        ])
      ),
    touch,
    drop: (record) =>
      Effect.gen(function* () {
        const { fold } = record
        const settled = fold.damaged ? [] : answered(record)
        if (settled.length > 0) yield* write(record, settled)
        const [first] = ReservedBy(fold, yield* Clock.currentTimeMillis, true)
        if (first && !fold.damaged) {
          const epoch = yield* Clock.currentTimeMillis
          return yield* write(record, [
            JournalEntry.cases.State.make({ state: JobState.CANCELED, detail: null, epoch }),
            JournalEntry.cases.Dismissed.make({})
          ])
        }
        if (first) {
          // Nothing can be added to a damaged record, so it has to stay as it is.
          const { label } = yield* ToMoment(first.until)
          const detail = `A request of this job may still change ${DisplayKey(first.ref.key)}. Dismiss it after ${label}.`
          return yield* new StateError({ reason: StateReason.WRITE, detail })
        }
        yield* job.remove(fold.jobId)
        held.delete(fold.jobId)
        yield* touch(record)
      }).pipe(Effect.provideService(DateTime.CurrentTimeZone, zone), Effect.uninterruptible),
    forget: Effect.andThen(
      load,
      Effect.suspend(() => forgetIn(held.values()))
    ),
    reserved,
    exclusive: (jobId, effect) => mutex.run(jobId, effect),
    alone: (object, effect) =>
      Array.from(new Set(object.map(ObjectName)))
        .sort()
        .reduceRight((inner, name) => changing.run(name, inner), effect),
    view,
    list,
    feed: Follow(
      signal,
      Effect.map(list, (value) => ({ value, last: false })),
      JobLimit.PROGRESS_MILLIS
    )
  })
})

/**
 * Provide it by this one reference. Effect builds a layer once per composition, which is what lets the two
 * usecases see the same jobs.
 */
export const JobRegistryLayer = Layer.effect(JobRegistry, make)
