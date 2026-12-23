import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Redacted } from "effect"
import { TestClock } from "effect/testing"

import { ProviderReason } from "@/shared/config/error.config"
import { Addressing, GuardState, Provider } from "@/shared/config/remote.config"
import { BucketName, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { ConditionMode, S3Memory, S3MemoryLayer } from "../adapter/s3.memory.adapter"
import { Expectation, ObjectLayer, ObjectRepository } from "./object.repository"
import { ObjectSuite } from "./object.suite.repository"

const endpoint = "https://one.test"
const bucket = BucketName.make("photo")
const connection = {
  remoteId: RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"),
  provider: Provider.CUSTOM,
  endpoint,
  region: "us-east-1",
  addressing: Addressing.PATH,
  credential: { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
}
const layer = Layer.effectDiscard(Effect.flatMap(S3Memory, (memory) => memory.seed(endpoint, bucket, []))).pipe(
  Layer.provideMerge(ObjectLayer.pipe(Layer.provideMerge(S3MemoryLayer)))
)
ObjectSuite("s3", { layer, connection, bucket })

const at = (key: string) => ({ bucket, key: ObjectKey.make(key) })
const [a, b] = [at("a"), at("b")]
const byte = new Uint8Array([1, 2, 3])
const create = { ...a, byte, header: { metadata: {} }, expect: Expectation.Absent() }
const { ENFORCED, IGNORED, REFUSED } = ConditionMode
const services = Effect.all([ObjectRepository, S3Memory])

it.effect("does not blame the header when the request also fails without it", () =>
  Effect.gen(function* () {
    const [object, memory] = yield* services
    yield* memory.fail({ after: 0, operation: ["putObject"], reason: ProviderReason.CONDITION_UNSUPPORTED, count: 2 })
    expect((yield* Effect.flip(object.write(connection, create)))._tag).toBe("ProviderError")
    expect((yield* object.guard(connection, bucket)).putIfNoneMatch).toBe(GuardState.UNKNOWN)
    yield* memory.heal
    yield* object.write(connection, create)
    yield* memory.before("putObject", memory.seed(endpoint, bucket, [{ key: b.key }]))
    // The header is still sent, so the other writer survives.
    expect((yield* Effect.flip(object.write(connection, { ...create, ...b })))._tag).toBe("ObjectConflict")
  }).pipe(Effect.provide(layer))
)

it.effect("looks at both ends again before copying without the refused header", () =>
  Effect.gen(function* () {
    const [object, memory] = yield* services
    yield* memory.configure(endpoint, { sourceIfMatch: REFUSED })
    yield* object.write(connection, create)
    const version = Option.getOrThrow(yield* object.head(connection, a))
    yield* memory.before("copyObject", memory.seed(endpoint, bucket, [{ key: b.key }]))
    const copy = object.copy(connection, { source: a, version, target: b, expect: Expectation.Absent() })
    expect(yield* Effect.flip(copy)).toMatchObject({ _tag: "ObjectConflict", key: b.key })
    expect(Option.getOrThrow(yield* memory.object(endpoint, b)).size).toBe(0)
  }).pipe(Effect.provide(layer))
)

it.effect("asks without a weak ETag only when the bytes are just shown", () =>
  Effect.gen(function* () {
    const [object, memory] = yield* services
    const put = (second: number) =>
      memory.seed(endpoint, bucket, [{ key: a.key, byte, etag: 'W/"same"', modifiedEpoch: second * 1_000 }])
    yield* memory.configure(endpoint, { strongMatch: true })
    yield* put(1)
    const version = Option.getOrThrow(yield* object.head(connection, a))
    const read = (show: boolean) => Effect.scoped(object.read(connection, { ...a, version, show }))
    expect((yield* read(true)).length).toBe(3)
    expect((yield* Effect.flip(read(false)))._tag).toBe("ObjectChanged")
    yield* put(2)
    expect((yield* Effect.flip(read(true)))._tag).toBe("ObjectChanged")
  }).pipe(Effect.provide(layer))
)

it.effect("proves nothing from a success, and proves support from a refused false condition", () =>
  Effect.gen(function* () {
    const [object, memory] = yield* services
    yield* memory.configure(endpoint, { ifMatch: IGNORED, ifNoneMatch: IGNORED })
    const { guarded } = yield* object.write(connection, create)
    const version = Option.getOrThrow(yield* object.head(connection, a))
    expect([guarded, (yield* object.remove(connection, { ...a, version })).guarded]).toEqual([false, false])
    yield* memory.configure(endpoint, { ifNoneMatch: ENFORCED })
    yield* memory.before("putObject", memory.seed(endpoint, bucket, [{ key: a.key }]))
    yield* Effect.flip(object.write(connection, create))
    expect((yield* object.write(connection, { ...create, ...b })).guarded).toBe(true)
    // Uploads finish with another request, which this did not test.
    expect((yield* object.guard(connection, bucket)).putIfNoneMatch).toBe(GuardState.UNKNOWN)
  }).pipe(Effect.provide(layer))
)

it.effect("forgets what it knew when the remote points elsewhere", () =>
  Effect.gen(function* () {
    const [object, memory] = yield* services
    const other = { ...connection, endpoint: "https://two.test" }
    yield* memory.seed(other.endpoint, bucket, [])
    yield* object.probe(connection, bucket)
    const { UNKNOWN } = GuardState
    expect(yield* object.guard(other, bucket)).toEqual({
      copySourceIfMatch: UNKNOWN,
      putIfNoneMatch: UNKNOWN,
      deleteIfMatch: UNKNOWN
    })
  }).pipe(Effect.provide(layer))
)

it.effect("reads refused headers as unsupported in a probe, and leaves nothing behind", () =>
  Effect.gen(function* () {
    const [object, memory] = yield* services
    yield* memory.configure(endpoint, { sourceIfMatch: REFUSED, ifNoneMatch: IGNORED })
    expect(yield* object.probe(connection, bucket)).toEqual({
      copySourceIfMatch: GuardState.UNSUPPORTED,
      putIfNoneMatch: GuardState.UNSUPPORTED,
      deleteIfMatch: GuardState.PROVEN
    })
    expect([yield* memory.key(endpoint, bucket), yield* memory.openUpload(endpoint)]).toEqual([[], []])
  }).pipe(Effect.provide(layer))
)

it.effect("cleans up after a probe that fails at any step", () =>
  Effect.gen(function* () {
    const [object, memory] = yield* services
    yield* object.probe(connection, bucket)
    const length = (yield* memory.call).length
    for (let after = 0; after < length; after++) {
      yield* memory.fail({ after, count: 1 })
      yield* Effect.forkChild(Effect.exit(object.probe(connection, bucket)), { startImmediately: true })
      yield* TestClock.adjust("1 minute")
      yield* memory.heal
      expect([yield* memory.key(endpoint, bucket), yield* memory.openUpload(endpoint)]).toEqual([[], []])
    }
  }).pipe(Effect.provide(layer))
)

it.effect("tells one object from another by scheme, host, port, path, bucket and key", () =>
  Effect.gen(function* () {
    const object = yield* ObjectRepository
    const locate = (text: string) => object.locate({ ...connection, endpoint: text }, a)
    expect(locate("HTTPS://One.Test:443/")).toBe(locate("https://one.test"))
    const place = ["https://one.test", "http://one.test", "https://one.test:444", "https://one.test/s3"].map(locate)
    expect(new Set(place).size).toBe(4)
  }).pipe(Effect.provide(layer))
)

it.effect("reads only the version it was asked for, also when the provider ignores the condition", () =>
  Effect.gen(function* () {
    const [object, memory] = yield* services
    yield* memory.configure(endpoint, { readIfMatch: false })
    yield* object.write(connection, create)
    const version = Option.getOrThrow(yield* object.head(connection, a))
    yield* Effect.scoped(object.read(connection, { ...a, version }))
    yield* memory.seed(endpoint, bucket, [{ key: a.key, byte: new Uint8Array([4, 5, 6]) }])
    const stale = Effect.scoped(object.read(connection, { ...a, version, range: { start: 0, end: 1 } }))
    expect(yield* Effect.flip(stale)).toMatchObject({ _tag: "ObjectChanged", key: a.key })
  }).pipe(Effect.provide(layer))
)
