import { Clock, Context, Effect, Layer, Stream } from "effect"

import { StateReason } from "@/shared/config/error.config"
import { JobNotFound, StateError } from "@/shared/dto/error.dto"
import type { JobId } from "@/shared/dto/job.dto"

import { ToLine, type Journal, type JournalEntry, type JournalLine } from "../entity/job.entity"
import { JobRepository } from "./job.repository"

export interface JobMemoryInterface {
  /** Puts a journal in place as an earlier process left it. Its lines are numbered here. */
  readonly plant: (
    jobId: JobId,
    journal: Partial<Omit<Journal, "entry">> & { readonly entry?: ReadonlyArray<JournalEntry> }
  ) => Effect.Effect<void>
  /** Fails every append after this many succeed. */
  readonly failAfter: (count: number) => Effect.Effect<void>
  readonly heal: Effect.Effect<void>
}

export class JobMemory extends Context.Service<JobMemory, JobMemoryInterface>()("find3r/JobMemory") {}

/** Two layers built from one map are two runs of the program, so an interrupted job can be tested. */
export const JobMemoryFrom = (store: Map<JobId, Journal>) =>
  Layer.effectContext(
    Effect.sync(() => {
      let budget = Number.POSITIVE_INFINITY
      const failure = (detail: string) => new StateError({ reason: StateReason.WRITE, detail })
      const read = (jobId: JobId) =>
        Effect.suspend(() => {
          const found = store.get(jobId)
          if (!found) return new JobNotFound({ jobId })
          return Effect.map(Clock.currentTimeMillis, (modifiedEpoch) => ({ modifiedEpoch, ...found }))
        })
      const job = JobRepository.of({
        create: (jobId, entry) =>
          Effect.gen(function* () {
            if (store.has(jobId)) return yield* failure("The journal exists.")
            const collected: ReadonlyArray<JournalLine> = yield* Stream.runCollect(entry)
            store.set(jobId, {
              entry: collected,
              torn: false,
              damaged: false,
              modifiedEpoch: yield* Clock.currentTimeMillis
            })
          }),
        append: (jobId, entry) =>
          Effect.gen(function* () {
            const found = yield* read(jobId)
            if (budget-- <= 0) return yield* failure("The disk is full.")
            store.set(jobId, {
              ...found,
              entry: [...found.entry, ...entry],
              modifiedEpoch: yield* Clock.currentTimeMillis
            })
          }),
        read,
        list: Effect.sync(() => Array.from(store.keys()).sort()),
        remove: (jobId) => Effect.sync(() => void store.delete(jobId))
      })
      const memory = JobMemory.of({
        plant: (jobId, { entry = [], ...journal }) =>
          Effect.sync(() => void store.set(jobId, { torn: false, damaged: false, ...journal, entry: ToLine(entry) })),
        failAfter: (count) =>
          Effect.sync(() => {
            budget = count
          }),
        heal: Effect.sync(() => {
          budget = Number.POSITIVE_INFINITY
        })
      })
      return Context.empty().pipe(Context.add(JobRepository, job), Context.add(JobMemory, memory))
    })
  )

export const JobMemoryLayer = Layer.suspend(() => JobMemoryFrom(new Map()))
