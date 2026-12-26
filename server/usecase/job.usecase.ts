import { Clock, Context, Deferred, Effect, Fiber, Layer, Scope, Stream } from "effect"

import { JobReason } from "@/shared/config/error.config"
import { ItemOutcome, JobKind, JobLimit, JobState } from "@/shared/config/job.config"
import { JobNotFound, JobRejected } from "@/shared/dto/error.dto"
import type { JobId } from "@/shared/dto/job.dto"
import { NormalKey } from "@/shared/dto/key.dto"
import { JoinPath, SlashPath } from "@/shared/dto/path.dto"

import type { Call } from "../entity/call.entity"
import { JournalEntry, type Place } from "../entity/job.entity"
import { FaultSource, Watched } from "../entity/report.entity"
import { ByteBudgetLayer } from "./budget.usecase"
import { IsActive, ItemName, OutcomeOf, type JobFold } from "./journal.usecase"
import { CommonPrefix, IsExpired, MakePlanner } from "./plan.usecase"
import { JobRegistry, JobRegistryLayer, type JobRecord } from "./registry.usecase"
import { Ending, Follow, MakeLane, type Territory } from "./signal.usecase"
import { MakeWorker, type Binding } from "./work.usecase"

/** Jobs run in the application's scope, never in a caller's. */
export interface JobUsecaseInterface {
  readonly plan: Call<"JobPlan">
  /** Needs a real `PathRepository`, so only the Mac helper exposes it. */
  readonly planPath: Call<"PathPlan">
  readonly start: Call<"JobStart">
  readonly list: Call<"JobList">
  readonly feed: Call<"JobFeed">
  readonly watch: Call<"JobWatch">
  readonly resolve: Call<"JobResolve">
  readonly cancel: Call<"JobCancel">
  readonly resume: Call<"JobResume">
  readonly dismiss: Call<"JobDismiss">
  readonly report: Call<"JobReport">
}

export class JobUsecase extends Context.Service<JobUsecase, JobUsecaseInterface>()("find3r/JobUsecase") {}

const reject = (reason: JobReason, detail: string) => new JobRejected({ reason, detail })

/**
 * What a job reads and changes. A bucket goes by its name alone, because two remotes may be one server: waiting
 * for nothing now and then costs less than two jobs in one folder. For the same reason the spelling of a key is ignored.
 */
const territoryOf = ({ item }: JobFold): ReadonlyArray<Territory> => {
  const group = new Map<string, string[]>()
  const add = (side: string, place: Place | null) => {
    if (!place) return
    const [name, text] =
      place._tag === "Remote"
        ? [`bucket ${place.ref.bucket}`, NormalKey(place.ref.key)]
        : // Both desktop systems ignore case, so the lane does too.
          ["disk", SlashPath(JoinPath(place.directory, place.name)).normalize("NFC").toLowerCase()]
    const slot = `${side} ${name}`
    const list = group.get(slot)
    if (list) list.push(text)
    else group.set(slot, [text])
  }
  for (const { entry } of item) {
    add("source", entry.source)
    add("target", entry.target)
  }
  return Array.from(group, ([slot, text]) => {
    const common = CommonPrefix(text)
    const place = slot.slice(slot.indexOf(" ") + 1)
    // Keep Both writes beside the destination, so the whole folder around it belongs to the job.
    return { place, prefix: slot.startsWith("target") ? common.slice(0, common.lastIndexOf("/") + 1) : common }
  })
}

const make = Effect.gen(function* () {
  const registry = yield* JobRegistry
  const { plan, planPath } = yield* MakePlanner
  const worker = yield* MakeWorker
  const scope = yield* Scope.Scope
  const lane = MakeLane()

  const need = Effect.fnUntraced(function* (jobId: JobId) {
    const record = yield* registry.find(jobId)
    return record ?? (yield* new JobNotFound({ jobId }))
  })
  /** Runs one command on a job, after the ones before it. */
  const command = <E>(jobId: JobId, act: (record: JobRecord) => Effect.Effect<void, E>) =>
    registry.exclusive(
      jobId,
      Effect.gen(function* () {
        const record = yield* need(jobId)
        yield* act(record)
        return yield* registry.view(record)
      })
    )

  /**
   * The connections of the coming run. Refuses a job whose remote has moved: on another server the same key is
   * another object, and a resumed move would delete it. A remote that is gone or broken is left to the worker, which
   * says so for each item.
   */
  const bind = Effect.fnUntraced(function* ({ fold }: JobRecord) {
    const { connection, moved } = yield* worker.bind(fold)
    if (!moved) return connection
    return yield* reject(
      JobReason.REMOTE_CHANGED,
      "A remote of this job leads to another server now. Point it back, or dismiss the job and plan it again."
    )
  })

  /** Waits for a worker that has settled its job and is only cleaning up. */
  const rest = ({ worker: fiber }: JobRecord) => (fiber ? Effect.asVoid(Fiber.await(fiber)) : Effect.void)

  /** Queues a job in the application's scope. No caller can take it down, and a shutdown writes nothing. */
  const launch = (record: JobRecord, connection: Binding, ...first: ReadonlyArray<JournalEntry>) =>
    Effect.gen(function* () {
      yield* rest(record)
      const epoch = yield* Clock.currentTimeMillis
      yield* registry.write(record, [
        ...first,
        JournalEntry.cases.State.make({ state: JobState.QUEUED, detail: null, epoch })
      ])
      // Joined right here, so jobs run in the order in which they were started.
      const { leave, ready } = lane.join(territoryOf(record.fold))
      record.worker = yield* ready.pipe(
        Effect.andThen(worker.run(record, connection)),
        Watched(FaultSource.JOB),
        Effect.catchDefect(() =>
          Effect.ignore(registry.enter(record, JobState.FAILED, "The job stopped because of an internal error."))
        ),
        Effect.ensuring(leave),
        // Started at once, so that even an immediate cancel finds the cleanup in place.
        Effect.forkIn(scope, { startImmediately: true })
      )
    }).pipe(Effect.uninterruptible)

  const start: Call<"JobStart"> = ({ conflict, count, jobId }) =>
    command(
      jobId,
      Effect.fnUntraced(function* (record) {
        const { fold } = record
        if (fold.damaged) return yield* reject(JobReason.JOURNAL_DAMAGED, "The record of this job is damaged.")
        if (fold.sealed?.count !== count) {
          return yield* reject(JobReason.COUNT_MISMATCH, "The plan has a different number of items.")
        }
        // An answer got lost and the client asks again. The job must not run twice.
        if (fold.state !== JobState.PLANNED) return
        const epoch = yield* Clock.currentTimeMillis
        if (IsExpired(fold, epoch)) {
          yield* registry.drop(record)
          return yield* reject(JobReason.PLAN_EXPIRED, "The plan is too old. Make a new one.")
        }
        yield* launch(record, yield* bind(record), JournalEntry.cases.Started.make({ conflict, epoch }))
      })
    )

  const watch: Call<"JobWatch"> = ({ jobId }) =>
    Stream.unwrap(
      Effect.map(need(jobId), (record) =>
        Follow(
          record.signal,
          Effect.gen(function* () {
            if ((yield* registry.find(jobId)) !== record) return undefined
            const value = yield* registry.view(record)
            return { value, last: !IsActive(value) && value.state !== JobState.PLANNED }
          }),
          JobLimit.PROGRESS_MILLIS
        )
      )
    )

  const resolve: Call<"JobResolve"> = ({ jobId, resolution }) =>
    command(jobId, (record) =>
      Effect.gen(function* () {
        const { question } = record
        const { choice, everyItem, questionId } = resolution
        // Also a second question about the same item: the user has not seen what it is about.
        if (question?.conflict.questionId !== questionId) {
          return yield* reject(JobReason.WRONG_STATE, "This question is no longer open.")
        }
        const { item } = question.conflict
        yield* registry.write(record, [JournalEntry.cases.Choice.make({ item, choice, everyItem })])
        record.question = undefined
        record.fold.state = JobState.RUNNING
        yield* Deferred.succeed(question.answer, choice)
        yield* registry.touch(record)
      }).pipe(Effect.uninterruptible)
    )

  // Uninterruptible: a client that leaves half way must not leave a job that looks alive without a worker.
  const cancel: Call<"JobCancel"> = ({ jobId }) => {
    const stop = command(
      jobId,
      Effect.fnUntraced(function* (record) {
        const { fold } = record
        if (fold.state === JobState.CANCELED) return
        if (!IsActive(fold)) return yield* reject(JobReason.WRONG_STATE, "The job is not running.")
        record.silent = 0
        // Waits for the requests in flight, but not for long. The worker may also finish its last item just now.
        if (record.worker) yield* Fiber.interrupt(record.worker)
        if (!IsActive(fold)) return
        yield* record.flight.alone(
          Effect.gen(function* () {
            // A browser's last part may have finished its upload just now.
            if (!IsActive(fold)) return
            const { silent } = record
            const left = yield* worker.abort(record)
            const detail = [
              ...(silent > 0 ? ["The provider did not answer a request in time. It may still take effect."] : []),
              ...(left === undefined ? [] : [`Some uploaded parts are still at the provider. ${left}`])
            ].join(" ")
            yield* registry.enter(record, JobState.CANCELED, detail === "" ? undefined : detail)
          })
        )
      }, Effect.uninterruptible)
    )
    // Announced before the command waits its turn, so that a browser's slow part cannot hold it up.
    return Effect.flatMap(registry.find(jobId), (record) => (record ? record.flight.end(Ending.DROP, stop) : stop))
  }

  const resume: Call<"JobResume"> = ({ jobId }) =>
    command(
      jobId,
      Effect.fnUntraced(function* (record) {
        const { fold } = record
        if (fold.damaged) {
          return yield* reject(
            JobReason.JOURNAL_DAMAGED,
            "The record of this job is damaged. It can only be dismissed."
          )
        }
        if (fold.header?.kind === JobKind.UPLOAD) {
          return yield* reject(JobReason.WRONG_STATE, "Only the browser that has the file can continue an upload.")
        }
        if (IsActive(fold)) return
        if (fold.state === JobState.PLANNED || fold.state === JobState.SUCCEEDED) {
          return yield* reject(JobReason.WRONG_STATE, "The job has nothing to continue.")
        }
        yield* launch(record, yield* bind(record))
      })
    )

  const dismiss: Call<"JobDismiss"> = ({ jobId }) =>
    registry.exclusive(
      jobId,
      Effect.gen(function* () {
        const record = yield* registry.find(jobId)
        if (!record) return
        if (IsActive(record.fold)) return yield* reject(JobReason.WRONG_STATE, "Cancel the job first.")
        yield* rest(record)
        const left = yield* worker.abort(record)
        if (left !== undefined && !record.warned) {
          // The journal is the only place that knows these parts. The user may still insist.
          record.warned = true
          return yield* reject(
            JobReason.WRONG_STATE,
            `Uploaded parts are still at the provider. ${left} Dismiss again to leave them there.`
          )
        }
        yield* registry.drop(record)
      })
    )

  const report: Call<"JobReport"> = Effect.fnUntraced(function* ({ jobId, offset }) {
    const { fold } = yield* need(jobId)
    const notable = fold.item.flatMap((item) => {
      const result = OutcomeOf(item)
      if (!result || result.outcome === ItemOutcome.DONE) return []
      const { entry } = item
      return [{ item: entry.item, name: ItemName(entry), outcome: result.outcome, detail: result.detail }]
    })
    return { total: notable.length, item: notable.slice(offset, offset + JobLimit.SAMPLE) }
  })

  return JobUsecase.of({
    plan,
    planPath,
    start,
    list: () => registry.list,
    feed: () => registry.feed,
    watch,
    resolve,
    cancel,
    resume,
    dismiss,
    report
  })
})

export const JobUsecaseLayer = Layer.effect(JobUsecase, make).pipe(Layer.provide([JobRegistryLayer, ByteBudgetLayer]))
