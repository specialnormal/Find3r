import { Effect, Schedule } from "effect"

import type { ReportRecord } from "@/server/entity/report.entity"

import type { Stage } from "./report-stage.bun"

/**
 * What a person, a network and a computer do to a Find3r that reports, and what must come of it. Every core has to
 * answer all of them alike: the main line is held to what stands here, and Edge to the same list.
 */
export interface ReportScenario {
  readonly name: string
  readonly play: (stage: Stage, see: (what: string, value: unknown) => void) => Effect.Effect<void, unknown, never>
  readonly want: Readonly<Record<string, unknown>>
}

const panicAt = (line: number) => ({ place: { path: "src/finder.rs", line, column: 5 } })
/** Well past the five seconds before the first report, for a computer that has other work. */
const first = Effect.promise(() => Bun.sleep(8_000))
/** What waits, without what differs between two runs. */
const waits = (record: ReportRecord | undefined) => ({
  crash: (record?.pending?.crash ?? []).map(({ crash }) => crash.type),
  batch: (record?.pending?.batch ?? []).map(({ count, time }) =>
    [...count.map((one) => `${one.name} ${one.count}`), ...time.map(({ name }) => name)].sort()
  )
})
const nothing = { crash: [], batch: [] }
/** What waits once no defect does, or after five seconds. One arrives before the core knows it and forgets it. */
const told = (stage: Stage) =>
  stage.read.pipe(
    // A file that cannot be read says nothing.
    Effect.map((record) => (record === undefined ? undefined : waits(record))),
    Effect.repeat({
      until: (left) => left?.crash.length === 0,
      schedule: Schedule.max([Schedule.spaced("50 millis"), Schedule.recurs(100)])
    })
  )
/**
 * Until what is due with the first report has arrived and the core knows it, however slow the computer is. The usual wait
 * comes first, so that whatever arrives too much is seen as well.
 */
const due = (stage: Stage, word: string, count = 1) =>
  first.pipe(
    Effect.andThen(stage.came(word, count)),
    Effect.andThen(
      stage.read.pipe(
        Effect.filterOrFail(
          (record) =>
            record !== undefined &&
            [record.pending?.crash, record.pending?.batch, record.pending?.traffic].every(
              (one) => (one ?? []).length === 0
            ),
          () => "waits"
        ),
        Effect.retry(Schedule.spaced("50 millis")),
        Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die(`${word} still waits.`) })
      )
    )
  )
const begun = ["app.day 1", "app.ready distribution millisecond", "app.start 1"]
const acted = "remote.connect 1"
const left = ["app.day 1", "app.ready", "app.start 1"]
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)

export const ReportScenarioAll: ReadonlyArray<ReportScenario> = [
  {
    name: "says and keeps nothing before the notice was seen",
    play: (stage, see) =>
      Effect.gen(function* () {
        const core = yield* stage.start()
        see("recall", (yield* core.ask("ReportRecall", null)).value)
        yield* core.ask("ReportPanic", panicAt(1))
        yield* first
        yield* stage.close(core)
        see("heard", yield* stage.heard)
        see("file", yield* stage.read)
      }).pipe(Effect.scoped),
    want: { recall: { state: "on", notice: true }, heard: [], file: undefined }
  },
  {
    name: "sends after a yes, and nothing after a no, not even what waits",
    play: (stage, see) =>
      Effect.gen(function* () {
        const core = yield* stage.start()
        yield* core.ask("ReportShow", null)
        see("yes", (yield* core.ask("ReportChoose", { enabled: true })).value)
        yield* core.ask("ReportPanic", panicAt(1))
        see("panic", yield* stage.heard)
        yield* due(stage, "app.day")
        see("heard", yield* stage.heard)
        yield* stage.say("silent")
        yield* core.ask("ReportPanic", panicAt(2)).pipe(Effect.timeoutOption("1 second"), Effect.forkChild)
        // It is on the disk before it goes out, however slow the computer is.
        yield* stage.arrived
        yield* stage.heard
        see("waits", waits(yield* stage.read))
        yield* stage.kill(core)

        const next = yield* stage.start()
        see("no", (yield* next.ask("ReportChoose", { enabled: false })).value)
        see("gone", waits(yield* stage.read))
        yield* next.ask("ReportPanic", panicAt(3))
        yield* first
        yield* stage.close(next)
        see("silence", yield* stage.heard)
        const { choice, pending } = (yield* stage.read) ?? {}
        see("kept", { choice, pending })
      }).pipe(Effect.scoped),
    want: {
      yes: { state: "on", notice: false },
      panic: ["Panic"],
      heard: ["app.day 1"],
      waits: { crash: ["Panic"], batch: [] },
      no: { state: "off", notice: false },
      gone: nothing,
      silence: [],
      kept: { choice: false, pending: undefined }
    }
  },
  {
    name: "lets nothing out once a no is answered, although a report was on its way",
    play: (stage, see) =>
      Effect.gen(function* () {
        yield* stage.write({})
        const gate = yield* stage.gate
        const core = yield* stage.start({}, gate.port)
        yield* core.tell("ReportPanic", panicAt(1))
        yield* gate.opened
        see("no", (yield* core.ask("ReportChoose", { enabled: false })).value)
        yield* gate.release
        yield* first
        see("heard", yield* stage.heard)
      }).pipe(Effect.scoped),
    want: { no: { state: "off", notice: false }, heard: [] }
  },
  {
    name: "leaves what it counted on the disk when it closes, and tells it with the next start",
    play: (stage, see) =>
      Effect.gen(function* () {
        yield* stage.write({})
        const core = yield* stage.start()
        yield* core.ask("ReportRecall", null)
        yield* stage.close(core)
        see("closed", { heard: yield* stage.heard, ...waits(yield* stage.read) })
        yield* stage.start()
        yield* due(stage, "app.start", 2)
        see("heard", yield* stage.heard)
        see("waits", waits(yield* stage.read))
      }).pipe(Effect.scoped),
    want: {
      closed: { heard: [], crash: [], batch: [left] },
      heard: ["app.day 1", "app.ready distribution millisecond", "app.ready distribution millisecond"].concat(
        "app.start 1",
        "app.start 1"
      ),
      waits: nothing
    }
  },
  {
    name: "tells what is left when its window closes, and keeps nothing",
    play: (stage, see) =>
      Effect.gen(function* () {
        yield* stage.write({})
        const core = yield* stage.start()
        yield* due(stage, "app.start")
        see("before", yield* stage.heard)
        yield* stage.act(core)
        yield* stage.close(core)
        see("heard", yield* stage.heard)
        see("waits", waits(yield* stage.read))
      }).pipe(Effect.scoped),
    want: { before: begun, heard: [acted], waits: nothing }
  },
  {
    name: "ends soon although nobody answers, and never tells that count again",
    play: (stage, see) =>
      Effect.gen(function* () {
        yield* stage.write({})
        const core = yield* stage.start()
        yield* due(stage, "app.start")
        yield* stage.heard
        yield* stage.act(core)
        yield* stage.say("silent")
        const from = Date.now()
        see("code", yield* stage.close(core))
        // Two and a half seconds, and what a busy computer needs. An answer may take five.
        see("soon", Date.now() - from < 4_500)
        see("heard", yield* stage.heard)
        yield* stage.say(200)
        yield* stage.start()
        yield* due(stage, "app.start")
        see("later", yield* stage.heard)
      }).pipe(Effect.scoped),
    want: { code: 0, soon: true, heard: [acted], later: ["app.ready distribution millisecond", "app.start 1"] }
  },
  {
    name: "lets a window in that opens again while it still sends, whose no is the last word",
    play: (stage, see) =>
      Effect.gen(function* () {
        yield* stage.write({})
        const core = yield* stage.start()
        yield* due(stage, "app.start")
        yield* stage.heard
        yield* stage.act(core)
        yield* stage.say("silent")
        yield* stage.shut(core)
        // The request is on its way now, and nobody answers it.
        yield* stage.arrived
        // It fails when the directory is still in use.
        const next = yield* stage.start()
        see("no", (yield* next.ask("ReportChoose", { enabled: false })).value)
        yield* stage.heard
        yield* stage.say(200)
        yield* first
        yield* stage.close(next)
        see("heard", yield* stage.heard)
        const { choice, pending } = (yield* stage.read) ?? {}
        see("kept", { choice, pending })
      }).pipe(Effect.scoped),
    want: { no: { state: "off", notice: false }, heard: [], kept: { choice: false, pending: undefined } }
  },
  {
    name: "sends nothing when it closes before anybody has answered the notice",
    play: (stage, see) =>
      Effect.gen(function* () {
        yield* stage.write({ choice: null, notice: undefined, shown: Date.now(), seen: Date.now() })
        const core = yield* stage.start()
        yield* core.ask("ReportPanic", panicAt(1))
        yield* stage.close(core)
        see("heard", yield* stage.heard)
        see("waits", waits(yield* stage.read).crash)
      }).pipe(Effect.scoped),
    want: { heard: [], waits: ["Panic"] }
  },
  {
    name: "ends with its window when an update has just opened that",
    play: (stage, see) =>
      Effect.gen(function* () {
        yield* stage.write({})
        const core = yield* stage.start({ FIND3R_LINGER: "false" })
        yield* due(stage, "app.start")
        yield* stage.heard
        yield* stage.act(core)
        yield* stage.close(core)
        see("heard", yield* stage.heard)
        see("waits", waits(yield* stage.read))
      }).pipe(Effect.scoped),
    want: { heard: [], waits: { crash: [], batch: [[acted]] } }
  },
  {
    name: "loses nothing while nobody can be reached, and tells a defect as the one it was",
    play: (stage, see) =>
      Effect.gen(function* () {
        yield* stage.write({})
        yield* stage.leave
        const core = yield* stage.start()
        yield* core.ask("ReportPanic", panicAt(1))
        yield* first
        yield* stage.close(core)
        const record = yield* stage.read
        see("waits", waits(record))
        see("day", record?.crash)
        yield* stage.arrive
        yield* stage.start()
        yield* due(stage, "Panic")
        const [event, ...more] = yield* stage.event
        const [kept] = record?.pending?.crash ?? []
        see("same", [event?.event_id === kept?.id, event?.timestamp === (kept?.epoch ?? 0) / 1_000, more.length])
        see("after", yield* told(stage))
      }).pipe(Effect.scoped),
    want: { waits: { crash: ["Panic"], batch: [left] }, day: [], same: [true, true, 0], after: nothing }
  },
  ...([200, 302, 403, 429, 500, "reset", "silent"] as const).map((mood): ReportScenario => ({
    name: `after ${mood} it ${mood === 200 || mood === 403 ? "forgets" : "keeps"} the defect, and asks no more that day`,
    play: (stage, see) =>
      Effect.gen(function* () {
        yield* stage.write({})
        yield* stage.say(mood)
        const core = yield* stage.start()
        yield* core.ask("ReportPanic", panicAt(1))
        const before = yield* stage.event
        see("told", before.length)
        see("waits", waits(yield* stage.read).crash)
        yield* stage.kill(core)
        if (mood === "reset") yield* stage.arrive
        yield* stage.say(200)
        const again = yield* stage.start()
        yield* again.ask("ReportPanic", panicAt(1))
        yield* first
        see("again", (yield* stage.event).length)
        yield* stage.kill(again)

        // The next day, as far as the file knows.
        const record = yield* stage.read
        const pending = record?.pending
        const crash = (pending?.crash ?? []).map((one) => ({ ...one, tried: yesterday }))
        yield* stage.write({ ...record, day: yesterday, pending: { batch: [], crash } })
        yield* stage.start()
        yield* mood === 200 || mood === 403 ? first : due(stage, "Panic")
        see(
          "tomorrow",
          (yield* stage.event).map(({ event_id }) => event_id === before[0]?.event_id)
        )
      }).pipe(Effect.scoped),
    want: {
      told: 1,
      waits: mood === 200 || mood === 403 ? [] : ["Panic"],
      again: 0,
      tomorrow: mood === 200 || mood === 403 ? [] : [true]
    }
  })),
  {
    name: "tells five different defects a day",
    play: (stage, see) =>
      Effect.gen(function* () {
        yield* stage.write({})
        const core = yield* stage.start()
        for (const line of [1, 1, 2, 3, 4, 5, 6]) yield* core.ask("ReportPanic", panicAt(line))
        see("heard", yield* stage.heard)
        see("waits", waits(yield* stage.read))
      }).pipe(Effect.scoped),
    want: { heard: ["Panic", "Panic", "Panic", "Panic", "Panic"], waits: nothing }
  },
  {
    name: "shows the notice again to whoever agreed before times were named, and takes none until then",
    play: (stage, see) =>
      Effect.gen(function* () {
        yield* stage.write({ notice: undefined })
        const core = yield* stage.start()
        see("recall", (yield* core.ask("ReportRecall", null)).value)
        yield* due(stage, "app.start")
        see("heard", yield* stage.heard)
        see("show", (yield* core.ask("ReportShow", null)).value)
        see("seen", typeof (yield* stage.read)?.seen)
        see("yes", (yield* core.ask("ReportChoose", { enabled: true })).value)
      }).pipe(Effect.scoped),
    want: {
      recall: { state: "on", notice: true },
      heard: ["app.day 1", "app.start 1"],
      show: { state: "on", notice: true },
      seen: "number",
      yes: { state: "on", notice: false }
    }
  },
  {
    name: "sends an hour after the notice was seen, without an answer",
    play: (stage, see) =>
      Effect.gen(function* () {
        const before = Date.now() - 3_600_000
        yield* stage.write({ choice: null, notice: undefined, shown: before, seen: before })
        yield* stage.start()
        yield* due(stage, "app.start")
        see("heard", yield* stage.heard)
      }).pipe(Effect.scoped),
    want: { heard: begun }
  },
  {
    name: "throws away what waits when the operator wants no reports",
    play: (stage, see) =>
      Effect.gen(function* () {
        yield* stage.write({})
        yield* stage.close(yield* stage.start().pipe(Effect.tap((core) => core.ask("ReportRecall", null))))
        see("before", waits(yield* stage.read).batch.length)
        const core = yield* stage.start({ FIND3R_REPORT: "false" })
        see("recall", (yield* core.ask("ReportRecall", null)).value)
        yield* core.ask("ReportPanic", panicAt(1))
        yield* first
        yield* stage.close(core)
        see("after", waits(yield* stage.read))
        see("heard", yield* stage.heard)
      }).pipe(Effect.scoped),
    want: { before: 1, recall: { state: "operator", notice: false }, after: nothing, heard: [] }
  },
  {
    name: "says nothing of a place that is not our own",
    play: (stage, see) =>
      Effect.gen(function* () {
        yield* stage.write({})
        const core = yield* stage.start()
        yield* core.ask("ReportPanic", { place: { path: "/home/ann/salary.xlsx", line: 1, column: 5 } })
        yield* due(stage, "app.start")
        yield* stage.close(core)
        see("heard", yield* stage.heard)
        see(
          "leak",
          stage.body.some((text) => /salary|ann/.test(text))
        )
        see("file", /salary|ann/.test(JSON.stringify(yield* stage.read)))
      }).pipe(Effect.scoped),
    want: { heard: ["Panic", ...begun], leak: false, file: false }
  },
  {
    name: "adds up traffic only for somebody who was told of it, and never again after a no",
    play: (stage, see) =>
      Effect.gen(function* () {
        const newest = { notice: 3 }
        const total = Effect.map(stage.read, (record) =>
          (record?.pending?.traffic ?? []).map(({ count }) =>
            count.map((one) => `${one.name} ${Object.values(one.attribute).join()} ${one.count > 0}`)
          )
        )
        yield* stage.write({})
        const old = yield* stage.start()
        see("asks", (yield* old.ask("ReportRecall", newest)).value)
        see("older", (yield* old.ask("ReportRecall", null)).value)
        yield* stage.act(old)
        yield* stage.close(old)
        see("before", yield* total)

        const told = yield* stage.start()
        yield* told.ask("ReportShow", newest)
        see("yes", (yield* told.ask("ReportChoose", { enabled: true, ...newest })).value)
        yield* stage.act(told)
        yield* stage.close(told)
        see("after", yield* total)
        yield* stage.heard

        const last = yield* stage.start()
        yield* due(stage, "s3.")
        see("heard", (yield* stage.heard).filter((one) => one.startsWith("s3.")).length)
        see("left", yield* total)
        yield* last.ask("ReportChoose", { enabled: false, ...newest })
        see("again", (yield* last.ask("ReportChoose", { enabled: true })).value)
        yield* stage.act(last)
        yield* stage.close(last)
        see("silence", yield* total)
      }).pipe(Effect.scoped),
    want: {
      asks: { state: "on", notice: true },
      older: { state: "on", notice: false },
      before: [],
      yes: { state: "on", notice: false },
      after: [["s3.request list true"]],
      heard: 1,
      left: [],
      again: { state: "on", notice: false },
      silence: []
    }
  }
]
