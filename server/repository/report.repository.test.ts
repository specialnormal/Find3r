import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { DataPath } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"

import { FileMemory, FileMemoryLayer } from "../adapter/file.memory.adapter"
import { ReportNothing } from "../entity/report.entity"
import { ReportRepository, ReportRepositoryLayer } from "./report.repository"

const layer = ReportRepositoryLayer.pipe(Layer.provideMerge(FileMemoryLayer))
const record = { choice: true, shown: 7, day: "2026-12-26", crash: ["TypeError job none"], used: "2026-12-26" }

const kept = {
  id: "0123456789abcdef0123456789abcdef",
  epoch: 7,
  version: "1.0.0",
  tried: null,
  crash: { type: "TypeError", source: "job", frame: [{ path: "server/a.ts", line: 1, column: 2 }] }
} as const
const batch = {
  epoch: 7,
  version: "1.0.0",
  count: [{ name: "job.end", count: 2, attribute: { kind: "copy" } }],
  time: [{ name: "job.time", value: 1_200, attribute: { kind: "copy" } }]
} as const

it.effect("keeps what waits beside the answer, and damage to it does not change the answer", () =>
  Effect.gen(function* () {
    const [memory, report] = [yield* FileMemory, yield* ReportRepository]
    const whole = { ...record, notice: 2, seen: 9, pending: { crash: [kept], batch: [batch] } }
    yield* report.save(whole)
    expect(yield* report.recall).toEqual(whole)
    for (const pending of [
      null,
      7,
      { crash: [] },
      { crash: [{ ...kept, id: "../x" }], batch: [] },
      { crash: [{ ...kept, crash: { ...kept.crash, type: "salary.xlsx" } }], batch: [] },
      {
        crash: [],
        batch: [{ ...batch, count: [{ name: "job.end", count: 1, attribute: { kind: "my salary.xlsx" } }] }]
      },
      { crash: [], batch: [{ ...batch, time: [{ name: "job.time", value: 1.5, attribute: {} }] }] }
    ]) {
      yield* memory.plant(DataPath.REPORT, JSON.stringify({ ...record, pending }))
      expect(yield* report.recall).toEqual(record)
    }
    // What another version wrote beside it is no damage.
    yield* memory.plant(DataPath.REPORT, JSON.stringify({ ...record, notice: 3, more: true }))
    expect(yield* report.recall).toEqual({ ...record, notice: 3 })
  }).pipe(Effect.provide(layer))
)

it.effect("remembers what was said, and takes what cannot be read for a no", () =>
  Effect.gen(function* () {
    const [memory, report] = [yield* FileMemory, yield* ReportRepository]
    expect(yield* report.recall).toEqual(ReportNothing)
    yield* report.save(record)
    expect(yield* report.recall).toEqual(record)
    for (const text of ["", "{", "null", JSON.stringify({ choice: "yes" })]) {
      yield* memory.plant(DataPath.REPORT, text)
      expect(yield* report.recall).toEqual({ ...ReportNothing, choice: false })
    }
    yield* report.forget
    expect(yield* report.recall).toEqual(ReportNothing)
    yield* memory.failAfter(0)
    expect((yield* Effect.flip(report.save(record))).reason).toBe(StateReason.WRITE)
    expect((yield* Effect.flip(report.forget)).reason).toBe(StateReason.WRITE)
    yield* memory.block(DataPath.REPORT)
    expect((yield* report.recall).choice).toBe(false)
  }).pipe(Effect.provide(layer))
)
