import { Context, Effect, Exit, Layer, Option, Semaphore, Stream } from "effect"

import { DataPath } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"
import { JobNotFound, StateError } from "@/shared/dto/error.dto"
import type { JobId } from "@/shared/dto/job.dto"

import { File } from "../adapter/file.adapter"
import type { Journal, JournalLine } from "../entity/job.entity"
import { DecodeJournal, EncodeLine, FileJob, FirstLine, JobFile } from "./job.mapper"
import { FileToState } from "./state.mapper"

/** Job journals in `DATA_DIR/job/<id>.ndjson`. It stores entries in order and never interprets them. */
export interface JobRepositoryInterface {
  /**
   * Writes a whole new journal and returns once it is durable. If the stream fails or is interrupted, no
   * journal remains. Fails with `write` when the id exists.
   */
  readonly create: <E, R>(
    jobId: JobId,
    entry: Stream.Stream<JournalLine, E, R>
  ) => Effect.Effect<void, StateError | E, R>
  /**
   * Adds entries and returns once they are durable. Concurrent calls never interleave lines. What a failed call left
   * behind is cut away by the next one, so that the file holds exactly the lines before `seq` of its first entry.
   */
  readonly append: (jobId: JobId, entry: ReadonlyArray<JournalLine>) => Effect.Effect<void, JobNotFound | StateError>
  readonly read: (jobId: JobId) => Effect.Effect<Journal, JobNotFound | StateError>
  readonly list: Effect.Effect<ReadonlyArray<JobId>, StateError>
  /** Succeeds for an absent journal. */
  readonly remove: (jobId: JobId) => Effect.Effect<void, StateError>
}

export class JobRepository extends Context.Service<JobRepository, JobRepositoryInterface>()("find3r/JobRepository") {}

/**
 * Entries per write while a plan is stored. Each write is synced. A plan is only visible once sealed and a failed
 * create removes its file, so larger synced batches cut fsyncs without weakening durability.
 */
const WriteBatch = 10_000

interface Slot {
  /** One writer at a time. */
  readonly gate: Semaphore.Semaphore
  /** `create` has not finished, so nobody else may see the journal. */
  pending: boolean
  /** The file is known to exist and to end with the last line that a call reported as written. */
  clean: boolean
}

export const JobLayer = Layer.effect(
  JobRepository,
  Effect.gen(function* () {
    const file = yield* File
    const held = new Map<JobId, Slot>()

    const slotOf = (jobId: JobId) => {
      const found = held.get(jobId) ?? { gate: Semaphore.makeUnsafe(1), pending: false, clean: false }
      held.set(jobId, found)
      return found
    }
    const text = Effect.fnUntraced(function* (jobId: JobId) {
      if (held.get(jobId)?.pending) return yield* new JobNotFound({ jobId })
      const found = yield* Effect.mapError(file.read(JobFile(jobId)), FileToState)
      return Option.isSome(found) ? found.value : yield* new JobNotFound({ jobId })
    })
    /**
     * Cuts away a torn end, which the next line would join, and lines of a write that failed after it wrote them,
     * which nobody knows and whose numbers the next line would repeat.
     */
    const repair = Effect.fnUntraced(function* (jobId: JobId, count: number) {
      const found = yield* text(jobId)
      const whole = FirstLine(found, count)
      if (whole === undefined) {
        return yield* new StateError({ reason: StateReason.WRITE, detail: "The job's record has lost lines." })
      }
      if (whole.length < found.length) yield* Effect.mapError(file.write(JobFile(jobId), whole), FileToState)
    })
    const write = (jobId: JobId, entry: ReadonlyArray<JournalLine>) =>
      Effect.mapError(file.append(JobFile(jobId), EncodeLine(entry)), FileToState)

    return JobRepository.of({
      create: (jobId, entry) => {
        const fill = entry.pipe(
          Stream.grouped(WriteBatch),
          Stream.runForEach((batch) => write(jobId, batch))
        )
        return Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            yield* Effect.mapError(file.create(JobFile(jobId), ""), FileToState)
            const slot = slotOf(jobId)
            slot.pending = true
            const exit = yield* Effect.exit(restore(fill))
            // If the disk refuses even this, what stays has no Sealed line and so is not a plan.
            if (Exit.isFailure(exit)) yield* Effect.ignore(file.remove(JobFile(jobId)))
            slot.pending = false
            slot.clean = Exit.isSuccess(exit)
            return yield* exit
          })
        )
      },
      append: Effect.fn("JobRepository.append")(function* (jobId, entry) {
        const slot = slotOf(jobId)
        yield* slot.gate.withPermit(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (slot.pending) return yield* new JobNotFound({ jobId })
              const [first] = entry
              if (!first) return
              if (!slot.clean) yield* repair(jobId, first.seq)
              slot.clean = false
              yield* write(jobId, entry)
              slot.clean = true
            })
          )
        )
      }),
      read: Effect.fn("JobRepository.read")(function* (jobId) {
        const journal = yield* DecodeJournal(yield* text(jobId))
        const modified = yield* Effect.mapError(file.modified(JobFile(jobId)), FileToState)
        return { ...journal, ...(Option.isSome(modified) ? { modifiedEpoch: modified.value } : {}) }
      }),
      list: Effect.map(Effect.mapError(file.list(DataPath.JOB), FileToState), (name) =>
        name.flatMap((value) => Option.toArray(FileJob(value))).filter((jobId) => !held.get(jobId)?.pending)
      ),
      remove: Effect.fn("JobRepository.remove")(function* (jobId) {
        const slot = slotOf(jobId)
        yield* slot.gate.withPermit(
          Effect.uninterruptible(
            Effect.suspend(() => {
              // Nobody can know this journal yet, and its writer would only create it again.
              if (slot.pending) return Effect.void
              slot.clean = false
              return Effect.mapError(file.remove(JobFile(jobId)), FileToState)
            })
          )
        )
      })
    })
  })
)
