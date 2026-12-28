import { DateTime } from "effect"

import {
  FaultSource,
  TimeName,
  TrafficDirection,
  TrafficName,
  TrafficRequest,
  UsageName,
  type Batch,
  type KeptCrash,
  type ReportOrigin,
  type TrafficBatch
} from "@/server/entity/report.entity"
import { TextToReport } from "@/server/repository/report.mapper"
import { AnswerToPause, CrashToEnvelope, StatusToOutcome, UsageToEnvelope } from "@/server/repository/signal.mapper"
import {
  DayOf,
  IsRecent,
  JoinBatch,
  JoinTrafficBatch,
  MakeTraffic,
  RoundByte,
  RoundTime
} from "@/server/usecase/pending.usecase"
import { CrashName } from "@/shared/config/report.config"

/**
 * What every core of Find3r must make of the same things when it reports, whatever language it is written in. An
 * envelope is given as its lines, because the order of the keys in them means nothing.
 */
const now = Date.UTC(2026, 11, 27, 3)
const day = 86_400_000
const id = "0123456789abcdef0123456789abcdef"
const zone = "Asia/Bangkok"
const origin: ReportOrigin = { version: "2.0.0", host: "desktop", system: "linux", processor: "x64" }

const crash: KeptCrash = {
  id,
  epoch: now - day,
  version: "1.0.0",
  tried: null,
  crash: {
    type: CrashName.PANIC,
    source: FaultSource.WINDOW,
    frame: [{ path: "app/desktop/gpui/src/finder.rs", line: 12, column: 5 }]
  }
}
const batch: Batch = {
  epoch: now - day,
  version: "1.0.0",
  count: [
    { name: UsageName.DAY, count: 1, attribute: {} },
    { name: UsageName.JOB, count: 3, attribute: { kind: "copy", state: "succeeded" } }
  ],
  time: [
    { name: TimeName.READY, value: 410, attribute: {} },
    { name: TimeName.LIST, value: 1_200, attribute: { provider: "minio", cache: "no", outcome: "ok" } }
  ]
}
const small = (epoch: number, version = "1.0.0"): Batch => ({
  epoch,
  version,
  count: [{ name: UsageName.START, count: 1, attribute: {} }],
  time: [{ name: TimeName.JOB, value: 5, attribute: { kind: "copy", state: "succeeded" } }]
})

const { DOWNLOAD, UPLOAD } = TrafficDirection
const moved = (epoch: number, version = "1.0.0", count = 12, byte = 9_000_000_000_000_000): TrafficBatch => ({
  epoch,
  version,
  count: [
    { name: TrafficName.FILE, count, attribute: { direction: UPLOAD } },
    { name: TrafficName.BYTE, count: byte, attribute: { direction: UPLOAD } },
    { name: TrafficName.REQUEST, count: 3, attribute: { operation: TrafficRequest.HEAD } }
  ]
})
/** Files and requests in turns. What each turn ends with is what may be told then. */
const tallyOf = (turn: ReadonlyArray<ReadonlyArray<readonly [what: string, size: number, times: number]>>) => {
  const traffic = MakeTraffic()
  return turn.map((all) => {
    for (const [what, size, times] of all) {
      for (let index = 0; index < times; index++) {
        if (what === UPLOAD || what === DOWNLOAD) traffic.file(what, size)
        if (what === TrafficRequest.LIST || what === TrafficRequest.HEAD) traffic.request(what)
      }
    }
    return { move: all, told: traffic.take() }
  })
}

const linesOf = (envelope: string): ReadonlyArray<unknown> =>
  envelope
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line))

const record = { choice: true, shown: 7, day: "2026-12-27", crash: ["one"], used: "2026-12-27" }
const pending = { crash: [crash], batch: [batch] }

export const RecordReport = () => ({
  now,
  zone,
  origin,
  /** A time in milliseconds, and what is told of it. */
  round: [0, 0.9, 9, 99, 104, 105, 994, 995, 12_499, 12_500, 86_399_999, 86_400_000, 1e12, -5].map((millis) => ({
    millis,
    told: RoundTime(millis)
  })),
  /** A total of bytes, and what is told of it. */
  byte: [0, 70, 499, 500, 99_499, 99_500, 104_999, 105_000, 12_345_678, 8_949_999_999_999_999, 9e15].map((size) => ({
    size,
    told: RoundByte(size)
  })),
  /** What may be told of traffic, one turn after another. Each move is what, how large and how often. */
  traffic: [
    tallyOf([
      [
        [UPLOAD, 1_234_567, 9],
        [UPLOAD, 0, 1],
        [DOWNLOAD, 5_000, 1],
        [TrafficRequest.HEAD, 0, 2],
        [TrafficRequest.LIST, 0, 1]
      ],
      [],
      [[UPLOAD, 1, 1]],
      [[UPLOAD, 9_999, 1]]
    ]),
    tallyOf([[[DOWNLOAD, 7, 10]], [[DOWNLOAD, 900, 1]]])
  ],
  recent: [0, 5 * day, 5 * day + 1, -5 * day, -5 * day - 1].map((age) => ({
    epoch: now - age,
    recent: IsRecent({ epoch: now - age }, now)
  })),
  /** What becomes of a letter that was answered so. */
  outcome: [200, 204, 302, 400, 403, 413, 429, 500, 503].map((status) => ({
    status,
    outcome: StatusToOutcome(status)
  })),
  /** For how many milliseconds nothing of a kind is sent after such an answer. */
  pause: [
    { status: 200, limit: null, retry: null },
    { status: 200, limit: "10:trace_metric;span:organization, 99:replay:key", retry: null },
    { status: 429, limit: "20::organization", retry: null },
    { status: 429, limit: "what", retry: null },
    { status: 429, limit: null, retry: "30" },
    { status: 429, limit: null, retry: null }
  ].map((answer) => ({ answer, pause: Object.fromEntries(AnswerToPause(answer)) })),
  /** What is read from `report.json`. */
  read: [
    "",
    "{",
    "null",
    JSON.stringify({ ...record, choice: "yes" }),
    JSON.stringify(record),
    JSON.stringify({ ...record, notice: 2, seen: 9, pending }),
    JSON.stringify({ ...record, notice: 3, more: true }),
    JSON.stringify({ ...record, notice: 3, seen: 9, traffic: 11, pending: { ...pending, traffic: [moved(now)] } }),
    JSON.stringify({ ...record, pending: { crash: [], batch: [], traffic: [moved(now)] } }),
    JSON.stringify({ ...record, pending: { ...pending, traffic: [{ ...moved(now), version: 1 }] } }),
    JSON.stringify({ ...record, pending: { ...pending, traffic: [moved(now, "1.0.0", 0)] } }),
    JSON.stringify({ ...record, pending: { crash: [] } }),
    JSON.stringify({ ...record, pending: { ...pending, crash: [{ ...crash, id: "../x" }] } }),
    JSON.stringify({ ...record, pending: { ...pending, batch: [{ ...batch, version: 1 }] } })
  ].map((text) => ({ text, record: TextToReport(text) })),
  /** What the batches on the disk become when a run leaves another. */
  join: [
    { kept: [], next: small(now) },
    { kept: [small(now)], next: { ...small(now), count: [], time: [] } },
    { kept: [small(now)], next: small(now + 1_000) },
    { kept: [small(now)], next: small(now, "2.0.0") },
    { kept: [small(now)], next: small(now + day) },
    { kept: [1, 2, 3, 4, 5].map((ago) => small(now - (6 - ago) * day)), next: small(now) }
  ].map(({ kept, next }) => ({ kept, next, batch: JoinBatch(kept, next, DateTime.zoneMakeNamedUnsafe(zone)) })),
  joinTraffic: [
    { kept: [], next: moved(now) },
    { kept: [moved(now)], next: { ...moved(now), count: [] } },
    { kept: [moved(now)], next: moved(now + 1_000) },
    { kept: [moved(now, "1.0.0", 12, 120_000)], next: moved(now, "1.0.0", 12, 6_000) },
    { kept: [moved(now)], next: moved(now, "2.0.0") },
    { kept: [1, 2, 3, 4, 5].map((ago) => moved(now - (6 - ago) * day)), next: moved(now) }
  ].map(({ kept, next }) => ({ kept, next, batch: JoinTrafficBatch(kept, next, DateTime.zoneMakeNamedUnsafe(zone)) })),
  day: [Date.UTC(2026, 11, 26, 16, 59, 59), Date.UTC(2026, 11, 26, 17)].map((epoch) => ({
    epoch,
    day: DayOf(epoch, DateTime.zoneMakeNamedUnsafe(zone))
  })),
  envelope: {
    crash: [
      crash,
      { ...crash, epoch: now + day },
      { ...crash, crash: { type: CrashName.TYPE, source: FaultSource.JOB, frame: [] } }
    ].map((kept) => ({ kept, line: linesOf(CrashToEnvelope(kept, origin, now)) })),
    usage: [batch, { ...batch, epoch: now + day, time: [] }].map((one) => ({
      id,
      batch: one,
      line: linesOf(UsageToEnvelope(one, origin, now, id))
    })),
    traffic: [moved(now - day)].map((one) => ({
      id,
      batch: one,
      line: linesOf(UsageToEnvelope(one, origin, now, id))
    }))
  }
})
