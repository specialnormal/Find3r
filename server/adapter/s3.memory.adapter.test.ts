import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Redacted, Stream } from "effect"

import { ProviderReason } from "@/shared/config/error.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { BucketName, KeyPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { S3 } from "./s3.adapter"
import { ConditionMode, S3Memory, S3MemoryLayer } from "./s3.memory.adapter"
import { S3Suite } from "./s3.suite.adapter"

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
const at = (key: string) => ({ bucket, key: ObjectKey.make(key) })
const a = at("a")
const b = at("b")
const put = { ...a, byte: new Uint8Array([1, 2, 3]), header: { metadata: {} } }
const layer = Layer.effectDiscard(Effect.flatMap(S3Memory, (memory) => memory.seed(endpoint, bucket, []))).pipe(
  Layer.provideMerge(S3MemoryLayer)
)

S3Suite("memory", { layer, connection, bucket })

const reasonOf = <A, R>(effect: Effect.Effect<A, { readonly reason: ProviderReason }, R>) =>
  Effect.map(Effect.flip(effect), ({ reason }) => reason)

it.effect("shrinks pages to the provider's own limit", () =>
  Effect.gen(function* () {
    const [s3, memory] = [yield* S3, yield* S3Memory]
    yield* memory.seed(endpoint, bucket, [{ key: a.key }, { key: b.key }])
    yield* memory.configure(endpoint, { pageSize: 1 })
    const page = yield* s3.listObject(connection, {
      bucket,
      prefix: KeyPrefix.make(""),
      delimiter: false,
      limit: 1_000
    })
    expect([page.object.length, Option.isSome(page.cursor)]).toEqual([1, true])
  }).pipe(Effect.provide(layer))
)

it.effect("learns a named region, and fails when the provider does not name it", () =>
  Effect.gen(function* () {
    const [s3, memory] = [yield* S3, yield* S3Memory]
    yield* memory.configure(endpoint, { region: "eu-west-1" })
    expect(yield* s3.headBucket(connection, bucket)).toEqual({ region: "eu-west-1" })
    yield* memory.configure(endpoint, { regionHint: false })
    expect(yield* reasonOf(s3.headBucket(connection, bucket))).toBe(ProviderReason.WRONG_REGION)
    expect((yield* memory.call).map(({ attempt }) => attempt)).toEqual([2, 1])
  }).pipe(Effect.provide(layer))
)

it.effect("refuses, denies and lacks features on request", () =>
  Effect.gen(function* () {
    const [s3, memory] = [yield* S3, yield* S3Memory]
    yield* memory.configure(endpoint, { denied: ["listBucket"], missing: ["headBucket"] })
    expect(yield* reasonOf(s3.listBucket(connection))).toBe(ProviderReason.ACCESS_DENIED)
    expect(yield* reasonOf(s3.headBucket(connection, bucket))).toBe(ProviderReason.NOT_IMPLEMENTED)
    yield* memory.configure(endpoint, { accessKeyId: "other" })
    expect(yield* reasonOf(s3.putObject(connection, put))).toBe(ProviderReason.INVALID_CREDENTIAL)
  }).pipe(Effect.provide(layer))
)

it.effect("refuses a conditional header even when it holds, or ignores it even when it does not", () =>
  Effect.gen(function* () {
    const [s3, memory] = [yield* S3, yield* S3Memory]
    yield* memory.configure(endpoint, { ifNoneMatch: ConditionMode.REFUSED, refusedStatus: 400 })
    const refused = yield* Effect.flip(s3.putObject(connection, { ...put, ifNoneMatch: true }))
    expect(refused).toMatchObject({ reason: ProviderReason.CONDITION_UNSUPPORTED, status: 400 })
    expect(yield* memory.key(endpoint, bucket)).toEqual([])

    yield* memory.configure(endpoint, { ifNoneMatch: ConditionMode.IGNORED, ifMatch: ConditionMode.IGNORED })
    yield* s3.putObject(connection, put)
    yield* s3.putObject(connection, { ...put, ifNoneMatch: true })
    yield* s3.deleteObject(connection, { ...a, ifMatch: '"stale"' })
    expect(yield* memory.key(endpoint, bucket)).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("turns a 200 with an error body into a failure and copies nothing", () =>
  Effect.gen(function* () {
    const [s3, memory] = [yield* S3, yield* S3Memory]
    yield* s3.putObject(connection, put)
    yield* memory.configure(endpoint, { errorInSuccess: ["copyObject"] })
    const error = yield* Effect.flip(s3.copyObject(connection, { source: a, target: b }))
    expect(error).toMatchObject({ reason: ProviderReason.INTERNAL, status: 200 })
    expect(yield* memory.key(endpoint, bucket)).toEqual([a.key])
  }).pipe(Effect.provide(layer))
)

it.effect("fails after a number of calls, with or without doing the work", () =>
  Effect.gen(function* () {
    const [s3, memory] = [yield* S3, yield* S3Memory]
    yield* memory.fail({ after: 1 })
    yield* s3.putObject(connection, put)
    expect(yield* reasonOf(s3.headObject(connection, a))).toBe(ProviderReason.UNREACHABLE)
    expect(yield* reasonOf(s3.headObject(connection, a))).toBe(ProviderReason.UNREACHABLE)

    yield* memory.fail({ after: 0, operation: ["deleteObject"], applied: true, count: 1 })
    yield* s3.headObject(connection, a)
    expect(yield* reasonOf(s3.deleteObject(connection, a))).toBe(ProviderReason.TIMEOUT)
    expect(yield* memory.key(endpoint, bucket)).toEqual([])
    yield* s3.deleteObject(connection, a)
    yield* memory.fail({ after: 0, reason: ProviderReason.THROTTLED })
    expect(yield* reasonOf(s3.headObject(connection, a))).toBe(ProviderReason.THROTTLED)
    yield* memory.heal
    expect(yield* reasonOf(s3.headObject(connection, a))).toBe(ProviderReason.NO_SUCH_KEY)
  }).pipe(Effect.provide(layer))
)

it.effect("lets another writer in just before a call", () =>
  Effect.gen(function* () {
    const [s3, memory] = [yield* S3, yield* S3Memory]
    const { etag } = yield* s3.putObject(connection, put)
    yield* memory.before("deleteObject", memory.seed(endpoint, bucket, [{ key: a.key, byte: new Uint8Array([9]) }]))
    expect(yield* reasonOf(s3.deleteObject(connection, { ...a, ifMatch: etag }))).toBe("precondition-failed")
    expect(Option.getOrThrow(yield* memory.object(endpoint, a)).byte).toEqual(new Uint8Array([9]))
  }).pipe(Effect.provide(layer))
)

it.effect("ends a short body with a byte count failure", () =>
  Effect.gen(function* () {
    const [s3, memory] = [yield* S3, yield* S3Memory]
    yield* s3.putObject(connection, put)
    yield* memory.configure(endpoint, { shortBody: true })
    const { body } = yield* s3.getObject(connection, a)
    expect(yield* reasonOf(Stream.runDrain(body))).toBe(ProviderReason.BYTE_COUNT)
  }).pipe(Effect.scoped, Effect.provide(layer))
)

it.effect("holds objects over 5 GB without the memory and makes them need a multipart copy", () =>
  Effect.gen(function* () {
    const [s3, memory] = [yield* S3, yield* S3Memory]
    const size = 6 * 1024 ** 3
    yield* memory.seed(endpoint, bucket, [{ key: a.key, size }])
    expect(yield* reasonOf(s3.copyObject(connection, { source: a, target: b }))).toBe(ProviderReason.TOO_LARGE)
    const upload = yield* s3.createUpload(connection, { ...b, header: { metadata: {} } })
    expect(yield* memory.openUpload(endpoint)).toEqual([upload])
    const half = size / 2
    const copy = (number: number) =>
      s3.copyPart(connection, {
        source: a,
        target: upload,
        number,
        range: { start: (number - 1) * half, end: number * half - 1 }
      })
    const part = [yield* copy(1), yield* copy(2)]
    yield* s3.completeUpload(connection, { ...upload, part })
    expect((yield* s3.headObject(connection, b)).size).toBe(size)
    expect(yield* memory.openUpload(endpoint)).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("refuses undersized, unknown and empty part lists", () =>
  Effect.gen(function* () {
    const s3 = yield* S3
    const upload = yield* s3.createUpload(connection, { ...a, header: { metadata: {} } })
    const first = yield* s3.uploadPart(connection, { ...upload, number: 1, byte: new Uint8Array(10) })
    const second = yield* s3.uploadPart(connection, { ...upload, number: 2, byte: new Uint8Array(10) })
    const complete = (part: ReadonlyArray<typeof first>) => reasonOf(s3.completeUpload(connection, { ...upload, part }))
    expect(yield* complete([first, second])).toBe(ProviderReason.INVALID_PART)
    expect(yield* complete([{ ...first, etag: '"x"' }])).toBe(ProviderReason.INVALID_PART)
    expect(yield* complete([])).toBe(ProviderReason.INVALID_PART)
  }).pipe(Effect.provide(layer))
)

it.effect("reaches one provider through two endpoints", () =>
  Effect.gen(function* () {
    const [s3, memory] = [yield* S3, yield* S3Memory]
    yield* memory.alias("https://two.test", endpoint)
    yield* s3.putObject(connection, put)
    const other = { ...connection, endpoint: "https://two.test/" }
    expect(yield* s3.headObject(other, a)).toEqual(yield* s3.headObject(connection, a))
    expect((yield* memory.setting("https://two.test")).region).toBe("us-east-1")
  }).pipe(Effect.provide(layer))
)

it.effect("answers a missing bucket everywhere", () =>
  Effect.gen(function* () {
    const s3 = yield* S3
    const none = { ...a, bucket: BucketName.make("none") }
    const input = { bucket: none.bucket, prefix: KeyPrefix.make(""), delimiter: false, limit: 1 }
    const reason = yield* Effect.all([
      reasonOf(s3.headBucket(connection, none.bucket)),
      reasonOf(s3.listObject(connection, input)),
      reasonOf(s3.putObject(connection, { ...put, ...none })),
      reasonOf(s3.copyObject(connection, { source: a, target: none })),
      reasonOf(s3.deleteObject(connection, none)),
      reasonOf(s3.createUpload(connection, { ...none, header: { metadata: {} } }))
    ])
    expect(new Set(reason)).toEqual(new Set([ProviderReason.NO_SUCH_BUCKET]))
  }).pipe(Effect.provide(layer))
)
