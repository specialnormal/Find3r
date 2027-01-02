import { expect, it } from "@effect/vitest"
import { Effect, Fiber, Stream } from "effect"
import { TestClock } from "effect/testing"

import { JobReason, ProviderReason, RemoteReason, StateReason } from "@/shared/config/error.config"
import { TransferLimit } from "@/shared/config/transfer.config"
import {
  JobRejected,
  ObjectChanged,
  ObjectConflict,
  ObjectNotFound,
  ProviderError,
  RemoteInvalid,
  RemoteNotFound,
  StateError
} from "@/shared/dto/error.dto"
import { ObjectKey } from "@/shared/dto/key.dto"

import { DiskError, DiskReason } from "../entity/disk.entity"
import {
  Cut,
  Gather,
  IsRefusal,
  IsSilent,
  IsTransient,
  MakePartPool,
  PartSize,
  RangeSize,
  RetryWrite,
  StepFailed,
  ToStepFailed
} from "./step.usecase"

const key = ObjectKey.make("a")
const provider = (reason: ProviderReason) => new ProviderError({ reason, detail: reason, status: null })

it("cuts any size into parts that S3 accepts and that add up", () => {
  expect(Cut(0, 5)).toEqual([])
  expect(Cut(10, 5)).toEqual([
    { start: 0, end: 4 },
    { start: 5, end: 9 }
  ])
  expect(Cut(11, 5).at(-1)).toEqual({ start: 10, end: 10 })
  for (const size of [1, TransferLimit.PART, TransferLimit.PART * TransferLimit.PART_COUNT + 1, TransferLimit.OBJECT]) {
    const part = Cut(size, PartSize(size, TransferLimit.PART))
    expect(part.length).toBeLessThanOrEqual(TransferLimit.PART_COUNT)
    expect(part.reduce((total, range) => total + RangeSize(range), 0)).toBe(size)
  }
})

it("only an unclear outcome is worth another try", () => {
  expect(IsTransient(provider(ProviderReason.TIMEOUT))).toBe(true)
  expect(IsTransient(provider(ProviderReason.INTERNAL))).toBe(true)
  expect(IsTransient(provider(ProviderReason.ACCESS_DENIED))).toBe(false)
  expect(IsTransient(new ObjectChanged({ key }))).toBe(false)
  expect(IsTransient(new JobRejected({ reason: JobReason.NAME, detail: "" }))).toBe(false)
})

it("tells every failure in words, and knows an outage from a refusal", () => {
  const known = new StepFailed({ detail: "x", outage: true })
  expect(ToStepFailed(known)).toBe(known)
  const disk = (reason: DiskReason) => new DiskError({ reason, path: "/x", detail: "The disk is full." })
  for (const [error, detail, outage] of [
    [new ObjectNotFound({ key }), "The source no longer exists.", false],
    [new ObjectChanged({ key }), "The source changed after you confirmed.", false],
    [new ObjectConflict({ key }), "Something else took the destination.", false],
    [new RemoteNotFound({ remoteId: "x" }), "The remote was removed.", true],
    [new RemoteInvalid({ reason: RemoteReason.BROKEN, detail: "broken" }), "broken", false],
    [new StateError({ reason: StateReason.READ, detail: "unreadable" }), "unreadable", false],
    [disk(DiskReason.CHANGED), "The file changed after you confirmed.", false],
    [disk(DiskReason.FULL), "This computer: The disk is full.", false],
    [provider(ProviderReason.TIMEOUT), "timeout", true],
    [provider(ProviderReason.ACCESS_DENIED), "access-denied", false]
  ] as const) {
    expect(ToStepFailed(error)).toMatchObject({ detail, outage })
  }
})

it.effect("gathers exactly the announced bytes", () =>
  Effect.gen(function* () {
    const body = Stream.make(Uint8Array.of(1, 2), Uint8Array.of(3))
    const gather = (size: number) => Gather(body, size, () => "wrong" as const)
    expect(yield* gather(3)).toEqual(Uint8Array.of(1, 2, 3))
    expect(yield* Effect.flip(gather(2))).toBe("wrong")
    expect(yield* Effect.flip(gather(4))).toBe("wrong")

    const into = Uint8Array.of(9, 9, 9, 9, 9)
    const filled = yield* Gather(body, 3, () => "wrong" as const, into)
    expect(filled).toEqual(Uint8Array.of(1, 2, 3))
    expect(filled.buffer).toBe(into.buffer)
    expect(into.subarray(3)).toEqual(Uint8Array.of(9, 9))

    const direct = yield* Gather(Stream.make(into.subarray(0, 3)), 3, () => "wrong" as const, into)
    expect(direct.buffer).toBe(into.buffer)

    const small = new Uint8Array(2)
    const fallback = yield* Gather(body, 3, () => "wrong" as const, small)
    expect(fallback).toEqual(Uint8Array.of(1, 2, 3))
    expect(fallback.buffer).not.toBe(small.buffer)
  })
)

it.effect("reuses pooled part buffers on success, discards on failure, and clears with its scope", () =>
  Effect.gen(function* () {
    const seen: ArrayBufferLike[] = []
    yield* Effect.scoped(
      Effect.gen(function* () {
        const pool = yield* MakePartPool(8, 2)
        const first = yield* pool.use(5, (buffer) => {
          expect(buffer.length).toBe(8)
          seen.push(buffer.buffer)
          return Effect.succeed(buffer.buffer)
        })
        const second = yield* pool.use(8, (buffer) => Effect.succeed(buffer.buffer))
        expect(second).toBe(first)

        // A failure must never return the buffer to the pool, so abandoned I/O cannot overlap with reuse.
        let failedBuffer: ArrayBufferLike | undefined
        yield* Effect.flip(
          pool.use(8, (buffer) => {
            failedBuffer = buffer.buffer
            return Effect.fail("boom" as const)
          })
        )
        expect(failedBuffer).toBe(first)
        const afterFailure = yield* pool.use(8, (buffer) => Effect.succeed(buffer.buffer))
        expect(afterFailure).not.toBe(first)

        // An interrupted call must also discard its buffer rather than recycle it.
        let interruptedBuffer: ArrayBufferLike | undefined
        const fiber = yield* Effect.forkChild(
          pool.use(8, (buffer) => {
            interruptedBuffer = buffer.buffer
            return Effect.never
          })
        )
        yield* Effect.yieldNow
        yield* Fiber.interrupt(fiber)
        expect(interruptedBuffer).toBe(afterFailure)
        const afterInterrupt = yield* pool.use(8, (buffer) => Effect.succeed(buffer.buffer))
        expect(afterInterrupt).not.toBe(afterFailure)

        // Oversized or empty requests bypass the pool.
        const empty = yield* pool.use(0, (buffer) => Effect.succeed(buffer))
        expect(empty.length).toBe(0)
        const huge = yield* pool.use(12, (buffer) => Effect.succeed(buffer))
        expect(huge.length).toBe(12)
      })
    )
    expect(seen).toHaveLength(1)
  })
)

it("only an unanswered or transient write leaves its outcome in doubt", () => {
  expect(IsRefusal(provider(ProviderReason.UNREACHABLE))).toBe(true)
  expect(IsRefusal(provider(ProviderReason.ACCESS_DENIED))).toBe(true)
  expect(IsRefusal(provider(ProviderReason.THROTTLED))).toBe(false)
  expect(IsRefusal(provider(ProviderReason.TIMEOUT))).toBe(false)
  expect(IsRefusal(new ObjectChanged({ key }))).toBe(true)
  expect(IsSilent(provider(ProviderReason.TIMEOUT))).toBe(true)
  expect(IsSilent(provider(ProviderReason.UNREACHABLE))).toBe(false)
})

it.effect("repeats a transient write at most once", () =>
  Effect.gen(function* () {
    let attempts = 0
    const fail = Effect.suspend(() => {
      attempts++
      return Effect.fail(provider(ProviderReason.TIMEOUT))
    })
    const fiber = yield* Effect.forkChild(Effect.flip(RetryWrite(fail)))
    yield* Effect.yieldNow
    yield* TestClock.adjust(200)
    expect((yield* Fiber.join(fiber)).reason).toBe(ProviderReason.TIMEOUT)
    expect(attempts).toBe(2)
  })
)
