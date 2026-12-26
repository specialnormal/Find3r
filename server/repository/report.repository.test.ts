import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { DataPath } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"

import { FileMemory, FileMemoryLayer } from "../adapter/file.memory.adapter"
import { ReportNothing } from "../entity/report.entity"
import { ReportRepository, ReportRepositoryLayer } from "./report.repository"

const layer = ReportRepositoryLayer.pipe(Layer.provideMerge(FileMemoryLayer))
const record = { choice: true, shown: 7, day: "2026-12-26", crash: ["TypeError job none"], used: "2026-12-26" }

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
