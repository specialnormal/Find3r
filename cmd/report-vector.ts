import { DateTime } from "effect"

import {
  FaultSource,
  TimeName,
  UsageName,
  type Batch,
  type KeptCrash,
  type ReportOrigin
} from "@/server/entity/report.entity"
import { TextToReport } from "@/server/repository/report.mapper"
import { AnswerToPause, CrashToEnvelope, StatusToOutcome, UsageToEnvelope } from "@/server/repository/signal.mapper"
import { DayOf, IsRecent, JoinBatch, RoundTime } from "@/server/usecase/pending.usecase"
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
    }))
  }
})
