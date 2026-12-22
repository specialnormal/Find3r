import { expect, it } from "@effect/vitest"
import { Effect, Fiber, Stream } from "effect"
import { TestClock } from "effect/testing"

import { JobPhase, JobState } from "@/shared/config/job.config"

import { UntilCopied, type CopyProgress } from "./wait"

const job = (state: JobState, change: Partial<CopyProgress> = {}): CopyProgress => ({
  state,
  phase: JobPhase.TRANSFER,
  doneCount: 0,
  failedCount: 0,
  skippedCount: 0,
  count: 401,
  detail: null,
  ...change
})
/** What the job says, and then nothing more, as when it still runs. */
const saying = (...said: ReadonlyArray<CopyProgress>) => Stream.concat(Stream.fromIterable(said), Stream.never)
/** True from the given look on. */
const lookFrom = (first: number) => {
  let seen = 0
  return Effect.sync(() => ++seen >= first)
}
const run = <A, E>(work: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.result(work))
    yield* TestClock.adjust("2 minutes")
    return yield* Fiber.join(fiber)
  })
const problem = (watch: Stream.Stream<CopyProgress, string>, look: Effect.Effect<boolean, string>) =>
  Effect.map(run(Effect.flip(UntilCopied(watch, look, "1 minute"))), (found) =>
    found._tag === "Success" ? String(found.success) : expect.fail("It did not fail.")
  )

it.effect("waits as long as the job is queued or runs", () =>
  Effect.gen(function* () {
    const queued = saying(job(JobState.QUEUED), job(JobState.RUNNING))
    expect((yield* run(UntilCopied(queued, lookFrom(5_000), "1 minute")))._tag).toBe("Success")
  })
)

it.effect("tells what the job was doing when the time is over", () =>
  Effect.gen(function* () {
    const text = yield* problem(saying(job(JobState.QUEUED)), Effect.succeed(false))
    expect(text).toContain("not copied in time")
    expect(text).toContain("queued")
    expect(text).toContain("0 of 401 done")
    expect(yield* problem(Stream.never, Effect.succeed(false))).toContain("nothing heard of the job")
    expect(yield* problem(saying(job(JobState.RUNNING)), Effect.never)).toContain("running")
  })
)

it.effect("fails at once when the job ends or asks without having copied the file", () =>
  Effect.gen(function* () {
    for (const state of [
      JobState.SUCCEEDED,
      JobState.FAILED,
      JobState.CANCELED,
      JobState.INTERRUPTED,
      JobState.WAITING
    ]) {
      const last = job(state, { failedCount: 1, detail: "1 item failed." })
      const said = saying(job(JobState.RUNNING), last)
      const fiber = yield* Effect.forkChild(Effect.flip(UntilCopied(said, Effect.succeed(false), "1 minute")))
      yield* TestClock.adjust("100 millis")
      const text = String(fiber.pollUnsafe() === undefined ? "still waiting" : yield* Fiber.join(fiber))
      expect(text).toContain(`the job is ${state}`)
      expect(text).toContain("1 item failed.")
    }
  })
)

it.effect("looks once more after the job ended, since the last copy may have come between", () =>
  Effect.gen(function* () {
    const ended = saying(job(JobState.FAILED))
    let over = false
    const watched = Stream.tap(ended, () => Effect.sync(() => void (over = true)))
    const look = Effect.sync(() => over)
    expect((yield* run(UntilCopied(watched, look, "1 minute")))._tag).toBe("Success")
  })
)

it.effect("passes on a failure of the look and of the watch", () =>
  Effect.gen(function* () {
    const running = saying(job(JobState.RUNNING))
    expect(yield* problem(running, Effect.fail("no server"))).toContain("no server")
    expect(yield* problem(Stream.fail("socket closed"), Effect.succeed(false))).toContain("socket closed")
  })
)
