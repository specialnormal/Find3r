import { expect, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Layer, Stream } from "effect"

import { StateReason } from "@/shared/config/error.config"
import { JobPhase, JobState } from "@/shared/config/job.config"
import { JobId } from "@/shared/dto/job.dto"

import { FileMemory, FileMemoryFrom, FileMemoryLayer } from "../adapter/file.memory.adapter"
import { JournalEntry } from "../entity/job.entity"
import { JobLayer, JobRepository } from "./job.repository"
import { JobSuite } from "./job.suite.repository"

const layer = Layer.provideMerge(JobLayer, FileMemoryLayer)

JobSuite("file", layer)

const { Phase, Sealed, State } = JournalEntry.cases
const jobId = JobId.make("3b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const name = `job/${jobId}.ndjson`
const sealed = { ...Sealed.make({ count: 0, size: 0 }), seq: 0 }
const state = { ...State.make({ state: JobState.RUNNING, detail: "ก", epoch: 1 }), seq: 1 }
const phase = { ...Phase.make({ phase: JobPhase.DELETE }), seq: 2 }
const write = Effect.gen(function* () {
  const job = yield* JobRepository
  yield* job.create(jobId, Stream.make(sealed))
  yield* job.append(jobId, [state, phase])
  return (yield* (yield* FileMemory).content)[name] ?? ""
})

it.effect("drops a last line cut at any byte, and only that line", () =>
  Effect.gen(function* () {
    const [job, memory] = [yield* JobRepository, yield* FileMemory]
    const text = yield* write
    const start = text.lastIndexOf("\n", text.length - 2) + 1
    for (let end = start + 1; end < text.length; end++) {
      yield* memory.plant(name, text.slice(0, end))
      expect(yield* job.read(jobId)).toMatchObject({ entry: [sealed, state], torn: true, damaged: false })
    }
    yield* memory.plant(name, text.slice(0, start))
    expect(yield* job.read(jobId)).toMatchObject({ entry: [sealed, state], torn: false, damaged: false })
  }).pipe(Effect.provide(layer))
)

it.effect("stops before any other unreadable line", () =>
  Effect.gen(function* () {
    const [job, memory] = [yield* JobRepository, yield* FileMemory]
    const line = (yield* write).split("\n")
    const [first = "", second = "", third = ""] = line
    const damaged = [
      [first, second.slice(0, 9), third, ""],
      [first, "", third, ""],
      [first, `{"seq":1,"_tag":"Unknown"}`, third, ""],
      // Without its number nobody could tell whether a line is missing.
      [first, second.replace('"seq":1,', ""), third, ""],
      // What a decoder leaves of bytes that are not UTF-8. The journal itself is written in ASCII.
      [first, second.replace("\\u0e01", "\ufffd"), third, ""],
      // Finished with a newline, so a crash did not cut it.
      [first, "{", ""]
    ]
    for (const text of damaged) {
      yield* memory.plant(name, text.join("\n"))
      expect(yield* job.read(jobId)).toMatchObject({ entry: [sealed], damaged: true })
    }
  }).pipe(Effect.provide(layer))
)

it.effect("repairs a torn end before it writes behind it, after a restart", () => {
  const store = new Map<string, string>()
  const run = () => Layer.provideMerge(JobLayer, FileMemoryFrom(store))
  return Effect.gen(function* () {
    const text = yield* Effect.provide(write, run())
    store.set(name, text.slice(0, -4))
    yield* Effect.gen(function* () {
      const job = yield* JobRepository
      yield* job.append(jobId, [phase])
      expect(yield* job.read(jobId)).toMatchObject({ entry: [sealed, state, phase], torn: false, damaged: false })
    }).pipe(Effect.provide(run()))
  })
})

it.effect("recovers its line position after a write that failed half way", () =>
  Effect.gen(function* () {
    const [job, memory] = [yield* JobRepository, yield* FileMemory]
    const text = yield* write
    yield* memory.failAfter(0)
    expect(yield* Effect.flip(job.append(jobId, [phase]))).toMatchObject({ reason: StateReason.WRITE })
    yield* memory.heal
    // One line of the failed call arrived whole and another one in part. Nobody was told about either.
    const next = { ...state, seq: 3 }
    yield* memory.plant(name, `${text}${text.split("\n")[2]?.replace('"seq":2', '"seq":3')}\n{"seq":4,"_tag":"Ph`)
    yield* job.append(jobId, [next])
    expect((yield* job.read(jobId)).entry).toEqual([sealed, state, phase, next])
    // Lines that were reported as written are gone. Writing on would hide it.
    yield* memory.failAfter(0)
    yield* Effect.flip(job.append(jobId, [{ ...phase, seq: 4 }]))
    yield* memory.heal
    yield* memory.plant(name, text)
    expect(yield* Effect.flip(job.append(jobId, [{ ...phase, seq: 4 }]))).toMatchObject({
      detail: "The job's record has lost lines."
    })
  }).pipe(Effect.provide(layer))
)

it.effect("shows a journal only once it is whole and drops an interrupted one", () =>
  Effect.gen(function* () {
    const [job, memory] = [yield* JobRepository, yield* FileMemory]
    const endless = Stream.concat(Stream.make(sealed), Stream.never)
    const fiber = yield* Effect.forkChild(job.create(jobId, endless), { startImmediately: true })
    yield* Effect.yieldNow
    expect(yield* job.list).toEqual([])
    expect((yield* Effect.flip(job.read(jobId)))._tag).toBe("JobNotFound")
    expect((yield* Effect.flip(job.append(jobId, [state])))._tag).toBe("JobNotFound")
    yield* Fiber.interrupt(fiber)
    expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true)
    expect(yield* memory.content).toEqual({})
  }).pipe(Effect.provide(layer))
)

it.effect("writes a large manifest whole and in order", () =>
  Effect.gen(function* () {
    const job = yield* JobRepository
    const entry = Stream.map(Stream.range(1, 5_000), (count) => ({
      ...Sealed.make({ count, size: 0 }),
      seq: count - 1
    }))
    yield* job.create(jobId, entry)
    const journal = yield* job.read(jobId)
    expect(journal.entry).toHaveLength(5_000)
    expect(journal.entry.at(-1)).toEqual({ ...Sealed.make({ count: 5_000, size: 0 }), seq: 4_999 })
  }).pipe(Effect.provide(layer))
)

it.effect("keeps lines whole when many write at once", () =>
  Effect.gen(function* () {
    const job = yield* JobRepository
    yield* job.create(jobId, Stream.empty)
    yield* Effect.forEach(Array.from({ length: 50 }), () => job.append(jobId, [state, phase]), {
      concurrency: "unbounded"
    })
    const { damaged, entry } = yield* job.read(jobId)
    expect([damaged, entry.length]).toEqual([false, 100])
  }).pipe(Effect.provide(layer))
)

it.effect("lists only journals", () =>
  Effect.gen(function* () {
    const [job, memory] = [yield* JobRepository, yield* FileMemory]
    yield* memory.plant("job/.DS_Store", "")
    yield* memory.plant("job/note.ndjson", "")
    yield* write
    expect(yield* job.list).toEqual([jobId])
  }).pipe(Effect.provide(layer))
)
