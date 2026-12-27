import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema } from "effect"
import { SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import {
  MakeSentryMemory,
  SentryFine,
  SentryMemoryFrom,
  SentryOffline,
  SentrySilent
} from "../adapter/sentry.memory.adapter"
import { FaultSource, TimeName, UsageName, type Batch, type Crash, type KeptCrash } from "../entity/report.entity"
import { SignalRepository, SignalRepositoryFrom } from "./signal.repository"

const target = { address: "https://a.test/api/7/envelope/", key: "abc", source: [] }
const origin = { version: "1.2.3", host: "desktop", system: "darwin", processor: "arm64" }
const crash: Crash = {
  type: "TypeError",
  source: FaultSource.JOB,
  frame: [
    { path: "server/a.ts", line: 1, column: 2 },
    { path: "server/b.ts", line: 3, column: 4 }
  ]
}
const id = "0123456789abcdef0123456789abcdef"
const kept: KeptCrash = { id, epoch: 1_500, version: "1.2.2", tried: null, crash }
const batch = (own: Partial<Batch>): Batch => ({ epoch: 2_000, version: "1.2.3", count: [], time: [], ...own })
const world = (to = Option.some(target)) => {
  const sentry = MakeSentryMemory()
  const layer = SignalRepositoryFrom(to, origin).pipe(
    Layer.provide([SentryMemoryFrom(sentry), SecureRandom.layerWebCrypto])
  )
  const line = (at: number) =>
    (sentry.letter[at]?.body.trimEnd().split("\n") ?? []).map((text) =>
      Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(text)
    )
  return { sentry, layer, line }
}

it.effect("tells of a defect in an envelope of its own", () => {
  const { layer, line, sentry } = world()
  return Effect.gen(function* () {
    yield* TestClock.setTime(9_000)
    const signal = yield* SignalRepository
    yield* signal.crash(kept)
    expect(sentry.letter[0]).toMatchObject({ address: target.address, key: "abc" })
    const [head, item, event] = line(0)
    expect(head).toEqual({ event_id: id })
    expect(item).toEqual({ type: "event", content_type: "application/json" })
    expect(event).toEqual({
      ...Object(head),
      timestamp: 1.5,
      platform: "node",
      level: "error",
      release: "find3r@1.2.2",
      environment: "production",
      sdk: { name: "find3r.core", version: "1.2.2", settings: { infer_ip: "never" } },
      tags: { source: "job", host: "desktop", os: "darwin", arch: "arm64" },
      fingerprint: ["TypeError", "job", "server/a.ts"],
      exception: {
        values: [
          {
            type: "TypeError",
            mechanism: { type: "generic", handled: false },
            stacktrace: {
              frames: [
                { filename: "server/b.ts", lineno: 3, colno: 4, in_app: true },
                { filename: "server/a.ts", lineno: 1, colno: 2, in_app: true }
              ]
            }
          }
        ]
      }
    })
    yield* signal.crash({ ...kept, epoch: 99_000, crash: { ...crash, frame: [] } })
    expect(line(1)[2]).toMatchObject({ fingerprint: ["TypeError", "job", "none"] })
    expect(sentry.letter[1]?.body).not.toContain("stacktrace")
    // The clock ran ahead when it was noted.
    expect(line(1)[2]).toMatchObject({ timestamp: 9 })
  }).pipe(Effect.provide(layer))
})

it.effect("tells all counts and times at once", () => {
  const { layer, line } = world()
  return Effect.gen(function* () {
    yield* TestClock.setTime(2_000)
    const signal = yield* SignalRepository
    yield* signal.usage(
      batch({
        count: [
          { name: UsageName.START, count: 1, attribute: {} },
          { name: UsageName.JOB, count: 3, attribute: { kind: "copy", state: "failed" } }
        ],
        time: [{ name: TimeName.JOB, value: 1_200, attribute: { kind: "copy" } }]
      })
    )
    const [head, item, body] = line(0)
    const text = (value: string) => ({ value, type: "string" })
    const attributes = {
      "sentry.release": text("find3r@1.2.3"),
      "sentry.environment": text("production"),
      "sentry.sdk.name": text("find3r.core"),
      "sentry.sdk.version": text("1.2.3"),
      host: text("desktop"),
      os: text("darwin"),
      arch: text("arm64")
    }
    expect(head).toEqual({ sdk: { name: "find3r.core", version: "1.2.3" } })
    expect(item).toEqual({
      type: "trace_metric",
      item_count: 3,
      content_type: "application/vnd.sentry.items.trace-metric+json"
    })
    const common = { timestamp: 2, trace_id: expect.stringMatching(/^[0-9a-f]{32}$/), type: "counter" }
    const sequence = (value: number) => ({ "sentry.timestamp.sequence": { value, type: "integer" } })
    expect(body).toEqual({
      version: 2,
      ingest_settings: { infer_ip: "never", infer_user_agent: "never" },
      items: [
        { ...common, name: "app.start", value: 1, attributes: { ...attributes, ...sequence(0) } },
        {
          ...common,
          name: "job.end",
          value: 3,
          attributes: { ...attributes, kind: text("copy"), state: text("failed"), ...sequence(1) }
        },
        {
          ...common,
          name: "job.time",
          type: "distribution",
          unit: "millisecond",
          value: 1_200,
          attributes: { ...attributes, kind: text("copy"), ...sequence(2) }
        }
      ]
    })
  }).pipe(Effect.provide(layer))
})

const day = batch({ count: [{ name: UsageName.DAY, count: 1, attribute: {} }] })

it.effect("is silent for as long as sentry.io says, about what it says", () => {
  const { layer, sentry } = world()
  return Effect.gen(function* () {
    const signal = yield* SignalRepository
    const count = Effect.fnUntraced(function* (send: Effect.Effect<unknown>) {
      const before = sentry.letter.length
      yield* send
      return sentry.letter.length - before
    })
    const both = Effect.all([count(signal.crash(kept)), count(signal.usage(day))])

    // Also in an answer that is fine. Categories of others mean nothing here.
    sentry.answer = { status: 200, retry: null, limit: "10:trace_metric;span:organization, 99:replay:key" }
    yield* signal.crash(kept)
    sentry.answer = SentryFine
    expect(yield* both).toEqual([1, 0])
    yield* TestClock.adjust("10 seconds")
    expect(yield* both).toEqual([1, 1])

    for (const [limit, retry, second] of [
      ["20::organization", null, 20],
      ["what", null, 60],
      [null, "30", 30],
      [null, "Wed, 21 Oct 2026 07:28:00 GMT", 60],
      [null, null, 60]
    ] as const) {
      sentry.answer = { status: 429, limit, retry }
      yield* signal.crash(kept)
      sentry.answer = SentryFine
      yield* TestClock.adjust(`${second - 1} seconds`)
      expect(yield* both).toEqual([0, 0])
      yield* TestClock.adjust("1 second")
      expect(yield* both).toEqual([1, 1])
    }
  }).pipe(Effect.provide(layer))
})

it.effect("says what became of each letter", () => {
  const { layer, sentry } = world()
  return Effect.gen(function* () {
    const signal = yield* SignalRepository
    for (const [status, outcome] of [
      [200, "done"],
      [204, "done"],
      [302, "unknown"],
      [400, "refused"],
      [413, "refused"],
      [500, "unknown"],
      [429, "limited"]
    ] as const) {
      sentry.answer = { status, limit: null, retry: null }
      expect(yield* signal.crash(kept)).toBe(outcome)
      yield* TestClock.adjust("1 minute")
    }
    sentry.answer = SentrySilent
    expect(yield* signal.usage(day)).toBe("unknown")
    expect(yield* signal.isOpen("error")).toBe(true)
  }).pipe(Effect.provide(layer))
})

it.effect("asks nobody again soon after nobody was reached", () => {
  const { layer, sentry } = world()
  return Effect.gen(function* () {
    const signal = yield* SignalRepository
    sentry.answer = SentryOffline
    expect(yield* signal.crash(kept)).toBe("offline")
    expect(yield* signal.isOpen("trace_metric")).toBe(false)
    expect(yield* signal.usage(day)).toBe("limited")
    expect(sentry.letter).toHaveLength(1)
    sentry.answer = SentryFine
    yield* TestClock.adjust("5 minutes")
    expect(yield* signal.usage(day)).toBe("done")
  }).pipe(Effect.provide(layer))
})

it.effect("sends nothing when there is nobody to tell", () => {
  const { layer, sentry } = world(Option.none())
  return Effect.gen(function* () {
    const signal = yield* SignalRepository
    yield* signal.crash(kept)
    yield* signal.usage(day)
    expect(sentry.letter).toEqual([])
  }).pipe(Effect.provide(layer))
})
