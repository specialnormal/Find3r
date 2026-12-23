import { expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer, Stream } from "effect"
import { TestClock } from "effect/testing"

import { ContentMemory, ContentMemoryFrom, ContentMemoryLayer } from "@/client/adapter/content.memory.adapter"
import { FinderMemory, FinderMemoryLayer, SampleLocation } from "@/client/adapter/finder.memory.adapter"
import { UploadRepositoryLayer } from "@/client/repository/upload.repository"
import { ConflictPolicy, TransferLimit } from "@/shared/config/transfer.config"
import { EntryName } from "@/shared/dto/key.dto"
import { UploadId } from "@/shared/dto/upload.dto"

import { FolderOf, SendUpload, SliceOf, UploadProblem } from "./upload.usecase"

const uploadId = UploadId.make("7a0c0f5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const services = <R, E>(content: Layer.Layer<R, E>) =>
  SendUpload.layer.pipe(
    Layer.provide(UploadRepositoryLayer),
    Layer.provideMerge(Layer.merge(FinderMemoryLayer, content))
  )
const layer = services(ContentMemoryLayer)

const run = (name: string, file: File | null, id = uploadId) =>
  SendUpload.make({
    uploadId: id,
    source: uploadId,
    file,
    location: SampleLocation,
    folder: [],
    name: EntryName.make(name),
    conflict: ConflictPolicy.ASK,
    replace: null,
    contentType: null
  }).stream

const ticket = { _tag: "Send" as const, uploadId, partSize: 10, partCount: 3, received: [2] }

it("cuts the parts the server still misses, the last one short", () => {
  expect(SliceOf(ticket, 25)).toEqual([
    { part: 1, start: 0, end: 10 },
    { part: 3, start: 20, end: 25 }
  ])
  expect(SliceOf({ ...ticket, partCount: 0, received: [] }, 0)).toEqual([])
})

it("refuses files that could never arrive, and keeps the folders of a dropped folder", () => {
  expect(UploadProblem({ name: "a.txt", size: 0 })).toBeUndefined()
  expect(UploadProblem({ name: "..", size: 1 })).toContain("name")
  expect(UploadProblem({ name: "a", size: TransferLimit.OBJECT + 1 })).toContain("5 TB")
  expect(FolderOf({ webkitRelativePath: "trip/day/a.jpg" })).toEqual(["trip", "day"])
  expect(FolderOf({ webkitRelativePath: "" })).toEqual([])
})

it.effect("sends a file in parts and reports how far it is", () =>
  Effect.gen(function* () {
    const size = TransferLimit.PART + 5
    const event = yield* Stream.runCollect(run("big.bin", new File([new Uint8Array(size)], "big.bin")))
    expect(event.at(0)).toEqual({ _tag: "Started" })
    expect(event.at(-2)).toEqual({ _tag: "Progress", sent: size })
    expect(event.at(-1)).toMatchObject({ _tag: "Done", name: "big.bin" })
    const part = yield* (yield* ContentMemory).part
    expect([...part].map(([key, byte]) => [key.split("/")[1], byte.length]).toSorted()).toEqual([
      ["1", TransferLimit.PART],
      ["2", 5]
    ])
    expect(yield* (yield* FinderMemory).call).not.toContain("UploadAbort")
  }).pipe(Effect.provide(layer))
)

it.effect("finishes an empty file without sending anything", () =>
  Effect.gen(function* () {
    const event = yield* Stream.runCollect(run("empty", new File([], "empty")))
    expect(event.map(({ _tag }) => _tag)).toEqual(["Started", "Done"])
  }).pipe(Effect.provide(layer))
)

it.effect("sends a part again after a lost connection", () =>
  Effect.gen(function* () {
    yield* (yield* ContentMemory).dropPart(3)
    const fiber = yield* Effect.forkChild(Stream.runCollect(run("retry.txt", new File(["abc"], "retry.txt"))))
    yield* TestClock.adjust("1 minute")
    expect((yield* Fiber.join(fiber)).at(-1)).toMatchObject({ _tag: "Done" })
  }).pipe(Effect.provide(layer))
)

it.effect("gives up in the end, says why and leaves nothing half-written", () =>
  Effect.gen(function* () {
    yield* (yield* ContentMemory).dropPart(100)
    const fiber = yield* Effect.forkChild(Stream.runCollect(run("lost.txt", new File(["abc"], "lost.txt"))))
    yield* TestClock.adjust("10 minutes")
    expect((yield* Fiber.join(fiber)).at(-1)).toEqual({ _tag: "Failed", detail: "The connection was lost." })
    expect(yield* (yield* FinderMemory).call).toContain("UploadAbort")
  }).pipe(Effect.provide(layer))
)

it.effect("asks when the name is taken, and still has the file for the second attempt", () =>
  Effect.gen(function* () {
    const first = yield* Stream.runCollect(run("a.txt", new File(["abc"], "a.txt")))
    expect(first.at(-1)).toMatchObject({ _tag: "Taken", name: "a.txt", question: { version: { size: 12 } } })
    const next = UploadId.make("8a0c0f5e-6d0a-4c57-9a53-0f3c3c1a7d11")
    expect((yield* Stream.runCollect(run("b.txt", null, next))).at(-1)).toMatchObject({ _tag: "Done", name: "b.txt" })
    expect((yield* Stream.runCollect(run("c.txt", null, next))).at(-1)).toMatchObject({ _tag: "Failed" })
  }).pipe(Effect.provide(layer))
)

it.effect("stops for the login page when the session has ended", () =>
  Effect.gen(function* () {
    const event = yield* Stream.runCollect(run("a2.txt", new File(["abc"], "a2.txt")))
    expect(event.at(-1)).toEqual({ _tag: "Expired" })
  }).pipe(Effect.provide(services(ContentMemoryFrom("password"))))
)

it.effect("aborts at the provider when it is canceled", () =>
  Effect.gen(function* () {
    yield* (yield* ContentMemory).dropPart(100)
    const fiber = yield* Effect.forkChild(Stream.runDrain(run("stop.txt", new File(["abc"], "stop.txt"))))
    yield* TestClock.adjust("1 second")
    yield* Fiber.interrupt(fiber)
    expect(yield* (yield* FinderMemory).call).toContain("UploadAbort")
  }).pipe(Effect.provide(layer))
)
