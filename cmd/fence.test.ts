import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Redacted } from "effect"

import { S3 } from "@/server/adapter/s3.adapter"
import { S3Memory, S3MemoryLayer } from "@/server/adapter/s3.memory.adapter"
import { S3Suite } from "@/server/adapter/s3.suite.adapter"
import { ProviderReason } from "@/shared/config/error.config"
import { Addressing } from "@/shared/config/remote.config"
import { BucketName, FolderPrefix, KeyPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { Fence, FenceFrom } from "./fence"

const endpoint = "https://one.test"
const bucket = BucketName.make("photo")
const prefix = FolderPrefix.make("find3r-live-1/")
const connection = {
  remoteId: RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"),
  endpoint,
  region: "us-east-1",
  addressing: Addressing.PATH,
  credential: { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
}
const outside = ["before", "find3r-live-1", "find3r-live-10/other", "zoo"].map((key) => ObjectKey.make(key))
const at = (key: string) => ({ bucket, key: ObjectKey.make(key) })
const real = (key: string) => at(`${prefix}${key}`)
const content = { byte: new Uint8Array([1, 2, 3]), header: { metadata: {} } }

const world = Layer.effectDiscard(
  Effect.flatMap(S3Memory, (memory) =>
    memory.seed(
      endpoint,
      bucket,
      outside.map((key) => ({ key }))
    )
  )
).pipe(Layer.provideMerge(S3MemoryLayer))
const layer = FenceFrom(prefix, new Map([[endpoint, bucket]])).pipe(Layer.provideMerge(world))

S3Suite("fenced", { layer, connection, bucket })

it.effect("shows only what is below the prefix, and removes only what it made", () =>
  Effect.gen(function* () {
    const [fence, memory, s3] = [yield* Fence, yield* S3Memory, yield* S3]
    yield* s3.putObject(connection, { ...at("a/one"), ...content })
    yield* s3.copyObject(connection, { source: at("a/one"), target: at("two") })
    const upload = yield* s3.createUpload(connection, { ...at("three"), header: content.header })
    expect((yield* memory.openUpload(endpoint)).map(({ key }) => key)).toEqual([real("three").key])
    const list = { bucket, prefix: KeyPrefix.make(""), delimiter: true, limit: 10 }
    const { folder, object } = yield* s3.listObject(connection, list)
    expect([folder, object.map(({ key }) => key)]).toEqual([["a/"], ["two"]])
    expect(yield* s3.listPart(connection, upload)).toEqual([])

    expect(yield* fence.sweep(connection)).toEqual([])
    expect(yield* memory.key(endpoint, bucket)).toEqual([...outside].sort())
    expect(yield* memory.openUpload(endpoint)).toEqual([])
    const target = (yield* memory.call).map((call) => call.target)
    expect(target.filter((key) => !key.startsWith(prefix))).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("refuses another bucket and another server, before any request", () =>
  Effect.gen(function* () {
    const [memory, s3] = [yield* S3Memory, yield* S3]
    const other = BucketName.make("other")
    const reason = <A>(effect: Effect.Effect<A, { readonly reason: ProviderReason }>) =>
      Effect.map(Effect.flip(effect), (error) => error.reason)
    const denied = ProviderReason.ACCESS_DENIED
    const address = { ...at("a"), bucket: other }
    expect(yield* reason(s3.headBucket(connection, other))).toBe(denied)
    expect(yield* reason(s3.deleteObject(connection, address))).toBe(denied)
    expect(yield* reason(s3.copyObject(connection, { source: address, target: at("a") }))).toBe(denied)
    expect(
      yield* reason(s3.putObject({ ...connection, endpoint: "https://two.test" }, { ...at("a"), ...content }))
    ).toBe(denied)
    expect(yield* memory.call).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("removes a write whose answer was lost", () =>
  Effect.gen(function* () {
    const [fence, memory, s3] = [yield* Fence, yield* S3Memory, yield* S3]
    yield* memory.fail({ after: 0, count: 1, operation: ["putObject"], applied: true })
    yield* Effect.flip(s3.putObject(connection, { ...at("lost"), ...content }))
    expect(yield* memory.key(endpoint, bucket)).toContain(real("lost").key)
    expect(yield* fence.sweep(connection)).toEqual([])
    expect(yield* memory.key(endpoint, bucket)).not.toContain(real("lost").key)
  }).pipe(Effect.provide(layer))
)

it.effect("names what it could not remove, and what somebody else put there", () =>
  Effect.gen(function* () {
    const [fence, memory, s3] = [yield* Fence, yield* S3Memory, yield* S3]
    yield* s3.putObject(connection, { ...at("mine"), ...content })
    const upload = yield* s3.createUpload(connection, { ...at("part"), header: content.header })
    yield* memory.seed(endpoint, bucket, [{ key: real("foreign").key }])
    yield* memory.configure(endpoint, { denied: ["abortUpload"] })
    expect(yield* fence.sweep(connection)).toEqual(["object foreign", "upload part"])
    expect(Option.isSome(yield* memory.object(endpoint, real("foreign")))).toBe(true)
    expect(upload.key).toBe("part")
  }).pipe(Effect.provide(layer))
)

it.effect("removes a noted key that another client wrote", () =>
  Effect.gen(function* () {
    const [fence, memory] = [yield* Fence, yield* S3Memory]
    yield* fence.note(connection, at("other").key)
    yield* memory.seed(endpoint, bucket, [{ key: real("other").key }])
    expect(yield* fence.sweep(connection)).toEqual([])
    expect(yield* memory.key(endpoint, bucket)).toEqual([...outside].sort())
  }).pipe(Effect.provide(layer))
)

it.effect("still deletes when the key may not list", () =>
  Effect.gen(function* () {
    const [fence, memory, s3] = [yield* Fence, yield* S3Memory, yield* S3]
    yield* s3.putObject(connection, { ...at("mine"), ...content })
    yield* memory.configure(endpoint, { denied: ["listObject"] })
    expect(yield* fence.sweep(connection)).toEqual(["anything, because the listing failed"])
    expect(yield* memory.key(endpoint, bucket)).toEqual([...outside].sort())
  }).pipe(Effect.provide(layer))
)
