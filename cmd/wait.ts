import { Data, Duration, Effect, Exit, Option, Stream } from "effect"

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

/** Knows what is going on, so that a test which stands still can say where. */
export const MakeStage = () => {
  const going = new Set<string | (() => string)>()
  return {
    /** What was cut off stays, because the end of the time is what cuts it off. */
    during: <A, E, R>(name: string | (() => string), work: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        going.add(name)
        return Effect.onExit(work, (exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit) || !Exit.hasInterrupts(exit)) going.delete(name)
          })
        )
      }),
    open: () =>
      going.size === 0
        ? "nothing it told of"
        : Array.from(going, (name) => (typeof name === "string" ? name : name())).join("; ")
  }
}
export type Stage = ReturnType<typeof MakeStage>

/**
 * Follows a job until it is as wanted. A job that asks a question waits for a person, and one that has ended does
 * nothing more, so both fail at once instead of using up the time of the test.
 */
export const UntilJob = <J extends CopyProgress, E, R>(
  watch: Stream.Stream<J, E, R>,
  what: string,
  isReached: (job: J) => boolean,
  stage: Stage = MakeStage()
) =>
  Effect.suspend(() => {
    let last: J | undefined
    const stop = Effect.suspend(() => new WaitError({ message: `not ${what}, and ${describe(last)}` }))
    const follow = watch.pipe(
      Stream.mapEffect((job) => {
        last = job
        if (isReached(job)) return Effect.succeedSome(job)
        return moving.has(job.state) ? Effect.succeedNone : stop
      }),
      Stream.filter(Option.isSome),
      Stream.runHead,
      Effect.flatMap((found) => (Option.isSome(found) ? Effect.succeed(found.value.value) : stop))
    )
    return stage.during(() => `${what}: ${describe(last)}`, follow)
  })

/**
 * The end of a job, however it ends. The watch has to end with it and without an error, since the apps rely on that. A
 * job that asks a question fails at once.
 */
export const UntilSettled = <J extends CopyProgress, E, R>(watch: Stream.Stream<J, E, R>, stage: Stage = MakeStage()) =>
  Effect.suspend(() => {
    let last: J | undefined
    const stop = Effect.suspend(() => new WaitError({ message: `not settled, and ${describe(last)}` }))
    const follow = Stream.runForEach(watch, (job) => {
      last = job
      return job.state === JobState.WAITING ? stop : Effect.void
    }).pipe(Effect.flatMap(() => (last && !moving.has(last.state) ? Effect.succeed(last) : stop)))
    return stage.during(() => `settled: ${describe(last)}`, follow)
  })

/**
 * Sends a request of the test's own that may be repeated, once more when nothing answers. A large upload to a server
 * in Docker was once lost without a trace on a busy Mac, and the test then blamed the app for its own silence.
 */
export const AskTwice = <A, E, R, E2, R2>(
  name: string,
  request: Effect.Effect<A, E, R>,
  limit: Duration.Input,
  say: (text: string) => Effect.Effect<void, E2, R2>
) => {
  const silence = `${name} got no answer in ${Duration.format(Duration.fromInputUnsafe(limit))}`
  const orElse = () =>
    new WaitError({ message: `${silence}, twice. This request is the test's own, not one of Find3r.` })
  const again = Effect.andThen(
    say(`${silence}. This request is the test's own. It is sent once more.`),
    Effect.timeoutOrElse(request, { duration: limit, orElse })
  )
  return Effect.timeoutOrElse(request, { duration: limit, orElse: () => again })
}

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
