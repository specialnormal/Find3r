import { expect, it } from "@effect/vitest"
import { Cause, DateTime, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { SecureRandom } from "effect/crypto"
import { Rpc, RpcGroup, RpcTest } from "effect/rpc"
import { TestClock } from "effect/testing"

import { DataPath } from "@/shared/config/app.config"
import { ProviderReason, StateReason } from "@/shared/config/error.config"
import { CrashName, ReportState } from "@/shared/config/report.config"
import { ProviderError, RevisionStale } from "@/shared/dto/error.dto"

import { FileHeldFrom, FileMemory } from "../adapter/file.memory.adapter"
import {
  MakeSentryMemory,
  SentryFine,
  SentryMemoryFrom,
  SentryOffline,
  SentrySilent
} from "../adapter/sentry.memory.adapter"
import {
  Count,
  CountFile,
  CountRequest,
  FaultSource,
  ReportRecord,
  Time,
  TimeName,
  TrafficDirection,
  TrafficRequest,
  UsageName,
  Watched
} from "../entity/report.entity"
import { PageRepository } from "../repository/page.repository"
import { ReportRepositoryLayer } from "../repository/report.repository"
import { SignalRepositoryFrom } from "../repository/signal.repository"
import { ReadyFrom, ReporterLayer, ReportUsecase, ReportUsecaseFrom, type ReportSetting } from "./report.usecase"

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
  const setting = { enabled: true, linger: false, target: Option.some(target), version: "1.0.0", ...option }
  const layer = ReporterLayer.pipe(
    Layer.provideMerge(ReportUsecaseFrom(setting)),
    Layer.provide([
      ReportRepositoryLayer,
      bundle,
      SignalRepositoryFrom(setting.target, origin).pipe(
        Layer.provide([SentryMemoryFrom(sentry), SecureRandom.layerWebCrypto])
      )
    ]),
    Layer.provideMerge(FileHeldFrom(disk)),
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
const recordOf = (own: object = {}) =>
  new Map([
    [DataPath.REPORT, JSON.stringify({ choice: true, shown: 0, day: null, crash: [], used: null, ...own })] as const
  ])
const agreed = () => recordOf({ notice: 2 })
const Kept = Schema.fromJsonString(ReportRecord)
/** What waits on the disk: the kinds of defects, and the counts and times of each batch. */
const waiting = (disk: ReadonlyMap<string, string>) => {
  const { pending } = Schema.decodeSync(Kept)(disk.get(DataPath.REPORT) ?? "")
  return {
    crash: (pending?.crash ?? []).map(({ crash }) => crash.type),
    batch: (pending?.batch ?? []).map(({ count, time }) =>
      [...count.map((one) => `${one.name} ${one.count}`), ...time.map((one) => `${one.name} ${one.value}`)].sort()
    )
  }
}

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

it.effect("sends one letter for two panics of one place, however slow the disk is", () => {
  const { disk, run, sentry } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      yield* TestClock.adjust("5 seconds")
      sentry.letter.splice(0)
      yield* (yield* FileMemory).delay("10 millis")
      const both = yield* Effect.forkChild(
        Effect.all([report.panic(panicAt(1)), report.panic(panicAt(1))], { concurrency: 2 })
      )
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(both)
      expect(sentry.letter).toHaveLength(1)
      expect((yield* Schema.decodeEffect(Kept)(disk.get(DataPath.REPORT) ?? "")).crash).toHaveLength(1)
    })
  )
})

it.effect("writes nothing for a defect that was told today", () => {
  const { disk, left, run } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      yield* fail(new TypeError("x"))
      yield* TestClock.adjust("5 seconds")
      expect(left()).toContain("TypeError")
      const written = disk.get(DataPath.REPORT)
      disk.set(DataPath.REPORT, "untouched")
      yield* Effect.forEach([1, 2, 3], () => fail(new TypeError("x")))
      yield* lookAway
      expect(disk.get(DataPath.REPORT)).toBe("untouched")
      disk.set(DataPath.REPORT, written ?? "")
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

const eventOf = (body = "") => {
  const Line = Schema.fromJsonString(
    Schema.Struct({ event_id: Schema.String, timestamp: Schema.Finite, release: Schema.String })
  )
  return Schema.decodeSync(Line)(body.split("\n")[2] ?? "")
}
const fallen = (version = "1.0.0", disk = agreed()) => world({ version }, disk)

it.effect(
  "has a defect on the disk before anybody hears of it, and tells it with the next start as the same one",
  () => {
    const disk = agreed()
    const [first, second] = [fallen("1.0.0", disk), fallen("2.0.0", disk)]
    return Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      yield* first.run(
        Effect.gen(function* () {
          first.sentry.answer = SentryOffline
          yield* fail(new TypeError("salary.xlsx"))
          yield* TestClock.adjust("1 second")
          expect(waiting(disk).crash).toEqual(["TypeError"])
          expect(disk.get(DataPath.REPORT)).not.toContain("salary")
          expect(first.sentry.letter).toEqual([])
        })
      )
      yield* TestClock.adjust("1 hour")
      yield* second.run(
        Effect.gen(function* () {
          yield* TestClock.adjust("5 seconds")
          const body = second.sentry.letter.map((one) => one.body).find((one) => one.includes("TypeError"))
          expect(eventOf(body)).toMatchObject({ timestamp: 10, release: "find3r@1.0.0" })
          expect(waiting(disk)).toEqual({ crash: [], batch: [] })
        })
      )
    })
  }
)

it.effect(
  "tells a defect again the next day when nobody answered, as the same one, and gives up after five days",
  () => {
    const { disk, left, run, sentry } = world({}, agreed())
    return run(
      Effect.gen(function* () {
        yield* TestClock.adjust("5 seconds")
        left()
        sentry.answer = SentrySilent
        yield* fail(new TypeError("x"))
        yield* TestClock.adjust("5 seconds")
        const id = eventOf(sentry.letter[0]?.body).event_id
        yield* TestClock.adjust("12 hours")
        expect(sentry.letter).toHaveLength(1)
        yield* TestClock.adjust("12 hours")
        const event = sentry.letter.map(({ body }) => body).filter((body) => body.includes("TypeError"))
        expect(event.map((body) => eventOf(body).event_id)).toEqual([id, id])
        yield* TestClock.adjust("6 days")
        const count = sentry.letter.filter(({ body }) => body.includes("TypeError")).length
        expect(count).toBe(5)
        yield* fail(new RangeError("x"))
        yield* lookAway
        expect(waiting(disk).crash).toEqual(["RangeError"])
      })
    )
  }
)

it.effect("spends no day on a defect while nobody can be reached, and asks the disk as seldom as the network", () => {
  const { disk, left, run, sentry } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      sentry.answer = SentryOffline
      yield* fail(new TypeError("x"))
      yield* Count(UsageName.JOB, { kind: "copy" })
      yield* TestClock.adjust("9 minutes")
      expect(sentry.letter.length).toBeLessThanOrEqual(2)
      expect(waiting(disk).crash).toEqual(["TypeError"])
      left()
      sentry.answer = SentryFine
      yield* TestClock.adjust("6 minutes")
      expect(left()).toEqual(["TypeError", "app.day 1", "app.start 1", "job.end 1"])
      expect(waiting(disk).crash).toEqual([])
    })
  )
})

it.effect("gives the day back when only the defect found nobody", () => {
  const { disk, left, run, sentry } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      yield* TestClock.adjust("5 seconds")
      left()
      sentry.answer = SentryOffline
      yield* fail(new TypeError("x"))
      yield* lookAway
      left()
      expect((yield* Schema.decodeEffect(Kept)(disk.get(DataPath.REPORT) ?? "")).crash).toEqual([])
      sentry.answer = SentryFine
      yield* TestClock.adjust("6 minutes")
      expect(left()).toEqual(["TypeError"])
    })
  )
})

it.effect("drops what Sentry refuses, and waits a day with what it does not want now", () => {
  const { disk, left, run, sentry } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      yield* TestClock.adjust("5 seconds")
      sentry.answer = { status: 400, limit: null, retry: null }
      yield* fail(new TypeError("x"))
      yield* TestClock.adjust("5 seconds")
      expect(waiting(disk).crash).toEqual([])
      sentry.answer = { status: 429, limit: null, retry: null }
      yield* fail(new RangeError("x"))
      yield* TestClock.adjust("5 seconds")
      sentry.answer = SentryFine
      left()
      yield* TestClock.adjust("1 hour")
      expect(left()).toEqual([])
      yield* TestClock.adjust("1 day")
      expect(left()).toEqual(["RangeError", "app.day 1"])
    })
  )
})

it.effect("leaves counts and times on the disk when it ends, and tells them with the next start", () => {
  const disk = agreed()
  const [first, second] = [fallen("1.0.0", disk), fallen("1.0.0", disk)]
  return Effect.gen(function* () {
    yield* first.run(
      Effect.gen(function* () {
        yield* lookAway
        first.left()
        yield* Count(UsageName.JOB, { kind: "copy" })
        yield* Time(TimeName.JOB, { kind: "copy" }, 1_234)
      })
    )
    expect(waiting(disk).batch).toEqual([["job.end 1", "job.time 1200"]])
    expect(first.left()).toEqual([])
    yield* second.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("5 seconds")
        // Its own first, so that a network that swallows everything costs nothing old.
        expect(second.sentry.letter[0]?.body).toContain("app.start")
        expect(second.left()).toEqual(["app.start 1", "job.end 1", "job.time 1200"])
        expect(waiting(disk).batch).toEqual([])
      })
    )
  })
})

const lingering = (disk = agreed()) => world({ linger: true }, disk)
/** Sentry was reached, and since then something happened. */
const busy = Effect.gen(function* () {
  yield* Count(UsageName.JOB, { kind: "copy" })
  yield* fail(new TypeError("x"))
})

it.effect("tells what is left before it ends, defects first, and leaves nothing on the disk", () => {
  const { disk, left, run, sentry } = lingering()
  return Effect.gen(function* () {
    yield* run(
      Effect.gen(function* () {
        yield* TestClock.adjust("5 seconds")
        left()
        yield* busy
      })
    )
    expect(sentry.letter[0]?.body).toContain("TypeError")
    expect(left()).toEqual(["TypeError", "job.end 1"])
    expect(waiting(disk)).toEqual({ crash: [], batch: [] })
  })
})

it.effect("stays no moment for what may not leave", () =>
  Effect.gen(function* () {
    // Nobody was reached in this run, so its counts are not risked.
    const unproved = lingering()
    yield* unproved.run(Effect.void)
    expect(unproved.left()).toEqual([])
    expect(waiting(unproved.disk).batch).toEqual([["app.day 1", "app.start 1"]])
    // The hour is not over.
    const early = lingering(new Map())
    yield* early.run(
      Effect.gen(function* () {
        yield* (yield* ReportUsecase).show(undefined)
        yield* busy
      })
    )
    expect(early.left()).toEqual([])
    expect(waiting(early.disk).crash).toEqual(["TypeError"])
    const refused = lingering()
    yield* refused.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("5 seconds")
        refused.left()
        yield* busy
        yield* (yield* ReportUsecase).choose({ enabled: false })
      })
    )
    expect(refused.left()).toEqual([])
  })
)

/** A run that ends six seconds after its start, while the test goes on. */
const ended = ({ left, run }: ReturnType<typeof world>, last: () => void) =>
  Effect.gen(function* () {
    const fiber = yield* run(
      Effect.gen(function* () {
        yield* Effect.sleep("6 seconds")
        left()
        yield* busy
        last()
      })
    ).pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("6 seconds")
    return fiber
  })

it.effect("ends in time when nobody answers, and keeps what may be told again", () => {
  const own = lingering()
  return Effect.gen(function* () {
    const fiber = yield* ended(own, () => void (own.sentry.answer = "never"))
    yield* TestClock.adjust("2400 millis")
    expect(fiber.pollUnsafe()).toBeUndefined()
    yield* TestClock.adjust("200 millis")
    yield* Fiber.join(fiber)
    expect(own.left()).toEqual(["TypeError"])
    expect(own.sentry.given).toBe(1)
    expect(waiting(own.disk)).toEqual({ crash: ["TypeError"], batch: [["job.end 1"]] })
  })
})

it.effect("ends at once when the next Find3r wants the directory", () => {
  const own = lingering()
  return Effect.gen(function* () {
    const fiber = yield* ended(own, () => void (own.sentry.answer = "never"))
    yield* TestClock.adjust("500 millis")
    expect(own.left()).toEqual(["TypeError"])
    expect(fiber.pollUnsafe()).toBeUndefined()
    const next = Effect.scoped(Layer.build(FileHeldFrom(own.disk)))
    const other = yield* Effect.forkChild(next, { startImmediately: true })
    yield* TestClock.adjust("60 millis")
    yield* Fiber.join(fiber)
    yield* Fiber.join(other)
    expect(own.sentry.given).toBe(1)
    expect(waiting(own.disk)).toEqual({ crash: ["TypeError"], batch: [["job.end 1"]] })
  })
})

it.effect("begins no count that it could not wait for", () => {
  const own = lingering()
  return Effect.gen(function* () {
    const fiber = yield* ended(own, () => void (own.sentry.delay = "1600 millis"))
    yield* TestClock.adjust("1700 millis")
    yield* Fiber.join(fiber)
    expect(own.left()).toEqual(["TypeError"])
    expect(waiting(own.disk)).toEqual({ crash: [], batch: [["job.end 1"]] })
  })
})

it.effect("counts the day of a run that ended before it could tell anything", () => {
  const disk = agreed()
  return Effect.gen(function* () {
    yield* fallen("1.0.0", disk).run(Effect.void)
    yield* fallen("1.0.0", disk).run(Effect.void)
    expect(waiting(disk).batch).toEqual([["app.day 1", "app.start 2"]])
  })
})

it.effect("never tells a count twice: lost when nobody answers, kept when it cannot have arrived", () => {
  const disk = agreed()
  const world = fallen("1.0.0", disk)
  return Effect.gen(function* () {
    yield* fallen("1.0.0", disk).run(Effect.void)
    yield* world.run(
      Effect.gen(function* () {
        world.sentry.answer = SentrySilent
        yield* TestClock.adjust("5 seconds")
        // What an earlier run left is not risked while nobody has answered yet.
        expect(world.left()).toEqual(["app.start 1"])
        expect(waiting(disk).batch).toEqual([["app.day 1", "app.start 1"]])
        world.sentry.answer = SentryFine
        yield* Count(UsageName.JOB, { kind: "copy" })
        yield* lookAway
        expect(world.left()).toEqual(["app.day 1", "app.start 1", "job.end 1"])
      })
    )
  })
})

it.effect("puts an old batch back when the network goes before it leaves", () => {
  const disk = agreed()
  const world = fallen("1.0.0", disk)
  return Effect.gen(function* () {
    yield* fallen("1.0.0", disk).run(Effect.void)
    yield* world.run(
      Effect.gen(function* () {
        world.sentry.follow = [SentryFine, SentryOffline]
        yield* TestClock.adjust("5 seconds")
        expect(world.left()).toEqual(["app.day 1", "app.start 1", "app.start 1"])
        expect(waiting(disk).batch).toEqual([["app.day 1", "app.start 1"]])
        yield* TestClock.adjust("6 minutes")
        expect(world.left()).toEqual(["app.day 1", "app.start 1"])
        expect(waiting(disk).batch).toEqual([])
      })
    )
  })
})

it.effect("a no takes back what waits, in the same write, and nothing of it returns when Find3r ends", () => {
  const disk = agreed()
  const { left, run, sentry } = fallen("1.0.0", disk)
  return Effect.gen(function* () {
    yield* fallen("1.0.0", disk).run(fail(new RangeError("x")))
    expect(waiting(disk)).toEqual({ crash: ["RangeError"], batch: [["app.day 1", "app.start 1"]] })
    yield* run(
      Effect.gen(function* () {
        const report = yield* ReportUsecase
        sentry.answer = SentryOffline
        yield* fail(new TypeError("x"))
        yield* Time(TimeName.JOB, {}, 5)
        yield* TestClock.adjust("1 second")
        yield* report.choose({ enabled: false })
        expect(waiting(disk)).toEqual({ crash: [], batch: [] })
        yield* Time(TimeName.JOB, {}, 5)
      })
    )
    expect(waiting(disk)).toEqual({ crash: [], batch: [] })
    expect(disk.get(DataPath.REPORT)).toContain('"choice": false')
    expect(left()).toEqual([])
    const again = fallen("1.0.0", disk)
    yield* again.run(
      Effect.gen(function* () {
        yield* (yield* ReportUsecase).choose({ enabled: true })
        yield* TestClock.adjust("5 seconds")
        expect(again.left()).toEqual([])
      })
    )
  })
})

it.effect("tries once more, when it ends, to keep a no that the disk refused", () => {
  const { disk, run } = world({}, agreed())
  return Effect.gen(function* () {
    yield* run(
      Effect.gen(function* () {
        const [report, file] = [yield* ReportUsecase, yield* FileMemory]
        yield* file.failAfter(0)
        yield* Effect.flip(report.choose({ enabled: false }))
        expect(disk.get(DataPath.REPORT)).toContain('"choice":true')
        yield* file.heal
      })
    )
    expect(disk.get(DataPath.REPORT)).toContain('"choice": false')
  })
})

it.effect("ends without a word when the disk is gone", () => {
  const { disk, run } = world({}, agreed())
  const before = new Map(disk)
  return Effect.gen(function* () {
    yield* run(Effect.flatMap(FileMemory, (file) => file.failAfter(0)))
    expect(disk).toEqual(before)
  })
})

for (const [name, own, before, after] of [
  ["nobody has answered", { choice: null }, false, true],
  ["the yes was said to a notice without times", {}, true, true]
] as const) {
  it.effect(`takes no time before a notice that names it was seen: ${name}`, () => {
    const { left, run } = world({}, recordOf({ ...own, used: "1970-01-01" }))
    const timed = () => left().filter((one) => !one.startsWith("app"))
    const both = Effect.andThen(Count(UsageName.JOB, {}), Time(TimeName.JOB, {}, 5))
    return run(
      Effect.gen(function* () {
        const report = yield* ReportUsecase
        expect(yield* report.recall(undefined)).toEqual({ state: ReportState.ON, notice: true })
        yield* both
        yield* lookAway
        expect(timed()).toEqual(before ? ["job.end 1"] : [])
        yield* TestClock.adjust("2 hours")
        timed()
        yield* report.show(undefined)
        yield* both
        yield* lookAway
        // Whether times may leave is asked anew. Errors and counts go on as before.
        expect(timed()).toEqual(["job.end 1"])
        yield* TestClock.adjust("1 hour")
        expect(timed()).toEqual(["job.time 5"])
        expect((yield* report.recall(undefined)).notice).toBe(after)
        yield* both
        expect(yield* report.choose({ enabled: true })).toEqual({ state: ReportState.ON, notice: false })
        yield* lookAway
        expect(timed()).toEqual(["job.end 1", "job.time 5"])
      })
    )
  })
}

it.effect("does not ask somebody again who said no before times were named", () => {
  const { disk, run } = world({}, recordOf({ choice: false }))
  const before = new Map(disk)
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      expect(yield* report.recall(undefined)).toEqual({ state: ReportState.OFF, notice: false })
      expect(yield* report.show(undefined)).toEqual({ state: ReportState.OFF, notice: false })
      expect(disk).toEqual(before)
    })
  )
})

it.effect("holds back what an earlier run left when it has times that may not leave yet", () => {
  const disk = recordOf({ choice: null, shown: 0, seen: 0 })
  return Effect.gen(function* () {
    yield* TestClock.setTime(1_000)
    yield* world({}, disk).run(Time(TimeName.JOB, {}, 5))
    expect(waiting(disk).batch).toEqual([["app.start 1", "job.time 5"]])
    const later = world({}, disk)
    yield* later.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("30 minutes")
        expect(later.left()).toEqual([])
        yield* TestClock.adjust("31 minutes")
        expect(later.left()).toEqual(["app.day 1", "app.start 1", "app.start 1", "job.time 5"])
      })
    )
  })
})

it.effect("throws away what waits for more than five days, or comes from far ahead", () => {
  const batch = { version: "1.0.0", count: [{ name: "job.end", count: 1, attribute: {} }], time: [] }
  const day = 86_400_000
  const pending = { crash: [], batch: [0, 9 * day, 20 * day].map((epoch) => ({ ...batch, epoch })) }
  const { left, run } = world({}, recordOf({ notice: 2, pending }))
  return Effect.gen(function* () {
    yield* TestClock.setTime(10 * day)
    yield* run(
      Effect.gen(function* () {
        yield* TestClock.adjust("5 seconds")
        expect(left()).toEqual(["app.day 1", "app.start 1", "job.end 1"])
      })
    )
  })
})

it.effect("leaves nothing older than five days on the disk when it ends", () => {
  const crash = { type: CrashName.TYPE, source: FaultSource.JOB, frame: [] }
  const kept = { id: "0".repeat(32), epoch: 0, version: "1.0.0", tried: null, crash }
  const { disk, run } = world({}, recordOf({ notice: 2, pending: { crash: [kept], batch: [] } }))
  return Effect.gen(function* () {
    yield* TestClock.setTime(6 * 86_400_000)
    yield* run(Effect.void)
    expect(waiting(disk).crash).toEqual([])
  })
})

it.effect("throws away what waits where nobody may report any more, and touches nothing else", () => {
  const disk = agreed()
  return Effect.gen(function* () {
    yield* fallen("1.0.0", disk).run(Effect.void)
    yield* world({ enabled: false }, disk).run(Effect.void)
    expect(waiting(disk)).toEqual({ crash: [], batch: [] })
    expect(disk.get(DataPath.REPORT)).toContain('"choice": true')
    const broken = new Map([[DataPath.REPORT, "{"] as const])
    yield* world({ enabled: false }, broken).run(Effect.void)
    expect(broken.get(DataPath.REPORT)).toBe("{")
  })
})

it.effect("has a panic on the disk before it is told, also while nothing may leave", () => {
  const own = { target: Option.some({ ...target, source: ["app/desktop/gpui/src/finder.rs"] }) }
  const [open, shut] = [world(own, agreed()), world(own, recordOf({ choice: null }))]
  return Effect.gen(function* () {
    open.sentry.answer = "never"
    yield* open.run(
      Effect.gen(function* () {
        const waits = yield* Effect.forkChild((yield* ReportUsecase).panic(panicAt(7)))
        yield* TestClock.adjust("1 second")
        expect(open.sentry.letter).toHaveLength(1)
        expect(waiting(open.disk).crash).toEqual(["Panic"])
        yield* Fiber.interrupt(waits)
      })
    )
    expect(waiting(open.disk).crash).toEqual(["Panic"])
    yield* shut.run(Effect.flatMap(ReportUsecase, (report) => report.panic(panicAt(7))))
    expect(shut.left()).toEqual([])
    expect(waiting(shut.disk).crash).toEqual(["Panic"])
  })
})

it.effect("notes no word that is not one of ours", () => {
  const { disk, run } = world({}, agreed())
  return Effect.gen(function* () {
    yield* run(
      Effect.gen(function* () {
        yield* Count(UsageName.JOB, { kind: "my salary.xlsx" })
        yield* Time(TimeName.JOB, { kind: "https://nas.test/" }, 5)
      })
    )
    expect(waiting(disk).batch).toEqual([["app.day 1", "app.start 1"]])
  })
})

it.effect("tells how long the start took", () => {
  const { left, run } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      const context = yield* Effect.context<never>()
      yield* Effect.scoped(Layer.build(ReadyFrom(() => 412))).pipe(Effect.provideContext(context))
      yield* TestClock.adjust("5 seconds")
      expect(left()).toEqual(["app.day 1", "app.ready 410", "app.start 1"])
    })
  )
})

it.effect("counts the day although it closes while the disk is still busy with it", () => {
  const { disk, left, run } = world({}, agreed())
  return Effect.gen(function* () {
    const fiber = yield* run(
      Effect.gen(function* () {
        yield* (yield* FileMemory).delay("1 second")
        // The round begins after five.
        yield* Effect.sleep("5500 millis")
      })
    ).pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("5500 millis")
    yield* TestClock.adjust("10 seconds")
    yield* Fiber.join(fiber)
    expect(left()).toEqual([])
    expect(waiting(disk).batch).toEqual([["app.day 1", "app.start 1"]])
  })
})

const newest = { notice: 3 }
const agreedNow = (own: object = {}) => recordOf({ notice: 3, ...own })
const list = CountRequest(TrafficRequest.LIST)
const move = (times: number, size = 1_500) =>
  Effect.replicateEffect(CountFile(TrafficDirection.UPLOAD, size), times, { discard: true })
/** The totals that wait on the disk. */
const waitingTraffic = (disk: ReadonlyMap<string, string>) =>
  (Schema.decodeSync(Kept)(disk.get(DataPath.REPORT) ?? "").pending?.traffic ?? []).map(({ count }) =>
    count.map((one) => `${one.name} ${one.count}`)
  )
const traffic = (left: () => ReadonlyArray<string>) => left().filter((one) => /^(transfer|s3)/.test(one))

it.effect("tells traffic once an hour, and bytes only with ten transfers in them", () => {
  const { left, run } = world({}, agreedNow())
  return run(
    Effect.gen(function* () {
      yield* move(9)
      yield* list
      yield* TestClock.adjust("59 minutes")
      expect(traffic(left)).toEqual([])
      yield* TestClock.adjust("2 minutes")
      expect(traffic(left)).toEqual(["s3.request 1", "transfer.file 9"])
      yield* move(1)
      yield* TestClock.adjust("61 minutes")
      expect(traffic(left)).toEqual(["transfer.byte 15000", "transfer.file 1"])
      yield* TestClock.adjust("5 hours")
      expect(traffic(left)).toEqual([])
    })
  )
})

it.effect("notes no traffic of somebody who agreed to less, and goes on with the rest", () => {
  const { left, run } = world({}, agreed())
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      yield* move(10)
      yield* Count(UsageName.JOB, { kind: "copy" })
      yield* Time(TimeName.JOB, {}, 5)
      yield* TestClock.adjust("61 minutes")
      expect(left()).toEqual(["app.day 1", "app.start 1", "job.end 1", "job.time 5"])
      expect(yield* report.recall(newest)).toEqual({ state: ReportState.ON, notice: true })

      yield* report.show(newest)
      yield* list
      yield* Time(TimeName.JOB, {}, 6)
      yield* TestClock.adjust("59 minutes")
      // The hour of what was agreed to does not begin again.
      expect(left()).toEqual(["job.time 6"])
      yield* TestClock.adjust("2 minutes")
      expect(left()).toEqual(["s3.request 1"])
      expect((yield* report.recall(newest)).notice).toBe(true)
      expect(yield* report.choose({ enabled: true, ...newest })).toEqual({ state: ReportState.ON, notice: false })
    })
  )
})

it.effect("an app that shows an older notice agrees to no more than that, and is not asked again", () => {
  const { disk, left, run } = world()
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      yield* report.show(undefined)
      expect(yield* report.choose({ enabled: true })).toEqual({ state: ReportState.ON, notice: false })
      expect((yield* report.recall(undefined)).notice).toBe(false)
      expect((yield* report.recall(newest)).notice).toBe(true)
      yield* move(10)
      yield* TestClock.adjust("3 hours")
      expect(traffic(left)).toEqual([])

      yield* report.choose({ enabled: true, ...newest })
      // The old tab beside it says yes once more, which takes nothing back.
      yield* report.choose({ enabled: true })
      expect((yield* report.recall(newest)).notice).toBe(false)
      yield* list
      yield* TestClock.adjust("61 minutes")
      expect(traffic(left)).toEqual(["s3.request 1"])
      // A page of a later version can name more than this server knows.
      expect((yield* report.recall({ notice: 9 })).notice).toBe(false)
      yield* report.choose({ enabled: true, notice: 9 })
      expect(disk.get(DataPath.REPORT)).toContain('"notice": 3')
    })
  )
})

it.effect("a no takes back every notice, so that an older yes brings no traffic back", () => {
  const { disk, left, run } = world({}, agreedNow({ seen: 0, traffic: 0 }))
  return run(
    Effect.gen(function* () {
      const report = yield* ReportUsecase
      yield* move(10)
      yield* report.choose({ enabled: false, ...newest })
      expect(Object.keys(JSON.parse(disk.get(DataPath.REPORT) ?? "")).sort()).toEqual(
        ["choice", "crash", "day", "shown", "used"].sort()
      )
      yield* move(10)
      yield* report.choose({ enabled: true })
      yield* move(10)
      yield* TestClock.adjust("3 hours")
      expect(traffic(left)).toEqual([])
      yield* report.choose({ enabled: true, ...newest })
      yield* list
      yield* TestClock.adjust("61 minutes")
      expect(traffic(left)).toEqual(["s3.request 1"])
    })
  )
})

it.effect("a no holds against a yes that the disk is still busy with, also for what waits", () => {
  const moved = {
    epoch: 0,
    version: "1.0.0",
    count: [{ name: "s3.request", count: 3, attribute: { operation: "list" } }]
  }
  const { disk, left, run } = world(
    {},
    recordOf({ choice: null, shown: null, pending: { crash: [], batch: [], traffic: [moved] } })
  )
  return run(
    Effect.gen(function* () {
      const [report, memory] = [yield* ReportUsecase, yield* FileMemory]
      yield* memory.delay("20 seconds")
      const yes = yield* Effect.forkChild(report.choose({ enabled: true, ...newest }))
      yield* TestClock.adjust("1 second")
      const no = yield* Effect.forkChild(report.choose({ enabled: false, ...newest }))
      // The yes is on the disk now, and the no will be in 20 seconds.
      yield* TestClock.adjust("20 seconds")
      const isYes = (yield* Schema.decodeEffect(Kept)(disk.get(DataPath.REPORT) ?? "")).choice === true
      yield* list
      yield* fail(new TypeError("between"))
      yield* TestClock.adjust("18 seconds")
      const between = left()
      yield* TestClock.adjust("2 minutes")
      yield* memory.delay(0)
      yield* Effect.all([Fiber.join(yes), Fiber.join(no)])
      yield* TestClock.adjust("2 hours")
      expect([isYes, between, left()]).toEqual([true, [], []])
      expect(yield* report.recall(newest)).toEqual({ state: ReportState.OFF, notice: false })
      expect(waitingTraffic(disk)).toEqual([])
    })
  )
})

it.effect("keeps a total that found nobody as it was told, and never repeats one that may have arrived", () => {
  const { left, run, sentry } = world({}, agreedNow())
  return run(
    Effect.gen(function* () {
      yield* lookAway
      left()
      sentry.answer = SentryOffline
      yield* move(10, 1_049)
      yield* TestClock.adjust("61 minutes")
      left()
      sentry.answer = SentryFine
      yield* TestClock.adjust("6 minutes")
      expect(traffic(left)).toEqual(["transfer.byte 10000", "transfer.file 10"])
      sentry.answer = SentrySilent
      yield* list
      yield* TestClock.adjust("61 minutes")
      left()
      sentry.answer = SentryFine
      yield* TestClock.adjust("3 hours")
      expect(traffic(left)).toEqual([])
    })
  )
})

it.effect("leaves traffic on the disk when it ends, without the bytes of a few files, and tells it later", () =>
  Effect.gen(function* () {
    const disk = agreedNow()
    const first = world({}, disk)
    yield* first.run(Effect.andThen(move(9), list))
    expect(waitingTraffic(disk)).toEqual([["transfer.file 9", "s3.request 1"]])
    const second = world({}, disk)
    yield* second.run(move(10))
    // The nine of before are gone for good, or somebody could tell them by what was added.
    expect(waitingTraffic(disk)).toEqual([["transfer.file 19", "s3.request 1", "transfer.byte 15000"]])
    const third = world({}, disk)
    yield* third.run(
      Effect.gen(function* () {
        yield* lookAway
        expect(traffic(third.left)).toEqual(["s3.request 1", "transfer.byte 15000", "transfer.file 19"])
      })
    )
    expect(waitingTraffic(disk)).toEqual([])
  })
)

it.effect("lets kept traffic wait for its own hour, while the other counts leave", () =>
  Effect.gen(function* () {
    const disk = recordOf({ notice: 2, traffic: 0 })
    yield* world({}, disk).run(list)
    const { left, run } = world({}, disk)
    yield* run(
      Effect.gen(function* () {
        yield* lookAway
        expect(left()).toContain("app.start 1")
        expect(waitingTraffic(disk)).toEqual([["s3.request 1"]])
        yield* TestClock.adjust("1 hour")
        expect(traffic(left)).toEqual(["s3.request 1"])
      })
    )
  })
)

it.effect("tells kept traffic when its window closes, if somebody is there", () =>
  Effect.gen(function* () {
    const { disk, left, run } = world({ linger: true }, agreedNow())
    yield* run(
      Effect.gen(function* () {
        yield* lookAway
        left()
        yield* list
      })
    )
    expect(left()).toEqual(["s3.request 1"])
    expect(waitingTraffic(disk)).toEqual([])
  })
)
