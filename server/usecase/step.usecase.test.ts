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
