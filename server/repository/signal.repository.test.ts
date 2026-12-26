import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema } from "effect"
import { SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { MakeSentryMemory, SentryFine, SentryMemoryFrom } from "../adapter/sentry.memory.adapter"
import { FaultSource, UsageName, type Crash } from "../entity/report.entity"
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
    yield* TestClock.setTime(1_500)
    const signal = yield* SignalRepository
    yield* signal.crash(crash)
    expect(sentry.letter[0]).toMatchObject({ address: target.address, key: "abc" })
    const [head, item, event] = line(0)
    expect(head).toEqual({ event_id: expect.stringMatching(/^[0-9a-f]{32}$/) })
    expect(item).toEqual({ type: "event", content_type: "application/json" })
    expect(event).toEqual({
      ...Object(head),
      timestamp: 1.5,
      platform: "node",
      level: "error",
      release: "find3r@1.2.3",
      environment: "production",
      sdk: { name: "find3r.core", version: "1.2.3", settings: { infer_ip: "never" } },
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
    yield* signal.crash({ ...crash, frame: [] })
    expect(line(1)[2]).toMatchObject({ fingerprint: ["TypeError", "job", "none"] })
    expect(sentry.letter[1]?.body).not.toContain("stacktrace")
    expect(line(1)[0]).not.toEqual(head)
  }).pipe(Effect.provide(layer))
})

it.effect("tells all counts at once", () => {
  const { layer, line, sentry } = world()
  return Effect.gen(function* () {
    yield* TestClock.setTime(2_000)
    const signal = yield* SignalRepository
    yield* signal.usage([])
    expect(sentry.letter).toEqual([])
    yield* signal.usage([
      { name: UsageName.START, count: 1, attribute: {} },
      { name: UsageName.JOB, count: 3, attribute: { kind: "copy", state: "failed" } }
    ])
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
      item_count: 2,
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
        }
      ]
    })
  }).pipe(Effect.provide(layer))
})

const day = [{ name: UsageName.DAY, count: 1, attribute: {} }]

it.effect("is silent for as long as sentry.io says, about what it says", () => {
  const { layer, sentry } = world()
  return Effect.gen(function* () {
    const signal = yield* SignalRepository
    const count = Effect.fnUntraced(function* (send: Effect.Effect<void>) {
      const before = sentry.letter.length
      yield* send
      return sentry.letter.length - before
    })
    const both = Effect.all([count(signal.crash(crash)), count(signal.usage(day))])

    // Also in an answer that is fine. Categories of others mean nothing here.
    sentry.answer = { status: 200, retry: null, limit: "10:trace_metric;span:organization, 99:replay:key" }
    yield* signal.crash(crash)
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
      yield* signal.crash(crash)
      sentry.answer = SentryFine
      yield* TestClock.adjust(`${second - 1} seconds`)
      expect(yield* both).toEqual([0, 0])
      yield* TestClock.adjust("1 second")
      expect(yield* both).toEqual([1, 1])
    }
  }).pipe(Effect.provide(layer))
})

it.effect("loses what does not arrive and says nothing", () => {
  const { layer, sentry } = world()
  return Effect.gen(function* () {
    const signal = yield* SignalRepository
    sentry.answer = null
    yield* signal.crash(crash)
    yield* signal.usage(day)
    expect(sentry.letter).toHaveLength(2)
  }).pipe(Effect.provide(layer))
})

it.effect("sends nothing when there is nobody to tell", () => {
  const { layer, sentry } = world(Option.none())
  return Effect.gen(function* () {
    const signal = yield* SignalRepository
    yield* signal.crash(crash)
    yield* signal.usage(day)
    expect(sentry.letter).toEqual([])
  }).pipe(Effect.provide(layer))
})
