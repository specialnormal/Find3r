import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Latch, Layer, Redacted } from "effect"
import { SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { ProviderReason, StateReason } from "@/shared/config/error.config"
import { HostName } from "@/shared/config/host.config"
import { PreviewBound, PreviewKind, PreviewLimit } from "@/shared/config/preview.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { BucketName, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { DiskMemory, DiskMemoryFrom } from "../adapter/disk.memory.adapter"
import { FileMemoryLayer } from "../adapter/file.memory.adapter"
import { S3Memory, type S3Seed } from "../adapter/s3.memory.adapter"
import { CacheLimit } from "../config/cache.config"
import { CurrentTrafficMeter } from "../entity/report.entity"
import { CacheMemoryRepositoryLayer } from "../repository/cache.memory.repository"
import { GiftAbsentLayer, GiftFrom } from "../repository/gift.repository"
import { ObjectMemoryLayer } from "../repository/object.memory.repository"
import { PathAbsentLayer, PathLayer, PathRepository } from "../repository/path.repository"
import { RemoteMemoryFrom } from "../repository/remote.memory.repository"
import { PreviewKindOf } from "./media.usecase"
import { PreviewUsecase, PreviewUsecaseFrom, PreviewUsecaseLayer } from "./preview.usecase"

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
const baseOn = (host: HostName) =>
  Layer.mergeAll(
    RemoteMemoryFrom({ remote: [{ setting, credential }] }),
    ObjectMemoryLayer,
    DiskMemoryFrom(host),
    CacheMemoryRepositoryLayer
  )
const pathOn = (directory: string) =>
  Layer.mergeAll(PathLayer, GiftFrom(directory).pipe(Layer.provide([FileMemoryLayer, SecureRandom.layerWebCrypto])))
const base = baseOn(HostName.POSIX)
const pathLayer = pathOn("/data")
const layer = PreviewUsecaseLayer.pipe(Layer.provide(pathLayer), Layer.provideMerge(base))
const windowsLayer = PreviewUsecaseLayer.pipe(
  Layer.provide(pathOn("C:\\data")),
  Layer.provideMerge(baseOn(HostName.WINDOWS))
)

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
const fetch = Effect.fnUntraced(function* (key: string, bound: PreviewBound = PreviewBound.NONE) {
  const preview = yield* PreviewUsecase
  if (bound === PreviewBound.NONE) return yield* preview.fetch({ ...ref(key), bound })
  const { version } = yield* preview.describe(ref(key))
  return yield* preview.fetch({ ...ref(key), bound, version })
})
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

it.effect("lets the gallery load only small images and texts by itself", () =>
  Effect.gen(function* () {
    const { AUTOMATIC_IMAGE_BYTE: image, AUTOMATIC_TEXT_BYTE: text } = PreviewLimit
    for (const [key, size, encoding, automatic] of [
      ["a.png", image, undefined, true],
      ["b.png", image + 1, undefined, false],
      ["empty.txt", 0, undefined, true],
      ["long.txt", 1e9, undefined, true],
      // What a small compressed text unpacks to is not known.
      ["zipped.txt", text, "gzip", false],
      // The name of an upload method and no compression.
      ["signed.txt", 1e9, "aws-chunked", true],
      ["a.pdf", 5, undefined, false],
      ["a.mp4", 5, undefined, false],
      ["a.svg", 5, undefined, false]
    ] as const) {
      yield* seed(key, size, undefined, encoding)
      expect([key, (yield* describe(key)).automatic]).toEqual([key, automatic])
    }
  }).pipe(Effect.provide(layer))
)

/** Another start of Find3r, whose temporary copies are gone. */
const again = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provide(effect, Layer.fresh(PreviewUsecaseLayer.pipe(Layer.provide(pathLayer))))

it.effect("shows again what it showed before a restart without reading it, unless it changed", () =>
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    const look = (key: string, bound: PreviewBound = PreviewBound.LOOK) =>
      again(Effect.flatMap(fetch(key, bound), ({ path }) => disk.byte(path)))
    yield* seed("a.png", 50)
    yield* seed("long.txt", PreviewLimit.TEXT_BYTE + 1)
    yield* seed("big.png", CacheLimit.PREVIEW + 1)
    const first = yield* look("a.png")
    expect(yield* reads).toBe(1)
    expect(yield* look("a.png")).toEqual(first)
    expect(yield* reads).toBe(1)
    // The start of a text is another preview than more of it.
    expect(yield* look("long.txt", PreviewBound.GALLERY)).toHaveLength(PreviewLimit.AUTOMATIC_TEXT_BYTE)
    expect(yield* look("long.txt")).toHaveLength(PreviewLimit.TEXT_BYTE)
    expect(yield* look("long.txt")).toHaveLength(PreviewLimit.TEXT_BYTE)
    expect(yield* reads).toBe(3)
    // Whoever opens it in an app gets what the provider has.
    yield* look("a.png", PreviewBound.NONE)
    expect(yield* reads).toBe(4)
    yield* Effect.andThen(look("big.png"), look("big.png"))
    expect(yield* reads).toBe(6)
    yield* seed("a.png", 51)
    expect(yield* look("a.png")).toHaveLength(51)
    expect(yield* reads).toBe(7)
  }).pipe(Effect.provide(base))
)

it.effect("reads no byte more than the bound, also from a server that ignores ranges", () =>
  Effect.gen(function* () {
    const [disk, memory] = [yield* DiskMemory, yield* S3Memory]
    yield* seed("long.txt", 5_000_000)
    yield* seed("big.png", PreviewLimit.AUTOMATIC_IMAGE_BYTE + 1)
    yield* seed("a.zip", 5)
    for (const rangeIgnored of [false, true]) {
      yield* memory.configure(endpoint, { rangeIgnored })
      yield* seed("long.txt", 5_000_000 + Number(rangeIgnored))
      const gallery = yield* fetch("long.txt", PreviewBound.GALLERY)
      expect(yield* disk.byte(gallery.path)).toHaveLength(PreviewLimit.AUTOMATIC_TEXT_BYTE)
      expect(gallery.preview.previewSize).toBe(PreviewLimit.AUTOMATIC_TEXT_BYTE)
      const look = yield* fetch("long.txt", PreviewBound.LOOK)
      expect(yield* disk.byte(look.path)).toHaveLength(PreviewLimit.TEXT_BYTE)
      expect(look.preview).toMatchObject({ previewSize: PreviewLimit.TEXT_BYTE })
    }
    const before = yield* reads
    for (const [key, bound] of [
      ["big.png", PreviewBound.GALLERY],
      ["a.zip", PreviewBound.GALLERY],
      ["a.zip", PreviewBound.LOOK]
    ] as const) {
      expect(yield* Effect.flip(fetch(key, bound))).toMatchObject({ reason: ProviderReason.TOO_LARGE })
    }
    expect(yield* reads).toBe(before)
    expect(yield* disk.byte((yield* fetch("big.png", PreviewBound.LOOK)).path)).toHaveLength(
      PreviewLimit.AUTOMATIC_IMAGE_BYTE + 1
    )
  }).pipe(Effect.provide(layer))
)

it.effect("copies nothing of an object that is not the one that was shown", () =>
  Effect.gen(function* () {
    const preview = yield* PreviewUsecase
    yield* seed("a.bin", 12, "text/plain")
    const { version } = yield* describe("a.bin")
    const look = { ...ref("a.bin"), bound: PreviewBound.LOOK }
    expect(yield* Effect.flip(preview.fetch(look))).toMatchObject({ _tag: "ObjectChanged" })
    // A long video in its place, and then the same bytes with another type, which keep their ETag.
    for (const size of [5_000_000, 12]) {
      yield* seed("a.bin", size, "video/mp4")
      expect(yield* Effect.flip(preview.fetch({ ...look, version }))).toMatchObject({ _tag: "ObjectChanged" })
    }
    expect(yield* reads).toBe(0)
    yield* fetch("a.bin", PreviewBound.LOOK)
    expect(yield* reads).toBe(1)
    // Replaced after it was looked at and before it was read.
    const memory = yield* S3Memory
    yield* seed("b.bin", 12, "text/plain")
    const other = yield* describe("b.bin")
    yield* memory.before(
      "getObject",
      memory.seed(endpoint, bucket, [
        { key: ObjectKey.make("b.bin"), size: 5_000_000, header: { metadata: {}, contentType: "video/mp4" } }
      ])
    )
    expect(
      yield* Effect.flip(preview.fetch({ ...ref("b.bin"), bound: PreviewBound.LOOK, version: other.version }))
    ).toMatchObject({ _tag: "ObjectChanged" })
  }).pipe(Effect.provide(layer))
)

it.effect("never gives another app a cut copy, whatever was looked at before", () =>
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    yield* seed("long.txt", 1_000_000)
    const order = [PreviewBound.GALLERY, PreviewBound.NONE, PreviewBound.LOOK, PreviewBound.GALLERY, PreviewBound.NONE]
    const path: string[] = []
    for (const bound of order) {
      const copy = yield* fetch("long.txt", bound)
      path.push(copy.path)
      expect(copy.path).toMatch(/\/long\.txt$/)
      if (bound === PreviewBound.NONE) expect(yield* disk.byte(copy.path)).toHaveLength(1_000_000)
    }
    // Copies for previews are reused, and another app gets a new file each time.
    expect(new Set(path).size).toBe(4)
    expect(yield* reads).toBe(4)
    // What fits is the whole object, so one copy serves both previews. Another app never gets that one.
    yield* seed("short.txt", 5)
    const short = yield* Effect.forEach([PreviewBound.GALLERY, PreviewBound.LOOK, PreviewBound.NONE], (bound) =>
      fetch("short.txt", bound)
    )
    const [gallery, look, given] = short.map((copy) => copy.path)
    expect(look).toBe(gallery)
    expect(given).not.toBe(gallery)
    expect(yield* reads).toBe(6)
  }).pipe(Effect.provide(layer))
)

it.effect("holds no more copies than it may, and never drops one that somebody may be reading", () =>
  Effect.gen(function* () {
    const [disk, memory] = [yield* DiskMemory, yield* S3Memory]
    const name = Array.from({ length: 9 }, (_, index) => `${index}.png`)
    const left = Effect.map(disk.path, (path) => path.map((one) => one.slice(-5)).sort())
    for (const key of [...name, "given.png", "huge.png", "slow.png"]) yield* seed(key, 10)
    yield* seed("huge.png", 1_000)

    yield* fetch("given.png")
    // While this one is on its way, all others come and go.
    const [arrived, wait] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    yield* memory.before("getObject", Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(wait)))
    const slow = yield* Effect.forkChild(fetch("slow.png", PreviewBound.GALLERY))
    yield* Deferred.await(arrived)
    for (const key of name.slice(0, 5)) yield* fetch(key, PreviewBound.GALLERY)
    expect(yield* left).toEqual(["0.png", "1.png", "2.png", "3.png", "4.png", "n.png"])
    yield* Deferred.succeed(wait, undefined)
    const { path } = yield* Fiber.join(slow)
    expect(yield* disk.byte(path)).toHaveLength(10)
    // The oldest went, and the one shown again is not the oldest any more.
    const before = yield* reads
    yield* fetch("1.png", PreviewBound.LOOK)
    expect(yield* reads).toBe(before)
    yield* fetch("5.png", PreviewBound.GALLERY)
    expect(yield* left).toEqual(["1.png", "3.png", "4.png", "5.png", "n.png", "w.png"])
    // One that is larger than everything it may hold still stays with the last few.
    const huge = yield* fetch("huge.png", PreviewBound.LOOK)
    expect(yield* left).toEqual(["5.png", "e.png", "n.png"])
    expect(yield* disk.byte(huge.path)).toHaveLength(1_000)
    // A dropped one is read again.
    yield* fetch("0.png", PreviewBound.GALLERY)
    expect(yield* left).toEqual(["0.png", "e.png", "n.png"])
    // What another app was given stays.
    yield* fetch("0.png")
    for (const key of name.slice(5)) yield* fetch(key, PreviewBound.GALLERY)
    expect(yield* left).toContain("0.png")
  }).pipe(
    Effect.provide(PreviewUsecaseFrom({ byte: 50, count: 2 }).pipe(Layer.provide(pathLayer), Layer.provideMerge(base)))
  )
)

it.effect("reuses a copy only of the very version that is described, and only if its ETag proves the bytes", () =>
  Effect.gen(function* () {
    const [disk, memory] = [yield* DiskMemory, yield* S3Memory]
    const put = (value: string, second: number, etag: string) => {
      const object = { key: ObjectKey.make("a.txt"), byte: new TextEncoder().encode(value), etag }
      return memory.seed(endpoint, bucket, [{ ...object, modifiedEpoch: second * 1_000 }])
    }
    const show = Effect.fnUntraced(function* (bound: PreviewBound) {
      const { path } = yield* fetch("a.txt", bound)
      return new TextDecoder().decode(yield* disk.byte(path))
    })
    for (const bound of [PreviewBound.GALLERY, PreviewBound.NONE]) {
      // Another version by its time alone.
      yield* put("hello", 1, '"same"')
      expect(yield* show(bound)).toBe("hello")
      yield* put("other", 2, '"same"')
      expect(yield* show(bound)).toBe("other")
      // Such an ETag may stay the same within the second, and then no version tells the two apart.
      for (const etag of ['W/"same"', '""']) {
        yield* put("hello", 3, etag)
        expect(yield* show(bound)).toBe("hello")
        yield* put("other", 3, etag)
        expect(yield* show(bound), etag).toBe("other")
      }
    }
  }).pipe(Effect.provide(layer))
)

it.effect("shows an object whose ETag is weak, also from a server that never matches such a one", () =>
  Effect.gen(function* () {
    const [disk, memory] = [yield* DiskMemory, yield* S3Memory]
    yield* memory.configure(endpoint, { strongMatch: true })
    const put = (value: string, second: number) => {
      const object = { key: ObjectKey.make("a.txt"), byte: new TextEncoder().encode(value), etag: 'W/"same"' }
      return memory.seed(endpoint, bucket, [{ ...object, modifiedEpoch: second * 1_000 }])
    }
    const text = (path: string) => Effect.map(disk.byte(path), (byte) => new TextDecoder().decode(byte))
    yield* put("hello", 1)
    for (const bound of Object.values(PreviewBound)) {
      expect(yield* text((yield* fetch("a.txt", bound)).path), bound).toBe("hello")
      // Nothing was asked of the server, so the answer itself has to be looked at.
      yield* memory.before("getObject", put("other one", 2))
      if (bound === PreviewBound.NONE) expect(yield* text((yield* fetch("a.txt")).path)).toBe("other one")
      else expect(yield* Effect.flip(fetch("a.txt", bound))).toMatchObject({ _tag: "ObjectChanged" })
      yield* put("hello", 1)
    }
  }).pipe(Effect.provide(layer))
)

it.effect("shows nothing whose type or encoding is another one than the look before the read said", () =>
  Effect.gen(function* () {
    const memory = yield* S3Memory
    const text = { contentType: "text/plain" }
    const put = (header: { readonly contentType: string; readonly contentEncoding?: string }) => {
      const object = { key: ObjectKey.make("a.txt"), size: 5, etag: 'W/"same"', modifiedEpoch: 1_000 }
      return memory.seed(endpoint, bucket, [{ ...object, header: { ...header, metadata: {} } }])
    }
    // Written within one second, as long as before and with the same weak ETag, so no version tells them apart.
    const change: ReadonlyArray<{ readonly contentType: string; readonly contentEncoding?: string }> = [
      { contentType: "image/png" },
      { contentType: "application/zip" },
      { ...text, contentEncoding: "gzip" },
      { ...text, contentEncoding: "gzip, br" },
      { ...text, contentEncoding: "aws-chunked,x-secret" }
    ]
    for (const other of change) {
      for (const bound of [PreviewBound.LOOK, PreviewBound.GALLERY]) {
        yield* put(text)
        yield* memory.before("getObject", put(other))
        const error = yield* Effect.flip(fetch("a.txt", bound))
        // The second look saw the new one, which may no longer be what the client was shown.
        expect(error, `${bound} ${JSON.stringify(other)}`).toMatchObject({ _tag: "ObjectChanged" })
      }
      yield* put(text)
      yield* memory.before("getObject", put(other))
      expect((yield* fetch("a.txt")).preview.kind).toBe(
        // Nobody can show what was encoded twice or in an unknown way.
        /,/.test(other.contentEncoding ?? "")
          ? PreviewKind.NONE
          : (PreviewKindOf(other.contentType) ?? PreviewKind.NONE)
      )
    }
    // Only what it means counts, not how it is written.
    yield* put(text)
    yield* memory.before(
      "getObject",
      put({ contentType: "Text/Plain; charset=utf-8", contentEncoding: "AWS-chunked, identity" })
    )
    expect((yield* fetch("a.txt", PreviewBound.LOOK)).preview.kind).toBe(PreviewKind.TEXT)
  }).pipe(Effect.provide(layer))
)

it.effect("never deletes a copy that was shown again while the disk was busy with others", () =>
  Effect.gen(function* () {
    const gate = yield* Latch.make(true)
    const slow = Layer.effect(
      PathRepository,
      Effect.map(PathRepository, (path) => {
        // Runs before the folder is deleted, which is where a real disk takes its time.
        const temporary = Effect.tap(path.temporary, () => Effect.addFinalizer(() => gate.await))
        return PathRepository.of({ ...path, temporary })
      })
    ).pipe(Layer.provide(PathLayer))
    yield* Effect.gen(function* () {
      const disk = yield* DiskMemory
      for (const key of ["a.png", "b.png", "c.png"]) {
        yield* seed(key, 10)
        yield* fetch(key, PreviewBound.LOOK)
      }
      yield* seed("huge.png", 1_000)
      yield* gate.close
      // It makes room by dropping the two oldest, and the disk is slow with the first of them.
      const huge = yield* Effect.forkChild(fetch("huge.png", PreviewBound.LOOK))
      yield* TestClock.adjust("1 second")
      const again = yield* Effect.forkChild(fetch("a.png", PreviewBound.LOOK))
      yield* TestClock.adjust("1 second")
      const early = [huge.pollUnsafe(), again.pollUnsafe()].map((exit) => exit !== undefined)
      yield* gate.open
      const shown = [yield* Fiber.join(huge), yield* Fiber.join(again)].map(({ path }) => path)
      yield* TestClock.adjust("1 second")
      expect(yield* disk.path).toEqual(shown.toSorted())
      // Nobody waits for what is only deleted.
      expect(early).toEqual([true, true])
    }).pipe(Effect.provide(PreviewUsecaseFrom({ byte: 50, count: 2 }).pipe(Layer.provide([slow, pathLayer]))))
  }).pipe(Effect.provide(base))
)

it.effect("leaves a file alone once another app was given it", () =>
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    const text = (path: string) => Effect.map(disk.byte(path), (byte) => new TextDecoder().decode(byte))
    const upload = (value: string) =>
      Effect.flatMap(S3Memory, (memory) =>
        memory.seed(endpoint, bucket, [{ key: ObjectKey.make("a.txt"), byte: new TextEncoder().encode(value) }])
      )
    yield* upload("hello")
    // Whether a preview or the other app comes first.
    const early = yield* fetch("a.txt", PreviewBound.GALLERY)
    const first = yield* fetch("a.txt")
    // Nobody may write it, but some apps put another file in its place, here at the same time and as long.
    expect(yield* disk.locked).toEqual([first.path])
    yield* disk.plant(first.path, new TextEncoder().encode("edits"))
    for (const bound of [PreviewBound.GALLERY, PreviewBound.LOOK]) {
      const shown = yield* fetch("a.txt", bound)
      expect([shown.path, yield* text(shown.path)]).toEqual([early.path, "hello"])
    }
    // Opened again it is the object, and the edited file is still there, as it is after a change at the provider.
    const second = yield* fetch("a.txt")
    expect([second.path === first.path, yield* text(second.path)]).toEqual([false, "hello"])
    yield* upload("other")
    for (const bound of Object.values(PreviewBound)) {
      expect(yield* text((yield* fetch("a.txt", bound)).path)).toBe("other")
    }
    expect([yield* text(first.path), yield* text(second.path)]).toEqual(["edits", "hello"])
  }).pipe(Effect.provide(layer))
)

it.effect("keeps an edited file when the program ends, and deletes every other copy", () =>
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    yield* Effect.gen(function* () {
      for (const key of ["a.txt", "b.txt", "c.txt"]) yield* seed(key, 5)
      yield* fetch("c.txt", PreviewBound.LOOK)
      yield* fetch("b.txt")
      const { path } = yield* fetch("a.txt")
      yield* TestClock.adjust("1 second")
      yield* disk.plant(path, new TextEncoder().encode("edits"))
    }).pipe(Effect.provide(PreviewUsecaseLayer.pipe(Layer.provide(pathLayer))))
    expect(yield* disk.path).toEqual(["/data/kept/a.txt"])
    expect(yield* disk.byte("/data/kept/a.txt")).toEqual(new TextEncoder().encode("edits"))
  }).pipe(Effect.provide(base))
)

it.effect("gives no file that would fill the disk, and keeps those it gave", () =>
  Effect.gen(function* () {
    const [disk, memory] = [yield* DiskMemory, yield* S3Memory]
    yield* seed("a.txt", 5)
    yield* seed("b.txt", 5)
    yield* disk.limit(PreviewLimit.RESERVE_BYTE + 5)
    const first = yield* fetch("a.txt")
    yield* disk.limit(PreviewLimit.RESERVE_BYTE + 4)
    expect(yield* Effect.flip(fetch("b.txt"))).toMatchObject({
      _tag: "StateError",
      reason: StateReason.FULL,
      detail: expect.stringContaining("“b.txt” was not opened, because less than 1 GB would stay free")
    })
    // Nothing was asked for, and the file from before is still there.
    expect([yield* reads, yield* disk.path]).toEqual([1, [first.path]])

    // One that is still arriving needs its room too.
    yield* disk.limit(PreviewLimit.RESERVE_BYTE + 9)
    const [arrived, wait] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    yield* memory.before("getObject", Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(wait)))
    const slow = yield* Effect.forkChild(fetch("a.txt"))
    yield* Deferred.await(arrived)
    expect(yield* Effect.flip(fetch("b.txt"))).toMatchObject({ reason: StateReason.FULL })
    yield* Deferred.succeed(wait, undefined)
    yield* Fiber.join(slow)
    expect(yield* disk.byte((yield* fetch("b.txt")).path)).toHaveLength(5)
  }).pipe(Effect.provide(layer))
)

it.effect("leaves nothing behind when a file for another app does not arrive", () =>
  Effect.gen(function* () {
    const [disk, memory] = [yield* DiskMemory, yield* S3Memory]
    yield* seed("a.txt", 5)
    yield* memory.fail({ after: 1 })
    expect(yield* Effect.flip(fetch("a.txt"))).toMatchObject({ _tag: "ProviderError" })
    expect(yield* disk.path).toEqual([])
    yield* memory.heal
    expect(yield* disk.byte((yield* fetch("a.txt")).path)).toHaveLength(5)
  }).pipe(Effect.provide(layer))
)

it.effect("downloads once and again only after a change, under a safe name", () =>
  Effect.gen(function* () {
    yield* seed("x/a%5Cb.png", 5)
    const disk = yield* DiskMemory
    const show = (key: string) => fetch(key, PreviewBound.LOOK)
    const [first, second] = yield* Effect.all([show("x/a%5Cb.png"), show("x/a%5Cb.png")], { concurrency: 2 })
    expect(second).toEqual(first)
    expect(first.path).toMatch(/\/a_b\.png$/)
    expect(yield* disk.byte(first.path)).toEqual(new Uint8Array(5))
    expect(yield* reads).toBe(1)
    yield* seed("x/a%5Cb.png", 6)
    expect((yield* show("x/a%5Cb.png")).path).toBe(first.path)
    expect(yield* disk.byte(first.path)).toHaveLength(6)
    // Somebody cut the copy short.
    yield* disk.plant(first.path, new Uint8Array(1))
    yield* show("x/a%5Cb.png")
    expect(yield* disk.byte(first.path)).toHaveLength(6)
    yield* seed("y/a%5Cb.png", 1)
    expect((yield* show("y/a%5Cb.png")).path).not.toBe(first.path)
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
    }).pipe(Effect.provide(PreviewUsecaseLayer.pipe(Layer.provide(pathLayer))))
    expect(yield* disk.path).toEqual([])
  }).pipe(Effect.provide(base))
)

it.effect("a server without a disk of its own says so", () =>
  Effect.gen(function* () {
    yield* seed("a.txt", 5)
    expect(yield* Effect.flip(fetch("a.txt"))).toMatchObject({ _tag: "StateError" })
  }).pipe(
    Effect.provide(
      PreviewUsecaseLayer.pipe(Layer.provide([PathAbsentLayer, GiftAbsentLayer]), Layer.provideMerge(base))
    )
  )
)

it.effect("gives copies on Windows a name it can hold and a path it can open", () =>
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    for (const [key, name] of [
      ["2026/10%3A00.txt", "10_00.txt"],
      ["con.txt", "_con.txt"]
    ] as const) {
      yield* seed(key, 5, "text/plain")
      const gift = yield* fetch(key)
      expect(gift.path.replace(/[0-9a-f-]{36}/, "id")).toBe(`C:\\data\\open\\id\\${name}`)
      const shown = yield* fetch(key, PreviewBound.LOOK)
      expect(shown.path).toMatch(/^C:\\[^/]+$/)
      expect(shown.path.endsWith(`\\${name}`)).toBe(true)
      for (const { path } of [gift, shown]) expect(yield* disk.byte(path)).toHaveLength(5)
    }
  }).pipe(Effect.scoped, Effect.provide(windowsLayer))
)

it.effect("counts what it gives away whole as a download, and nothing that it only shows", () => {
  const heard: string[] = []
  return Effect.gen(function* () {
    yield* seed("a.txt", 12)
    yield* fetch("a.txt", PreviewBound.LOOK)
    expect(heard).toEqual([])
    yield* fetch("a.txt")
    expect(heard).toEqual(["download 12"])
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(CurrentTrafficMeter, {
      request: () => {},
      file: (direction, size) => void heard.push(`${direction} ${size}`)
    })
  )
})
