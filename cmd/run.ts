import { Data, Effect, Exit, Stream, type Layer } from "effect"

import { JobUsecase } from "@/server/usecase/job.usecase"
import { JobState } from "@/shared/config/job.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import type { JobId, JobRequest } from "@/shared/dto/job.dto"

/** The message names keys and reasons only. */
export class RunError extends Data.TaggedError("RunError")<{ readonly message: string }> {}

/** Runs one job to its end. Whatever stops the caller also stops the job, and waits until its worker is gone. */
export const PerformJob = Effect.fnUntraced(function* (jobId: JobId, request: JobRequest) {
  const job = yield* JobUsecase
  const event = yield* Stream.runLast(job.plan({ jobId, request })).pipe(Effect.flatMap(Effect.fromOption))
  if (event._tag !== "Ready") return yield* new RunError({ message: "the plan never became ready" })
  yield* job.start({ jobId, count: event.plan.count, conflict: ConflictPolicy.SKIP }).pipe(
    Effect.andThen(job.watch({ jobId }).pipe(Stream.runLast, Effect.flatMap(Effect.fromOption))),
    Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Effect.ignore(job.cancel({ jobId })))),
    Effect.flatMap(
      Effect.fnUntraced(function* ({ detail, failedCount, skippedCount, state }) {
        if (state === JobState.SUCCEEDED && skippedCount === 0) return
        const { item } = yield* job.report({ jobId, offset: 0 })
        const why = item.slice(0, 3).map((one) => `${one.name}: ${one.detail}`)
        return yield* new RunError({
          message: `the job ended as ${state}, ${failedCount} failed, ${skippedCount} skipped. ${detail ?? ""} ${why.join("; ")}`
        })
      })
    )
  )
  yield* job.dismiss({ jobId })
})

/**
 * Runs `work` with services of its own and ends them before `after`: a job's worker lives as long as those services,
 * and must not write behind the back of a clean-up.
 */
export const RunThen = <A, E, R, S, E2, R2, R3>(
  work: Effect.Effect<A, E, R>,
  service: Layer.Layer<S, E2, R2>,
  after: Effect.Effect<unknown, never, R3>
) => work.pipe(Effect.provide(service), Effect.ensuring(after))
