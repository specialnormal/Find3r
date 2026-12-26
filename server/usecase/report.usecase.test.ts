import { expect, it } from "@effect/vitest"
import { Cause, DateTime, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { SecureRandom } from "effect/crypto"
import { Rpc, RpcGroup, RpcTest } from "effect/rpc"
import { TestClock } from "effect/testing"

import { DataPath } from "@/shared/config/app.config"
import { ProviderReason, StateReason } from "@/shared/config/error.config"
import { CrashName, ReportState } from "@/shared/config/report.config"
import { ProviderError, RevisionStale } from "@/shared/dto/error.dto"

import { FileMemory, FileMemoryFrom } from "../adapter/file.memory.adapter"
import { MakeSentryMemory, SentryFine, SentryMemoryFrom } from "../adapter/sentry.memory.adapter"
import { Count, FaultSource, UsageName, Watched } from "../entity/report.entity"
import { PageRepository } from "../repository/page.repository"
import { ReportRepositoryLayer } from "../repository/report.repository"
import { SignalRepositoryFrom } from "../repository/signal.repository"
import { ReporterLayer, ReportUsecase, ReportUsecaseFrom, type ReportSetting } from "./report.usecase"

const target = { address: "https://a.test/", key: "abc", source: ["server/a.ts"] }
const origin = { version: "1.0.0", host: "web", system: "linux", processor: "x64" }

/** Each place of the bundle is the same one in a file of ours. */
const looked = { count: 0 }
const bundle = Layer.succeed(PageRepository, {
  find: ({ place }) =>
    Effect.sync(() => {
      looked.count++
      return place.map((one) => ({ path: "server/a.ts", ...one }))
    })
})
const pageFault = (line: number) => ({ build: "0123456789abcdef", type: CrashName.TYPE, place: [{ line, column: 1 }] })
const panicAt = (line: number) => ({ place: { path: "src/finder.rs", line, column: 5 } })

/** Worlds that share a `disk` are one data directory after a restart. */
const world = (option: Partial<ReportSetting> = {}, disk = new Map<string, string>(), zone = "UTC") => {
  const sentry = MakeSentryMemory()
  const setting = { enabled: true, target: Option.some(target), ...option }
  const layer = ReporterLayer.pipe(
    Layer.provideMerge(ReportUsecaseFrom(setting)),
    Layer.provide([
      ReportRepositoryLayer,
      bundle,
      SignalRepositoryFrom(setting.target, origin).pipe(
        Layer.provide([SentryMemoryFrom(sentry), SecureRandom.layerWebCrypto])
      )
    ]),
    Layer.provideMerge(FileMemoryFrom(disk)),
    Layer.provide(DateTime.layerCurrentZoneNamed(zone))
  )
  /** What left, in words: the kind of each defect and the name and number of each count. */
  const left = () => {
    const Line = Schema.fromJsonString(
      Schema.Struct({
        items: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.Finite }))),
        exception: Schema.optionalKey(Schema.Struct({ values: Schema.Array(Schema.Struct({ type: Schema.String })) }))
      })
    )
    return sentry.letter
      .splice(0)
      .flatMap(({ body }) => {
        const { exception, items = [] } = Schema.decodeSync(Line)(body.trimEnd().split("\n")[2] ?? "")
        return [...(exception?.values ?? []).map(({ type }) => type), ...items.map((one) => `${one.name} ${one.value}`)]
      })
      .sort()
  }
  const run = <A, E>(effect: Effect.Effect<A, E, ReportUsecase | FileMemory>) => effect.pipe(Effect.provide(layer))
  return { sentry, disk, left, run }
}

const fail = (error: unknown) => Watched(FaultSource.JOB)(Effect.die(error)).pipe(Effect.exit)
const lookAway = TestClock.adjust("61 seconds")
const agreed = () =>
  new Map([[DataPath.REPORT, JSON.stringify({ choice: true, shown: 0, day: null, crash: [], used: null })] as const])

it.effect("notes nothing before the notice was seen, and sends nothing before an answer or an hour", () => {
  const { left, run } = world()
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      expect(yield* report.recall(undefined)).toEqual({ state: ReportState.ON, notice: true })
      yield* fail(new TypeError("before"))
      yield* Count(UsageName.JOB, { kind: "copy" })
      yield* TestClock.adjust("5 hours")
      expect(left()).toEqual([])

      expect(yield* report.show(undefined)).toEqual({ state: ReportState.ON, notice: true })
      yield* fail(new RangeError("after"))
      yield* Count(UsageName.JOB, { kind: "copy" })
      yield* TestClock.adjust("59 minutes")
      // Another window shows it too, which does not begin the hour again.
      yield* report.show(undefined)
      expect(left()).toEqual([])
      yield* TestClock.adjust("2 minutes")
      expect(left()).toEqual(["RangeError", "app.day 1", "job.end 1"])
      expect((yield* report.recall(undefined)).notice).toBe(true)
    })
  )
})

it.effect("sends soon after a yes, then what is new, and each day once", () => {
  const { left, run } = world({}, new Map(), "Asia/Bangkok")
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      yield* report.show(undefined)
      expect(yield* report.choose({ enabled: true })).toEqual({ state: ReportState.ON, notice: false })
      yield* Count(UsageName.REMOTE, { provider: "aws", outcome: "ok" })
      yield* TestClock.adjust("5 seconds")
      expect(left()).toEqual(["app.day 1", "remote.connect 1"])
      yield* TestClock.adjust("10 minutes")
      expect(left()).toEqual([])
      yield* Effect.forEach([1, 2, 3], () => Count(UsageName.REMOTE, { provider: "aws", outcome: "ok" }))
      yield* lookAway
      expect(left()).toEqual(["remote.connect 3"])
      // Midnight in Bangkok comes 17 hours after midnight in Greenwich.
      yield* TestClock.setTime(Date.UTC(1970, 0, 1, 16, 59))
      expect(left()).toEqual([])
      yield* TestClock.adjust("3 minutes")
      expect(left()).toEqual(["app.day 1"])
    })
  )
})

it.effect("counts a start only of somebody who has seen the notice", () => {
  const { left, run } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      yield* TestClock.adjust("5 seconds")
      expect(left()).toEqual(["app.day 1", "app.start 1"])
      yield* TestClock.adjust("1 hour")
      expect(left()).toEqual([])
    })
  )
})

it.effect("a no counts at once, for what is noted and for what is on its way", () => {
  const { disk, left, run, sentry } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      sentry.answer = "never"
      yield* TestClock.adjust("5 seconds")
      expect(sentry.letter).toHaveLength(1)
      yield* fail(new TypeError("noted"))
      expect(yield* report.choose({ enabled: false })).toEqual({ state: ReportState.OFF, notice: false })
      yield* Effect.yieldNow
      expect(sentry.given).toBe(1)
      sentry.answer = SentryFine
      left()
      yield* fail(new TypeError("off"))
      yield* Count(UsageName.JOB, { kind: "copy" })
      yield* TestClock.adjust("2 days")
      expect(left()).toEqual([])
      expect(yield* report.show(undefined)).toEqual({ state: ReportState.OFF, notice: false })
      expect(disk.get(DataPath.REPORT)).toContain('"choice": false')

      // Nothing from the time in between is told later.
      yield* report.choose({ enabled: true })
      yield* TestClock.adjust("5 seconds")
      expect(left()).toEqual(["app.day 1"])
    })
  )
})

it.effect("a no holds for what was already picked up, also when a yes follows at once", () => {
  const { left, run, sentry } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      yield* TestClock.adjust("5 seconds")
      left()
      sentry.answer = "never"
      yield* fail(new TypeError("old"))
      yield* fail(new SyntaxError("old"))
      // The first is on its way, and the second waits behind it.
      yield* TestClock.adjust("5 seconds")
      expect(left()).toEqual(["TypeError"])
      yield* Effect.all([report.choose({ enabled: false }), report.choose({ enabled: true })])
      sentry.answer = SentryFine
      yield* fail(new RangeError("new"))
      yield* TestClock.adjust("5 minutes")
      expect(left()).toEqual(["RangeError"])
    })
  )
})

it.effect("a no that cannot be kept still counts, and does not turn into a yes with the next start", () => {
  const { disk, left, run } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      const [report, file] = [yield* ReportUsecase, yield* FileMemory]
      yield* TestClock.adjust("5 seconds")
      left()
      yield* file.failAfter(0)
      expect((yield* Effect.flip(report.choose({ enabled: false }))).reason).toBe(StateReason.WRITE)
      expect(yield* report.recall(undefined)).toEqual({ state: ReportState.OFF, notice: false })
      yield* fail(new TypeError("x"))
      yield* TestClock.adjust("1 day")
      expect(left()).toEqual([])
      // Nor is a yes taken that nobody can remember.
      expect((yield* Effect.flip(report.choose({ enabled: true }))).reason).toBe(StateReason.WRITE)
      expect(yield* report.recall(undefined)).toEqual({ state: ReportState.OFF, notice: false })
      yield* file.heal
      yield* report.choose({ enabled: false })
      expect(disk.get(DataPath.REPORT)).toContain('"choice": false')
    })
  )
})

it.effect("reports nothing when what was said cannot be read, until it is said again", () => {
  const { left, run } = world({}, new Map([[DataPath.REPORT, "{"]]))
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      expect(yield* report.recall(undefined)).toEqual({ state: ReportState.OFF, notice: false })
      yield* fail(new TypeError("x"))
      yield* TestClock.adjust("1 day")
      expect(left()).toEqual([])
      yield* report.choose({ enabled: true })
      yield* TestClock.adjust("5 seconds")
      expect(left()).toEqual(["app.day 1"])
    })
  )
})

it.effect("keeps silent when it cannot note that the notice was shown", () => {
  const { left, run } = world()
  return run(
    Effect.gen(function* () {
      const [report, file] = [yield* ReportUsecase, yield* FileMemory]
      yield* file.failAfter(0)
      expect(yield* report.show(undefined)).toEqual({ state: ReportState.ON, notice: true })
      yield* fail(new TypeError("x"))
      yield* TestClock.adjust("1 day")
      expect(left()).toEqual([])
    })
  )
})

it.effect("waits longer, not shorter, when the clock is set back", () => {
  const { left, run } = world()
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      yield* TestClock.setTime(Date.UTC(1970, 0, 2))
      yield* report.show(undefined)
      yield* TestClock.setTime(Date.UTC(1970, 0, 1))
      yield* TestClock.adjust("2 hours")
      expect(left()).toEqual([])
    })
  )
})

for (const [option, state] of [
  [{ enabled: false }, ReportState.OPERATOR],
  [{ target: Option.none() }, ReportState.ABSENT]
] as const) {
  it.effect(`does nothing at all when it is ${state}`, () => {
    const { disk, left, run } = world(option)
    return run(
      Effect.gen(function* () {
        const report = yield* ReportUsecase
        const none = { state, notice: false }
        expect(yield* report.recall(undefined)).toEqual(none)
        expect(yield* report.show(undefined)).toEqual(none)
        expect(yield* report.choose({ enabled: true })).toEqual(none)
        yield* fail(new TypeError("x"))
        yield* TestClock.adjust("1 day")
        expect(left()).toEqual([])
        expect(disk.size).toBe(0)
      })
    )
  })
}

const kinds = [TypeError, RangeError, SyntaxError, URIError, EvalError, ReferenceError]

it.effect("tells of the same defect once a day and of five at most, also after a restart", () => {
  const disk = agreed()
  const first = world({}, disk)
  const second = world({}, disk)
  return Effect.gen(function* () {
    yield* first.run(
      Effect.gen(function* () {
        for (const Kind of [TypeError, TypeError, RangeError]) yield* fail(new Kind("x"))
        yield* TestClock.adjust("5 seconds")
        expect(first.left()).toEqual(["RangeError", "TypeError", "app.day 1", "app.start 1"])
        yield* fail(new TypeError("again"))
        yield* lookAway
        expect(first.left()).toEqual([])
      })
    )
    yield* second.run(
      Effect.gen(function* () {
        for (const Kind of kinds) {
          yield* fail(new Kind("x"))
          yield* lookAway
        }
        expect(second.left()).toEqual(["EvalError", "SyntaxError", "URIError", "app.start 1"])
        yield* TestClock.adjust("1 day")
        second.left()
        yield* fail(new ReferenceError("x"))
        yield* lookAway
        expect(second.left()).toEqual(["ReferenceError"])
      })
    )
  })
})

it.effect("does not send a defect that it cannot remember to have sent", () => {
  const { left, run } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      const file = yield* FileMemory
      yield* TestClock.adjust("5 seconds")
      left()
      yield* file.failAfter(0)
      yield* fail(new TypeError("x"))
      yield* lookAway
      expect(left()).toEqual([])
    })
  )
})

const Group = RpcGroup.make(
  Rpc.make("Break"),
  Rpc.make("Refuse", { error: Schema.Union([ProviderError, RevisionStale]), payload: { stale: Schema.Boolean } }),
  Rpc.make("Flow", { success: Schema.String, stream: true }),
  Rpc.make("Begin")
)
const refused = new ProviderError({ reason: ProviderReason.THROTTLED, detail: "salary.xlsx", status: 503 })

it.effect("hears of calls, of streams and of work that a call began, each once and without a text", () => {
  const { left, run, sentry } = world({}, agreed())
  const handler = Group.toLayer({
    Break: () => Effect.die(new TypeError("salary.xlsx")),
    Refuse: ({ stale }) => Effect.fail(stale ? new RevisionStale({ listingId: "salary", current: 1 }) : refused),
    Flow: () => Stream.concat(Stream.make("a"), Stream.die(new RangeError("salary.xlsx"))),
    Begin: () =>
      Effect.die(new SyntaxError("salary.xlsx")).pipe(
        Watched(FaultSource.LISTING),
        Effect.forkDetach,
        Effect.flatMap(Fiber.await),
        Effect.asVoid
      )
  })
  return run(
    Effect.gen(function* () {
      const reporter = Layer.effectContext(Effect.context<never>())
      yield* Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(Group, { disableFatalDefects: true })
        yield* Effect.exit(client.Break())
        yield* Effect.exit(Stream.runDrain(client.Flow()))
        yield* client.Begin()
        for (const stale of [true, false, false]) yield* Effect.exit(client.Refuse({ stale }))
      }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(handler, reporter)))
      yield* TestClock.adjust("5 seconds")
      expect(sentry.letter.map(({ body }) => body).join()).not.toContain("salary")
      expect(sentry.letter.map(({ body }) => body).join()).toContain('"source":"listing"')
      expect(left()).toEqual(["RangeError", "SyntaxError", "TypeError", "app.day 1", "app.start 1", "call.failure 2"])
    })
  )
})

it.effect("takes a defect for one when a failure came with it, and an interruption for neither", () => {
  const { left, run } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      const { note } = yield* ReportUsecase
      const defect = new TypeError("x")
      note(Cause.combine(Cause.fail(refused), Cause.die(defect)), FaultSource.CALL)
      note(Cause.die(defect), FaultSource.JOB)
      note(Cause.interrupt(1), FaultSource.CALL)
      note(Cause.die("only a text"), FaultSource.CALL)
      yield* TestClock.adjust("5 seconds")
      expect(left()).toEqual(["Error", "TypeError", "app.day 1", "app.start 1"])
    })
  )
})

it.effect("sends a panic of the window before it answers, because the helper ends with the window", () => {
  const { left, run, sentry } = world(
    { target: Option.some({ ...target, source: ["app/desktop/gpui/src/finder.rs"] }) },
    agreed()
  )
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      yield* report.panic(panicAt(7))
      const [letter] = sentry.letter
      expect(letter?.body).toContain('"filename":"app/desktop/gpui/src/finder.rs","lineno":7,"colno":5')
      expect(letter?.body).toContain('"platform":"other"')
      expect(left()).toEqual(["Panic"])
      yield* report.panic(panicAt(7))
      expect(left()).toEqual([])
    })
  )
})

it.effect("asks for a panic and a defect of the page what it asks for every other", () => {
  const { left, run } = world()
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      const both = (line: number) => Effect.andThen(report.panic(panicAt(line)), report.page(pageFault(line)))
      yield* both(1)
      yield* TestClock.adjust("5 hours")
      expect(left()).toEqual([])
      yield* report.show(undefined)
      yield* both(2)
      yield* lookAway
      expect(left()).toEqual([])
      yield* report.choose({ enabled: false })
      yield* both(3)
      yield* report.choose({ enabled: true })
      yield* TestClock.adjust("5 hours")
      expect(left().filter((one) => !one.startsWith("app"))).toEqual([])
      yield* both(4)
      yield* lookAway
      expect(left()).toEqual(["Panic", "TypeError"])
    })
  )
})

it.effect("shares the five of a day among all, and looks nothing up once they are spent", () => {
  const { left, run } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      yield* lookAway
      left()
      yield* report.panic(panicAt(1))
      looked.count = 0
      for (let line = 1; line < 50; line++) yield* report.page(pageFault(line))
      expect(looked.count).toBe(5)
      yield* lookAway
      expect(left()).toEqual(["Panic", "TypeError", "TypeError", "TypeError", "TypeError"])
      yield* report.page(pageFault(99))
      yield* report.panic(panicAt(2))
      yield* fail(new RangeError("a"))
      yield* lookAway
      expect(looked.count).toBe(5)
      expect(left()).toEqual([])
    })
  )
})

it.effect("reports neither where nobody may", () => {
  const { left, run } = world({ enabled: false })
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      yield* report.panic(panicAt(1))
      yield* report.page(pageFault(1))
      yield* TestClock.adjust("5 hours")
      expect(left()).toEqual([])
    })
  )
})
