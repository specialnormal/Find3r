import { expect, it } from "@effect/vitest"
import { Effect, Stream, type Layer } from "effect"
import { describe } from "vitest"

import { JobPhase, JobState } from "@/shared/config/job.config"
import { JobId } from "@/shared/dto/job.dto"

import { JournalEntry } from "../entity/job.entity"
import { JobRepository } from "./job.repository"

const { Phase, Sealed, State } = JournalEntry.cases
const jobId = JobId.make("3b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const sealed = { ...Sealed.make({ count: 0, size: 0 }), seq: 0 }
const state = { ...State.make({ state: JobState.RUNNING, detail: "ก\n", epoch: 1 }), seq: 1 }
const phase = { ...Phase.make({ phase: JobPhase.DELETE }), seq: 2 }

/** What every `JobRepository` must do. The layer must start empty. */
export const JobSuite = <E>(name: string, layer: Layer.Layer<JobRepository, E>) =>
  describe(`${name} job repository`, () => {
    it.effect("keeps entries in order", () =>
      Effect.gen(function* () {
        const job = yield* JobRepository
        yield* job.create(jobId, Stream.make(sealed))
        yield* job.append(jobId, [state, phase])
        expect(yield* job.read(jobId)).toMatchObject({ entry: [sealed, state, phase], torn: false, damaged: false })
        expect(yield* job.list).toEqual([jobId])
        yield* job.remove(jobId)
        yield* job.remove(jobId)
        expect(yield* job.list).toEqual([])
      }).pipe(Effect.provide(layer))
    )

    it.effect("leaves no journal behind a failed plan and never replaces one", () =>
      Effect.gen(function* () {
        const job = yield* JobRepository
        const failed = Stream.concat(Stream.make(sealed), Stream.fail("stop"))
        expect(yield* Effect.flip(job.create(jobId, failed))).toBe("stop")
        expect((yield* Effect.flip(job.read(jobId)))._tag).toBe("JobNotFound")
        expect((yield* Effect.flip(job.append(jobId, [state])))._tag).toBe("JobNotFound")
        yield* job.create(jobId, Stream.make(sealed))
        expect(yield* Effect.flip(job.create(jobId, Stream.make(state)))).toMatchObject({ _tag: "StateError" })
        expect((yield* job.read(jobId)).entry).toEqual([sealed])
      }).pipe(Effect.provide(layer))
    )
  })
