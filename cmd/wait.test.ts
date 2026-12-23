import { expect, it } from "@effect/vitest"
import { Effect, Fiber, Stream } from "effect"
import { TestClock } from "effect/testing"

import { JobPhase, JobState } from "@/shared/config/job.config"

import { AskTwice, MakeStage, UntilCopied, UntilJob, UntilSettled, type CopyProgress } from "./wait"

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

it.effect("follows a job to the state it is waited for", () =>
  Effect.gen(function* () {
    const [first, second] = [job(JobState.RUNNING, { doneCount: 1 }), job(JobState.RUNNING, { doneCount: 20 })]
    const reached = UntilJob(saying(first, second), "copying", ({ doneCount }) => doneCount >= 20)
    expect(yield* run(reached)).toMatchObject({ _tag: "Success", success: second })
    for (const state of [JobState.SUCCEEDED, JobState.FAILED, JobState.CANCELED, JobState.INTERRUPTED]) {
      const ended = yield* run(UntilSettled(Stream.make(first, job(state))))
      expect(ended).toMatchObject({ _tag: "Success", success: { state } })
    }
  })
)

it.effect("settles only when the watch ends with the job and without an error", () =>
  Effect.gen(function* () {
    const ended = job(JobState.SUCCEEDED)
    const failing = Stream.concat(Stream.make(ended), Stream.fail("socket closed"))
    expect(yield* run(UntilSettled(failing))).toMatchObject({ _tag: "Failure", failure: "socket closed" })
    const early = yield* run(UntilSettled(Stream.make(job(JobState.RUNNING))))
    expect(early).toMatchObject({ _tag: "Failure", failure: { _tag: "WaitError" } })
    const open = yield* run(Effect.timeout(UntilSettled(saying(ended)), "1 minute"))
    expect(open).toMatchObject({ _tag: "Failure", failure: { _tag: "TimeoutError" } })
  })
)

it.effect("fails at once when a job asks a question that nobody answers, or stops too early", () =>
  Effect.gen(function* () {
    const never = (watch: Stream.Stream<CopyProgress>) => UntilJob(watch, "deleting", () => false)
    const waiting = saying(job(JobState.RUNNING), job(JobState.WAITING))
    for (const [work, text] of [
      [UntilSettled(waiting), "not settled, and the job is waiting"],
      [never(waiting), "not deleting, and the job is waiting"],
      [never(saying(job(JobState.FAILED, { detail: "No server." }))), "the job is failed in phase transfer"],
      [never(Stream.make(job(JobState.RUNNING))), "not deleting, and the job is running"],
      [never(Stream.empty), "nothing heard of the job"]
    ] as const) {
      const fiber = yield* Effect.forkChild(Effect.flip(work))
      yield* TestClock.adjust("100 millis")
      expect(String(fiber.pollUnsafe() === undefined ? "still waiting" : yield* Fiber.join(fiber))).toContain(text)
    }
  })
)

it.effect("names what was still going on when the time was over", () =>
  Effect.gen(function* () {
    const stage = MakeStage()
    const work = Effect.gen(function* () {
      yield* stage.during("the first", Effect.void)
      yield* Effect.ignore(stage.during("the second", Effect.fail("no")))
      const job = UntilSettled(saying(job_), stage)
      yield* Effect.all([stage.during("the upload", Effect.never), job], { concurrency: 2 })
    })
    const job_ = job(JobState.RUNNING, { doneCount: 7 })
    expect(stage.open()).toBe("nothing it told of")
    yield* run(Effect.timeout(work, "1 minute"))
    expect(stage.open()).toBe(
      "the upload; settled: the job is running in phase transfer, 7 of 401 done, 0 failed, 0 skipped."
    )
  })
)

it.effect("asks a silent server once more, and says so", () =>
  Effect.gen(function* () {
    const said: string[] = []
    const say = (text: string) => Effect.sync(() => void said.push(text))
    let round = 0
    const second = Effect.suspend(() => (++round === 1 ? Effect.never : Effect.succeed("stored")))
    const ask = <A, E>(work: Effect.Effect<A, E>) => run(AskTwice("big.bin", work, "30 seconds", say))
    expect(yield* ask(second)).toMatchObject({ success: "stored" })
    expect(said).toEqual(["big.bin got no answer in 30s. This request is the test's own. It is sent once more."])
    expect(yield* ask(Effect.never)).toMatchObject({
      failure: { message: "big.bin got no answer in 30s, twice. This request is the test's own, not one of Find3r." }
    })
    // An answer is an answer.
    said.length = 0
    expect(yield* ask(Effect.fail("403"))).toMatchObject({ failure: "403" })
    expect(said).toEqual([])
  })
)
