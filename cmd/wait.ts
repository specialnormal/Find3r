import { Data, Effect, Stream, type Duration } from "effect"

import { JobState } from "@/shared/config/job.config"
import type { Job } from "@/shared/dto/job.dto"

export class WaitError extends Data.TaggedError("WaitError")<{ readonly message: string }> {}

export type CopyProgress = Pick<
  Job,
  "state" | "phase" | "doneCount" | "failedCount" | "skippedCount" | "count" | "detail"
>

/** A job in any other state copies nothing more, unless somebody does something about it. */
const moving: ReadonlySet<JobState> = new Set([JobState.QUEUED, JobState.RUNNING])

const describe = (job: CopyProgress | undefined) =>
  job
    ? `the job is ${job.state} in phase ${job.phase}, ${job.doneCount} of ${job.count} done, ${job.failedCount} failed, ${job.skippedCount} skipped. ${job.detail ?? ""}`.trim()
    : "nothing heard of the job"

/**
 * Waits until `look` finds the copy of one file, while the job still copies others. A job may be queued for as long as
 * another one works on the same names, so its state decides and not a number of looks. Fails at once when the job
 * stops without the file.
 */
export const UntilCopied = <E, R, E2, R2>(
  watch: Stream.Stream<CopyProgress, E, R>,
  look: Effect.Effect<boolean, E2, R2>,
  limit: Duration.Input
) =>
  Effect.suspend(() => {
    let last: CopyProgress | undefined
    const listen = Stream.runForEach(watch, (job) => Effect.sync(() => void (last = job)))
    const poll = Effect.gen(function* () {
      for (;;) {
        // Read before the look, so that a job that just ended is looked at once more.
        const job = last
        if (yield* look) return
        if (job && !moving.has(job.state)) {
          return yield* new WaitError({ message: `not copied, and ${describe(job)}` })
        }
        yield* Effect.sleep("5 millis")
      }
    })
    return Effect.raceFirst(poll, Effect.andThen(listen, Effect.never)).pipe(
      Effect.timeoutOrElse({
        duration: limit,
        orElse: () => Effect.suspend(() => new WaitError({ message: `not copied in time: ${describe(last)}` }))
      })
    )
  })
