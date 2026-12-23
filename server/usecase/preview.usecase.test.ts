import { expect, it } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"

import { PreviewBound, PreviewKind, PreviewLimit } from "@/shared/config/preview.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { BucketName, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { DiskMemory, DiskMemoryLayer } from "../adapter/disk.memory.adapter"
import { S3Memory, type S3Seed } from "../adapter/s3.memory.adapter"
import { ObjectMemoryLayer } from "../repository/object.memory.repository"
import { PathAbsentLayer, PathLayer } from "../repository/path.repository"
import { RemoteMemoryFrom } from "../repository/remote.memory.repository"
import { PreviewUsecase, PreviewUsecaseLayer } from "./preview.usecase"

const endpoint = "https://one.test"
const remoteId = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const bucket = BucketName.make("photo")
const setting = {
  id: remoteId,
  name: "NAS",
  provider: Provider.MINIO,
  endpoint,
  region: "us-east-1",
  addressing: Addressing.PATH,
  bucket: []
}
const credential = { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
const base = Layer.mergeAll(RemoteMemoryFrom({ remote: [{ setting, credential }] }), ObjectMemoryLayer, DiskMemoryLayer)
const layer = PreviewUsecaseLayer.pipe(Layer.provide(PathLayer), Layer.provideMerge(base))

const seed = (key: string, size: number, contentType?: string, contentEncoding?: string) => {
  const header = {
    metadata: {},
    ...(contentType === undefined ? {} : { contentType }),
    ...(contentEncoding === undefined ? {} : { contentEncoding })
  }
  const object: S3Seed = { key: ObjectKey.make(key), size, header }
  return Effect.flatMap(S3Memory, (memory) => memory.seed(endpoint, bucket, [object]))
}
const ref = (key: string) => ({ remoteId, bucket, key: ObjectKey.make(key) })
const describe = (key: string) => Effect.flatMap(PreviewUsecase, (preview) => preview.describe(ref(key)))
const fetch = (key: string) =>
  Effect.flatMap(PreviewUsecase, (preview) => preview.fetch({ ...ref(key), bound: PreviewBound.NONE }))
const reads = Effect.flatMap(S3Memory, (memory) =>
  Effect.map(memory.call, (call) => call.filter(({ operation }) => operation === "getObject").length)
)

it.effect("offers only allow-listed types, within what a client can hold", () =>
  Effect.gen(function* () {
    const none = { kind: PreviewKind.NONE, contentType: "application/octet-stream", previewSize: 0 }
    const long = PreviewLimit.TEXT_BYTE + 1
    for (const [key, size, type, encoding, expected] of [
      ["a.png", 5, undefined, undefined, { kind: PreviewKind.IMAGE, contentType: "image/png", previewSize: 5 }],
      ["b.png", PreviewLimit.IMAGE_BYTE + 1, undefined, undefined, none],
      ["c.log", long, undefined, undefined, { kind: PreviewKind.TEXT, previewSize: PreviewLimit.TEXT_BYTE }],
      ["d.log", long, undefined, "gzip", none],
      ["e.svg", 5, "image/svg+xml", undefined, none],
      ["f.png", 5, "text/html", undefined, none],
      ["g", 5, "application/pdf", undefined, { kind: PreviewKind.PDF, previewSize: 5 }]
    ] as const) {
      yield* seed(key, size, type, encoding)
      expect(yield* describe(key), key).toMatchObject({ name: key, size, ...expected })
    }
    expect(yield* Effect.flip(describe("nothing"))).toMatchObject({ _tag: "ObjectNotFound" })
    expect(yield* Effect.flip(describe("a/./b"))).toMatchObject({ _tag: "ObjectUnaddressable" })
  }).pipe(Effect.provide(layer))
)

it.effect("downloads once and again only after a change, under a safe name", () =>
  Effect.gen(function* () {
    yield* seed("x/a%5Cb.png", 5)
    const disk = yield* DiskMemory
    const [first, second] = yield* Effect.all([fetch("x/a%5Cb.png"), fetch("x/a%5Cb.png")], { concurrency: 2 })
    expect(second).toEqual(first)
    expect(first.path).toMatch(/\/a_b\.png$/)
    expect(yield* disk.byte(first.path)).toEqual(new Uint8Array(5))
    expect(yield* reads).toBe(1)
    yield* seed("x/a%5Cb.png", 6)
    expect((yield* fetch("x/a%5Cb.png")).path).toBe(first.path)
    expect(yield* disk.byte(first.path)).toHaveLength(6)
    // Another app wrote over the copy.
    yield* disk.plant(first.path, new Uint8Array(1))
    yield* fetch("x/a%5Cb.png")
    expect(yield* disk.byte(first.path)).toHaveLength(6)
    yield* seed("y/a%5Cb.png", 1)
    expect((yield* fetch("y/a%5Cb.png")).path).not.toBe(first.path)
  }).pipe(Effect.provide(layer))
)

it.effect("an object that changes during the download is read again, and copies go with the program", () =>
  Effect.gen(function* () {
    yield* seed("a.txt", 5)
    const memory = yield* S3Memory
    yield* memory.before("getObject", memory.seed(endpoint, bucket, [{ key: ObjectKey.make("a.txt"), size: 7 }]))
    const disk = yield* DiskMemory
    yield* Effect.gen(function* () {
      const { path, preview } = yield* fetch("a.txt")
      expect(preview.size).toBe(7)
      expect(yield* disk.byte(path)).toHaveLength(7)
    }).pipe(Effect.provide(PreviewUsecaseLayer.pipe(Layer.provide(PathLayer))))
    expect(yield* disk.path).toEqual([])
  }).pipe(Effect.provide(base))
)

it.effect("a server without a disk of its own says so", () =>
  Effect.gen(function* () {
    yield* seed("a.txt", 5)
    expect(yield* Effect.flip(fetch("a.txt"))).toMatchObject({ _tag: "StateError" })
  }).pipe(Effect.provide(PreviewUsecaseLayer.pipe(Layer.provide(PathAbsentLayer), Layer.provideMerge(base))))
)
