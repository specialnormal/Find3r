import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { JobId } from "@/shared/dto/job.dto"

import { JobMemory, JobMemoryFrom, JobMemoryLayer } from "./job.memory.repository"
import { JobRepository } from "./job.repository"
import { JobSuite } from "./job.suite.repository"

JobSuite("memory", JobMemoryLayer)

const jobId = JobId.make("3b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")

it.effect("hands a damaged journal to the next run", () =>
  Effect.gen(function* () {
    const layer = JobMemoryFrom(new Map())
    yield* Effect.flatMap(JobMemory, (memory) => memory.plant(jobId, { damaged: true })).pipe(Effect.provide(layer))
    const journal = yield* Effect.flatMap(JobRepository, (job) => job.read(jobId)).pipe(Effect.provide(layer))
    expect(journal).toMatchObject({ entry: [], torn: false, damaged: true })
  })
)

it.effect("fails appends on request", () =>
  Effect.gen(function* () {
    const [job, memory] = [yield* JobRepository, yield* JobMemory]
    yield* memory.plant(jobId, {})
    yield* memory.failAfter(1)
    yield* job.append(jobId, [])
    expect((yield* Effect.flip(job.append(jobId, [])))._tag).toBe("StateError")
    yield* memory.heal
    yield* job.append(jobId, [])
  }).pipe(Effect.provide(JobMemoryLayer))
)
