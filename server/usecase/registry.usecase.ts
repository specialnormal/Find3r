import { Clock, Context, DateTime, Effect, Layer, Semaphore, type Deferred, type Fiber, Stream } from "effect"

import { StateReason } from "@/shared/config/error.config"
import { JobKind, JobLimit, JobState } from "@/shared/config/job.config"
import type { ConflictChoice } from "@/shared/config/transfer.config"
import { StateError } from "@/shared/dto/error.dto"
import type { Job, JobId, JobQuestion } from "@/shared/dto/job.dto"
import { NormalKey } from "@/shared/dto/key.dto"

import { JournalEntry, ToLine } from "../entity/job.entity"
import { ToMoment } from "../entity/moment.entity"
import type { ObjectAddress } from "../entity/object.entity"
import { JobRepository } from "../repository/job.repository"
import { ActionOf, ApplyEntry, EmptyFold, IsActive, ReadJournal, type JobFold } from "./journal.usecase"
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
}

export interface JobRegistryInterface {
  /** Every job and plan. The first call reads the journals; it is tried again after a failure. */
  readonly all: Effect.Effect<ReadonlyArray<JobRecord>, StateError>
  readonly find: (jobId: JobId) => Effect.Effect<JobRecord | undefined, StateError>
  /** Writes a complete journal, then shows the job. An interrupted or failed write leaves nothing. */
  readonly create: (jobId: JobId, entry: ReadonlyArray<JournalEntry>) => Effect.Effect<JobRecord, StateError>
  /** Makes lines durable and only then applies them, so memory never runs ahead of the disk. */
  readonly write: (record: JobRecord, entry: ReadonlyArray<JournalEntry>) => Effect.Effect<void, StateError>
  readonly enter: (record: JobRecord, state: JobState, detail?: string) => Effect.Effect<void, StateError>
  /** Announces a change that is not in the journal, such as progress. */
  readonly touch: (record: JobRecord) => Effect.Effect<void>
  readonly drop: (record: JobRecord) => Effect.Effect<void, StateError>
  /** Commands for one job run one at a time, whichever usecase they come from. */
  readonly exclusive: <A, E, R>(jobId: JobId, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /**
   * One change of an object at a time, whichever job or upload makes it: the last look and the change behind it are
   * one step for everyone here, also on a provider that ignores conditions. Name every object that the change relies
   * on. They are taken in one order, so that two callers cannot wait for each other. A bucket goes by its name alone,
   * since two remotes may be one server, and a key by its normal form, since that may be one object. Never nest it, and never ask for it while holding bytes of the budget.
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
        silent: 0
      }
      held.set(fold.jobId, record)
      return record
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
    yield* Effect.forEach(found, adopt, { discard: true })
    loaded = true
  }).pipe(gate.withPermit)

  const touch = (record: JobRecord) => Effect.andThen(record.signal.bump, signal.bump)

  const write = (record: JobRecord, entry: ReadonlyArray<JournalEntry>) =>
    Effect.suspend(() =>
      record.fold.damaged
        ? // What the damage hides is not known, so nothing may be written behind it.
          Effect.fail(new StateError({ reason: StateReason.WRITE, detail: "The job's record is damaged." }))
        : job.append(record.fold.jobId, ToLine(entry, record.fold.seq))
    ).pipe(
      Effect.catchTag("JobNotFound", () =>
        Effect.fail(new StateError({ reason: StateReason.WRITE, detail: "The job's record is missing." }))
      ),
      Effect.andThen(
        Effect.suspend(() => {
          for (const line of entry) ApplyEntry(record.fold, line)
          return touch(record)
        })
      ),
      record.gate.withPermit,
      Effect.uninterruptible
    )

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

  const all = Effect.map(load, () => Array.from(held.values()))
  const list = Effect.flatMap(all, (record) => {
    const epoch = ({ fold }: JobRecord) => fold.started?.epoch ?? fold.header?.epoch ?? 0
    const started = record
      .filter(({ fold }) => fold.state !== JobState.PLANNED)
      .sort((left, right) => epoch(right) - epoch(left) || right.serial - left.serial)
    return Effect.forEach(started, view)
  })

  return JobRegistry.of({
    all,
    find: (jobId) => Effect.map(load, () => held.get(jobId)),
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
            Effect.tap(touch)
          )
        )
      }),
    write,
    enter: (record, state, detail) =>
      Effect.flatMap(Clock.currentTimeMillis, (epoch) =>
        write(record, [JournalEntry.cases.State.make({ state, detail: detail ?? null, epoch })])
      ),
    touch,
    drop: (record) =>
      job.remove(record.fold.jobId).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            held.delete(record.fold.jobId)
            return touch(record)
          })
        ),
        Effect.uninterruptible
      ),
    exclusive: (jobId, effect) => mutex.run(jobId, effect),
    alone: (object, effect) =>
      Array.from(new Set(object.map(({ bucket, key }) => `${bucket}/${NormalKey(key)}`)))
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
