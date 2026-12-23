import { expect, it } from "@effect/vitest"
import { Context, Deferred, Effect, Fiber, Layer, Option, Redacted } from "effect"
import { TestClock } from "effect/testing"

import { S3, type S3Interface } from "@/server/adapter/s3.adapter"
import { S3Memory, S3MemoryLayer, type S3MemoryInterface } from "@/server/adapter/s3.memory.adapter"
import { S3Suite } from "@/server/adapter/s3.suite.adapter"
import { ProviderReason } from "@/shared/config/error.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { BucketName, FolderPrefix, KeyPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { Fence, FenceError, FenceFrom, ReadOpenUpload, type FenceInterface, type FenceOption } from "./fence"

const endpoint = "https://one.test"
const bucket = BucketName.make("photo")
const prefix = FolderPrefix.make("find3r-live-1/")
const connection = {
  remoteId: RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"),
  provider: Provider.CUSTOM,
  endpoint,
  region: "us-east-1",
  addressing: Addressing.PATH,
  credential: { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
}
const outside = ["before", "find3r-live-1", "find3r-live-10/other", "zoo"].map((key) => ObjectKey.make(key))
const at = (key: string) => ({ bucket, key: ObjectKey.make(key) })
const real = (key: string) => at(`${prefix}${key}`)
const content = { byte: new Uint8Array([1, 2, 3]), header: { metadata: {} } }

/** The provider without the fence. */
class S3Raw extends Context.Service<S3Raw, S3Interface>()("find3r/test/S3Raw") {}
const world = Layer.effectDiscard(
  Effect.flatMap(S3Memory, (memory) =>
    memory.seed(
      endpoint,
      bucket,
      outside.map((key) => ({ key }))
    )
  )
).pipe(Layer.provideMerge(Layer.effect(S3Raw, S3)), Layer.provideMerge(S3MemoryLayer))
const listed = (memory: S3MemoryInterface) =>
  Effect.map(memory.openUpload(endpoint), (found) => found.filter(({ key }) => key.startsWith(prefix)))
/** Closed until `open` is called, over a provider that `listUpload` may let down. */
const closedWith = (listUpload: (memory: S3MemoryInterface) => ReturnType<FenceOption["listUpload"]> = listed) =>
  Layer.unwrap(
    Effect.map(S3Memory, (memory) =>
      FenceFrom({
        prefix,
        bucket: new Map([[endpoint, bucket]]),
        listUpload: () => listUpload(memory),
        settle: "5 seconds"
      })
    )
  ).pipe(Layer.provideMerge(world))
const layer = Layer.effectDiscard(Effect.flatMap(Fence, (fence) => fence.open(connection))).pipe(
  Layer.provideMerge(closedWith())
)

/** A sweep that has to wait for late requests. */
const swept = (fence: FenceInterface) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(fence.sweep(connection), { startImmediately: true })
    yield* TestClock.adjust("1 minute")
    return yield* Fiber.join(fiber)
  })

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
    const before = (yield* memory.call).length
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
    expect(yield* memory.call).toHaveLength(before)
  }).pipe(Effect.provide(layer))
)

it.effect("removes a write whose answer was lost", () =>
  Effect.gen(function* () {
    const [fence, memory, s3] = [yield* Fence, yield* S3Memory, yield* S3]
    yield* memory.fail({ after: 0, count: 1, operation: ["putObject"], applied: true })
    yield* Effect.flip(s3.putObject(connection, { ...at("lost"), ...content }))
    expect(yield* memory.key(endpoint, bucket)).toContain(real("lost").key)
    expect(yield* swept(fence)).toEqual([])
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
    expect(yield* swept(fence)).toEqual(["object foreign", "upload part"])
    expect(Option.isSome(yield* memory.object(endpoint, real("foreign")))).toBe(true)
    expect(upload.key).toBe("part")
  }).pipe(Effect.provide(layer))
)

it.effect("removes what another client wrote through it", () =>
  Effect.gen(function* () {
    const [fence, memory] = [yield* Fence, yield* S3Memory]
    yield* fence.write(connection, at("other").key, memory.seed(endpoint, bucket, [{ key: real("other").key }]))
    expect(yield* fence.sweep(connection)).toEqual([])
    expect(yield* memory.key(endpoint, bucket)).toEqual([...outside].sort())
  }).pipe(Effect.provide(layer))
)

it.effect("still deletes when the key may not list", () =>
  Effect.gen(function* () {
    const [fence, memory, s3] = [yield* Fence, yield* S3Memory, yield* S3]
    yield* s3.putObject(connection, { ...at("mine"), ...content })
    yield* memory.configure(endpoint, { denied: ["listObject"] })
    expect(yield* swept(fence)).toEqual(["perhaps objects, because they cannot be listed"])
    expect(yield* memory.key(endpoint, bucket)).toEqual([...outside].sort())
  }).pipe(Effect.provide(layer))
)

it.effect("aborts an upload whose id never arrived", () =>
  Effect.gen(function* () {
    const [fence, memory, s3] = [yield* Fence, yield* S3Memory, yield* S3]
    yield* memory.fail({ after: 0, count: 1, operation: ["createUpload"], applied: true })
    yield* Effect.flip(s3.createUpload(connection, { ...at("lost"), header: content.header }))
    expect(yield* memory.openUpload(endpoint)).toHaveLength(1)
    expect(yield* swept(fence)).toEqual([])
    expect(yield* memory.openUpload(endpoint)).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("looks again for a request that arrives late", () =>
  Effect.gen(function* () {
    const [fence, memory, s3] = [yield* Fence, yield* S3Memory, yield* S3]
    yield* memory.fail({ after: 0, count: 1, operation: ["putObject"], reason: ProviderReason.TIMEOUT })
    yield* Effect.flip(s3.putObject(connection, { ...at("late"), ...content }))
    const fiber = yield* Effect.forkChild(fence.sweep(connection), { startImmediately: true })
    yield* TestClock.adjust("1 second")
    yield* memory.seed(endpoint, bucket, [{ key: real("late").key }])
    yield* TestClock.adjust("1 minute")
    expect(yield* Fiber.join(fiber)).toEqual([])
    expect(yield* memory.key(endpoint, bucket)).toEqual([...outside].sort())
  }).pipe(Effect.provide(layer))
)

it.effect("keeps an object that somebody else has where an upload or a refused write of ours was going", () =>
  Effect.gen(function* () {
    const [fence, memory, s3] = [yield* Fence, yield* S3Memory, yield* S3]
    yield* memory.seed(endpoint, bucket, [{ key: real("part").key }, { key: real("put").key }])
    yield* s3.createUpload(connection, { ...at("part"), header: content.header })
    yield* Effect.flip(s3.putObject(connection, { ...at("put"), ...content, ifNoneMatch: true }))
    expect(yield* fence.sweep(connection)).toEqual(["object part", "object put"])
    expect(yield* memory.openUpload(endpoint)).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("writes nothing before it is open, after a sweep, or over what was there", () =>
  Effect.gen(function* () {
    const [fence, memory, s3] = [yield* Fence, yield* S3Memory, yield* S3]
    const put = (key: string) => Effect.flip(s3.putObject(connection, { ...at(key), ...content }))
    yield* memory.seed(endpoint, bucket, [{ key: real("old").key }])
    expect((yield* put("new")).detail).toContain("not open")
    const upload = { ...real("old"), header: content.header }
    const old = yield* (yield* S3Raw).createUpload(connection, upload)
    expect(yield* fence.open(connection)).toEqual(["object old", "upload old"])
    expect((yield* put("old")).detail).toContain("there before")
    expect((yield* Effect.flip(s3.abortUpload(connection, { ...at("old"), uploadId: old.uploadId }))).detail).toContain(
      "there before"
    )
    expect(yield* fence.sweep(connection)).toEqual([])
    expect((yield* put("new")).detail).toContain("not open")
    expect(yield* memory.openUpload(endpoint)).toEqual([old])
    expect(yield* memory.key(endpoint, bucket)).toEqual([...outside, real("old").key].sort())
  }).pipe(Effect.provide(closedWith()))
)

it.effect("does not open, and calls no sweep clean, when uploads cannot be listed", () =>
  Effect.gen(function* () {
    let denied = true
    const list = (memory: S3MemoryInterface) =>
      Effect.suspend(() => (denied ? Effect.fail(new FenceError({ message: "403" })) : listed(memory)))
    yield* Effect.gen(function* () {
      const [fence, memory, s3] = [yield* Fence, yield* S3Memory, yield* S3]
      const patient = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(effect, { startImmediately: true })
          yield* TestClock.adjust("1 minute")
          return yield* Fiber.join(fiber)
        })
      expect((yield* patient(Effect.flip(fence.open(connection)))).message).toContain("Nothing was written")
      denied = false
      yield* fence.open(connection)
      yield* s3.createUpload(connection, { ...at("part"), header: content.header })
      denied = true
      expect(yield* patient(fence.sweep(connection))).toEqual(["perhaps open uploads, because they cannot be listed"])
      // The one whose id is known goes all the same.
      expect(yield* memory.openUpload(endpoint)).toEqual([])
    }).pipe(Effect.provide(closedWith(list)))
  })
)

it.effect("lets a write that began come to its end, but waits for a silent one only a minute", () =>
  Effect.gen(function* () {
    const [fence, memory] = [yield* Fence, yield* S3Memory]
    const gate = yield* Deferred.make<void>()
    const seed = Effect.andThen(Deferred.await(gate), memory.seed(endpoint, bucket, [{ key: real("slow").key }]))
    const writer = yield* Effect.forkChild(fence.write(connection, at("slow").key, seed), { startImmediately: true })
    const stop = yield* Effect.forkChild(Fiber.interrupt(writer), { startImmediately: true })
    yield* Deferred.succeed(gate, undefined)
    yield* Fiber.join(stop)
    expect(yield* memory.key(endpoint, bucket)).toContain(real("slow").key)

    const silent = yield* Effect.forkChild(Effect.flip(fence.write(connection, at("silent").key, Effect.never)), {
      startImmediately: true
    })
    yield* TestClock.adjust("61 seconds")
    expect((yield* Fiber.join(silent)).reason).toBe(ProviderReason.TIMEOUT)
    expect(yield* swept(fence)).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("reads pages of open uploads, and trusts nothing else", () =>
  Effect.gen(function* () {
    const page = (body: string) => `<ListMultipartUploadsResult xmlns="a">${body}</ListMultipartUploadsResult>`
    const upload = "<Upload><Key>a+b%2F%E0%B8%81</Key><UploadId>x&amp;y</UploadId></Upload>"
    const more = "<IsTruncated>true</IsTruncated><NextKeyMarker>a+b</NextKeyMarker>"
    expect(yield* ReadOpenUpload(page("<IsTruncated>false</IsTruncated>"))).toEqual({ upload: [], next: undefined })
    expect(
      yield* ReadOpenUpload(
        page(`<EncodingType>url</EncodingType>${upload}${more}<NextUploadIdMarker>7</NextUploadIdMarker>`)
      )
    ).toEqual({ upload: [{ key: "a%20b/%E0%B8%81", uploadId: "x&y" }], next: { key: "a b", uploadId: "7" } })
    expect((yield* ReadOpenUpload(page(`${upload}${more}`))).next).toEqual({ key: "a+b", uploadId: "" })
    for (const wrong of ["", "<html/>", "<Error/>", page("<Upload/>"), page("<IsTruncated>true</IsTruncated>")]) {
      yield* Effect.flip(ReadOpenUpload(wrong))
    }
    // Nobody knows whether such a list is complete.
    for (const unclear of [
      "",
      "<IsTruncated/>",
      "<IsTruncated>unknown</IsTruncated>",
      "<IsTruncated>TRUE</IsTruncated>"
    ]) {
      const { detail } = yield* Effect.flip(ReadOpenUpload(page(`${unclear}${upload}`)))
      expect(detail).toContain("complete")
    }
  })
)
