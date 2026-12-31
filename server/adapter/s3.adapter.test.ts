import { expect, it } from "@effect/vitest"
import {
  Clock,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  Redacted,
  Ref,
  Stream,
  Tracer,
  type Scope
} from "effect"
import { Digest, Mac, SecureRandom } from "effect/crypto"
import { HttpClient, HttpClientError, HttpClientResponse, type HttpClientRequest } from "effect/http"
import { TestClock } from "effect/testing"

import { ProviderReason } from "@/shared/config/error.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { BucketName, KeyPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import type { Connection } from "../entity/connection.entity"
import { CurrentTrafficMeter } from "../entity/report.entity"
import { S3, S3Layer, type S3Error } from "./s3.adapter"
import { MetadataForm, S3Memory, S3MemoryLayer } from "./s3.memory.adapter"
import { S3Suite } from "./s3.suite.adapter"
import { WireMemoryLayer } from "./wire.memory.adapter"

const endpoint = "https://one.test"
const bucket = BucketName.make("photo")
const credential = {
  accessKeyId: Redacted.make("AKIDEXAMPLE"),
  secretAccessKey: Redacted.make("very-secret"),
  sessionToken: Redacted.make("very-token")
}
const connection: Connection = {
  remoteId: RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"),
  provider: Provider.CUSTOM,
  endpoint,
  region: "us-east-1",
  addressing: Addressing.PATH,
  credential
}
const crypto = Layer.merge(Digest.layerWebCrypto, Mac.layerWebCrypto).pipe(Layer.provide(SecureRandom.layerWebCrypto))
const a = { bucket, key: ObjectKey.make("a") }
const b = { bucket, key: ObjectKey.make("b") }
const upload = { ...b, uploadId: "u/1+" }
const range = { start: 0, end: 9 }
const plain = { metadata: {} }

// The suite, through the real protocol and signatures.
const wire = WireMemoryLayer(credential).pipe(Layer.provideMerge(S3MemoryLayer), Layer.provide(crypto))
const seeded = Layer.effectDiscard(Effect.flatMap(S3Memory, (memory) => memory.seed(endpoint, bucket, []))).pipe(
  Layer.provideMerge(S3Layer.pipe(Layer.provide(crypto), Layer.provideMerge(wire)))
)
S3Suite("rest", { layer: seeded, connection, bucket })

/** Not cryptography: answers at once, so that `TestClock` alone decides when a deadline passes. */
const instant = Layer.merge(
  Layer.succeed(Digest.Digest, {
    digest: (_, data) => Effect.succeed(data.slice(0, 32)),
    digestHex: () => Effect.succeed("0")
  }),
  Layer.succeed(Mac.Mac, {
    generateKey: (algorithm) => Mac.key(algorithm, new Uint8Array(1)),
    sign: (_, data) => Effect.succeed(data.slice(0, 32)),
    verify: () => Effect.succeed(true)
  })
)

type Reply = Response | Error | "hang"

/** Answers in order and repeats the last answer. */
const scripted = (...reply: ReadonlyArray<() => Reply>) => {
  const sent: Array<{ readonly url: string; readonly request: HttpClientRequest.HttpClientRequest }> = []
  const client = HttpClient.make((request, url) => {
    const next = reply[Math.min(sent.length, reply.length - 1)]?.() ?? "hang"
    sent.push({ url: url.href, request })
    if (next === "hang") return Effect.never
    return next instanceof Error
      ? Effect.fail(
          new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause: next }) })
        )
      : Effect.succeed(HttpClientResponse.fromWeb(request, next))
  })
  const layer = S3Layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client)), Layer.provide(instant))
  return { sent, layer }
}
const text = (body: string, init?: ResponseInit) => () => new Response(body, init)
const failed = (code: string, status = 400, extra = "") =>
  text(`<Error><Code>${code}</Code><Message>very-secret AKIDEXAMPLE</Message>${extra}</Error>`, { status })
const empty =
  (status: number, headers: Record<string, string> = {}) =>
  () =>
    new Response(null, { status, headers })
const failure = <A, R>(effect: Effect.Effect<A, S3Error, R>) => Effect.flip(effect)
/** Lets every backoff and deadline pass, one second at a time. */
const patient = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect)
    for (let second = 0; second < 2_000 && !fiber.pollUnsafe(); second++) yield* TestClock.adjust("1 second")
    return yield* Fiber.join(fiber)
  })
const listing = { bucket, prefix: KeyPrefix.make(""), delimiter: false, limit: 5 }
const page = (body = "") => text(`<ListBucketResult><IsTruncated>false</IsTruncated>${body}</ListBucketResult>`)
const headHeader = { etag: '"e"', "content-length": "10", "last-modified": "Thu, 01 Jan 2026 00:00:00 GMT" }

it.effect("keeps odd keys identical from listing through read, copy and delete", () =>
  Effect.gen(function* () {
    const [s3, memory] = [yield* S3, yield* S3Memory]
    const key = ["a%2Bb", "c%20d", "%E0%B8%81", "%FF", "x//y", "/lead", "q%3F%23%26%3D%25", "dir/", "%27%28%29%2A"]
    yield* memory.seed(
      endpoint,
      bucket,
      key.map((wireKey) => ({ key: ObjectKey.make(wireKey), byte: new TextEncoder().encode(wireKey) }))
    )
    const found = (yield* s3.listObject(connection, { ...listing, limit: 1_000 })).object
    expect(new Set(found.map((item) => item.key))).toEqual(new Set(key))
    for (const item of found) {
      const { body } = yield* s3.getObject(connection, { bucket, key: item.key })
      expect(yield* Stream.mkString(Stream.decodeText(body))).toBe(item.key)
      const target = { bucket, key: ObjectKey.make(`copy/${item.key}`) }
      yield* s3.copyObject(connection, { source: { bucket, key: item.key }, target, sourceIfMatch: item.etag })
      yield* s3.deleteObject(connection, { bucket, key: item.key, ifMatch: item.etag })
    }
    expect(new Set(yield* memory.key(endpoint, bucket))).toEqual(new Set(key.map((wireKey) => `copy/${wireKey}`)))
  }).pipe(Effect.scoped, Effect.provide(seeded))
)

it.effect("carries readable metadata in both directions", () =>
  Effect.gen(function* () {
    const s3 = yield* S3
    const header = {
      contentType: "text/plain",
      contentEncoding: "gzip",
      contentDisposition: 'attachment; filename="ก.txt"',
      contentLanguage: "th",
      cacheControl: "no-store",
      metadata: { note: "สวัสดี" }
    }
    yield* s3.putObject(connection, { ...a, byte: new Uint8Array(3), header })
    expect((yield* s3.headObject(connection, a)).header).toEqual(header)
  }).pipe(Effect.provide(seeded))
)

it.effect("refuses keys that HTTP would rewrite, before sending anything", () => {
  const { layer, sent } = scripted(empty(200))
  return Effect.gen(function* () {
    const s3 = yield* S3
    const bad = { bucket, key: ObjectKey.make("x/../a") }
    yield* failure(s3.deleteObject(connection, bad))
    yield* failure(s3.copyObject(connection, { source: bad, target: a }))
    yield* failure(s3.copyPart(connection, { source: bad, target: upload, number: 1, range }))
    expect(sent).toEqual([])
  }).pipe(Effect.provide(layer))
})

it.effect("learns the region from the error once, signs again once and remembers it", () => {
  const malformed = failed("AuthorizationHeaderMalformed", 400, "<Region>eu-west-1</Region>")
  const { layer, sent } = scripted(malformed, page(), page(), malformed, malformed)
  return Effect.gen(function* () {
    const s3 = yield* S3
    const region = () =>
      sent.map(({ request }) => /\/([a-z0-9-]+)\/s3\//.exec(request.headers["authorization"] ?? "")?.[1])
    yield* s3.listObject(connection, listing)
    yield* s3.listObject(connection, listing)
    expect(region()).toEqual(["us-east-1", "eu-west-1", "eu-west-1"])
    // The region already failed, so the hint is no news.
    expect((yield* failure(s3.listObject(connection, listing))).reason).toBe(ProviderReason.WRONG_REGION)
    expect(sent).toHaveLength(4)
  }).pipe(Effect.provide(layer))
})

it.effect("stops after one new signature even when the provider names yet another region", () => {
  const hint = (region: string) => failed("AuthorizationHeaderMalformed", 400, `<Region>${region}</Region>`)
  const { layer, sent } = scripted(hint("eu-west-1"), hint("ap-south-1"))
  return Effect.gen(function* () {
    const s3 = yield* S3
    const error = yield* failure(s3.putObject(connection, { ...a, byte: new Uint8Array(1), header: plain }))
    expect([error.reason, sent.length]).toEqual([ProviderReason.WRONG_REGION, 2])
  }).pipe(Effect.provide(layer))
})

it.effect("asks for the location when a HEAD has no body to explain itself", () => {
  const located = text("<LocationConstraint>garage</LocationConstraint>")
  const { layer, sent } = scripted(empty(400), located, empty(200))
  return Effect.gen(function* () {
    const s3 = yield* S3
    expect(yield* s3.headBucket(connection, bucket)).toEqual({ region: "garage" })
    expect(sent.map(({ request, url }) => `${request.method} ${url}`)).toEqual([
      "HEAD https://one.test/photo",
      "GET https://one.test/photo?location=",
      "HEAD https://one.test/photo"
    ])
  }).pipe(Effect.provide(layer))
})

it.effect("reads the location from an error and from AWS's old names, and gives up without one", () =>
  Effect.gen(function* () {
    const region = (answer: () => Response) =>
      Effect.flatMap(S3, (s3) => s3.headBucket(connection, bucket)).pipe(
        Effect.provide(scripted(empty(400), answer, empty(200)).layer)
      )
    expect(yield* region(failed("AuthorizationHeaderMalformed", 400, "<Region>r1</Region>"))).toEqual({ region: "r1" })
    expect(yield* region(text("<LocationConstraint>EU</LocationConstraint>"))).toEqual({ region: "eu-west-1" })
    expect((yield* failure(region(text("<LocationConstraint/>")))).status).toBe(400)
    expect((yield* failure(region(text("garbage")))).status).toBe(400)
    expect((yield* failure(region(failed("AccessDenied", 403)))).status).toBe(400)
  })
)

it.effect("never follows a redirect, but moves to the learned region on AWS hosts", () => {
  const evil = { location: "https://evil.test/", "x-amz-bucket-region": "eu-west-1" }
  const { layer, sent } = scripted(empty(307, evil), page(), empty(301, { location: "https://evil.test/" }))
  return Effect.gen(function* () {
    const s3 = yield* S3
    const aws = { ...connection, endpoint: "https://s3.us-east-1.amazonaws.com", addressing: Addressing.VIRTUAL_HOST }
    yield* s3.listObject(aws, listing)
    const error = yield* failure(s3.deleteObject(connection, a))
    expect(error).toMatchObject({ reason: ProviderReason.WRONG_REGION, status: 301 })
    expect(sent.map(({ url }) => new URL(url).host)).toEqual([
      "photo.s3.us-east-1.amazonaws.com",
      "photo.s3.eu-west-1.amazonaws.com",
      "one.test"
    ])
  }).pipe(Effect.provide(layer))
})

it.effect("puts the bucket in the path of an address, which can have no subdomain", () => {
  const { layer, sent } = scripted(page())
  return Effect.gen(function* () {
    const s3 = yield* S3
    for (const endpoint of ["http://127.0.0.1:3900", "http://[::1]:3900", "http://nas.test:3900"]) {
      yield* s3.listObject({ ...connection, endpoint, addressing: Addressing.VIRTUAL_HOST }, listing)
    }
    expect(sent.map(({ url }) => new URL(url)).map(({ host, pathname }) => host + pathname)).toEqual([
      "127.0.0.1:3900/photo",
      "[::1]:3900/photo",
      "photo.nas.test:3900/"
    ])
  }).pipe(Effect.provide(layer))
})

it.effect("ignores a region hint that could not be a region", () => {
  const { layer, sent } = scripted(empty(307, { "x-amz-bucket-region": "evil.test/" }))
  return Effect.gen(function* () {
    const s3 = yield* S3
    yield* failure(s3.listObject({ ...connection, endpoint: "https://s3.amazonaws.com" }, listing))
    expect(sent).toHaveLength(1)
  }).pipe(Effect.provide(layer))
})

it.effect("fails a 200 that carries an error or lacks its success element", () =>
  Effect.gen(function* () {
    const copy = Effect.flatMap(S3, (s3) => s3.copyObject(connection, { source: a, target: b }))
    const copyPart = Effect.flatMap(S3, (s3) =>
      s3.copyPart(connection, { source: a, target: upload, number: 1, range })
    )
    const part = [{ number: 1, etag: '"e"', size: 1 }]
    const complete = Effect.flatMap(S3, (s3) => s3.completeUpload(connection, { ...upload, part }))
    // Only a part may be repeated after an error, because it stays invisible until completion, and at most once.
    const attempt = [
      [Effect.asVoid(copy), 1],
      [Effect.asVoid(copyPart), 2],
      [Effect.asVoid(complete), 1]
    ] as const
    for (const [effect, count] of attempt) {
      const answer = (reply: () => Response) => {
        const { layer, sent } = scripted(reply)
        return Effect.map(patient(failure(Effect.provide(effect, layer))), ({ reason, status }) => [
          reason,
          status,
          sent.length
        ])
      }
      expect(yield* answer(failed("InternalError", 200))).toEqual([ProviderReason.INTERNAL, 200, count])
      expect(yield* answer(text(""))).toEqual([ProviderReason.PROTOCOL, 200, 1])
      expect(yield* answer(text("<Other/>"))).toEqual([ProviderReason.PROTOCOL, 200, 1])
      expect(yield* answer(text("<html>"))).toEqual([ProviderReason.PROTOCOL, 200, 1])
    }
  })
)

it.effect("answers a denied bucket list with its own reason", () =>
  Effect.gen(function* () {
    const s3 = yield* S3
    const error = yield* failure(s3.listBucket(connection))
    expect(error).toMatchObject({ reason: ProviderReason.ACCESS_DENIED, status: 403, code: "AccessDenied" })
  }).pipe(Effect.provide(scripted(failed("AccessDenied", 403)).layer))
)

it.effect("reports Garage's bad secret and unknown key as a bad credential, without quoting the key", () =>
  Effect.gen(function* () {
    const answer = (message: string) =>
      failure(Effect.flatMap(S3, (s3) => s3.listBucket(connection))).pipe(
        Effect.provide(
          scripted(text(`<Error><Code>AccessDenied</Code><Message>${message}</Message></Error>`, { status: 403 })).layer
        )
      )
    expect((yield* answer("Forbidden: Invalid signature")).reason).toBe(ProviderReason.INVALID_CREDENTIAL)
    const unknown = yield* answer("Forbidden: No such key: AKIDEXAMPLE")
    expect([unknown.reason, unknown.detail]).toEqual(["invalid-credential", "listBucket failed: AccessDenied"])
    const denied = yield* answer("Forbidden: Operation is not allowed for this key.")
    expect(denied.reason).toBe(ProviderReason.ACCESS_DENIED)
  })
)

it.effect("retries reads at most once, and shares one total budget", () => {
  const { layer, sent } = scripted(failed("SlowDown", 503), page())
  const down = scripted(() => new Error("reset"))
  const silent = scripted(() => "hang")
  const denied = scripted(failed("AccessDenied", 403))
  return Effect.gen(function* () {
    const read = Effect.flatMap(S3, (s3) => s3.listObject(connection, listing))
    yield* patient(Effect.provide(read, layer))
    expect(sent).toHaveLength(2)
    expect((yield* patient(failure(Effect.provide(read, down.layer)))).reason).toBe(ProviderReason.UNREACHABLE)
    expect(down.sent).toHaveLength(2)
    const deniedError = yield* patient(failure(Effect.provide(read, denied.layer)))
    expect(deniedError.reason).toBe(ProviderReason.ACCESS_DENIED)
    expect(denied.sent).toHaveLength(1)
    const started = yield* Clock.currentTimeMillis
    expect((yield* patient(failure(Effect.provide(read, silent.layer)))).reason).toBe(ProviderReason.TIMEOUT)
    const elapsed = (yield* Clock.currentTimeMillis) - started
    // One 30 s attempt plus the remaining part of the one 45 s read budget, never 16 x 30 s.
    expect(silent.sent).toHaveLength(2)
    expect(elapsed).toBe(45_000)
  })
})

it.effect("never repeats a write, and calls a lost answer unknown", () =>
  Effect.gen(function* () {
    const write = Effect.flatMap(S3, (s3) => s3.putObject(connection, { ...a, byte: new Uint8Array(1), header: plain }))
    const refused: Error = Object.assign(new Error("connect"), { code: "ConnectionRefused" })
    const nested = new Error("fetch failed", { cause: Object.assign(new Error(), { code: "ENOTFOUND" }) })
    const expected: ReadonlyArray<readonly [() => Reply, ProviderReason]> = [
      [() => new Error("very-secret reset"), ProviderReason.TIMEOUT],
      [() => "hang", ProviderReason.TIMEOUT],
      [empty(504), ProviderReason.TIMEOUT],
      [failed("SlowDown", 503), ProviderReason.THROTTLED],
      // The request never left, so nothing can have been written.
      [() => refused, ProviderReason.UNREACHABLE],
      [() => nested, ProviderReason.UNREACHABLE]
    ]
    for (const [reply, reason] of expected) {
      const { layer, sent } = scripted(reply)
      expect((yield* patient(failure(Effect.provide(write, layer)))).reason).toBe(reason)
      expect(sent).toHaveLength(1)
    }
  })
)

it.effect("repeats a part only when the provider said it was refused", () =>
  Effect.gen(function* () {
    const part = Effect.flatMap(S3, (s3) =>
      s3.uploadPart(connection, { ...upload, number: 2, byte: new Uint8Array(4) })
    )
    const busy = scripted(failed("SlowDown", 503), empty(200, { etag: '"p"' }))
    expect(yield* patient(Effect.provide(part, busy.layer))).toEqual({ number: 2, etag: '"p"', size: 4 })
    expect(busy.sent).toHaveLength(2)
    const busyAll = scripted(failed("SlowDown", 503))
    expect((yield* patient(failure(Effect.provide(part, busyAll.layer)))).reason).toBe(ProviderReason.THROTTLED)
    expect(busyAll.sent).toHaveLength(2)
    const lost = scripted(() => new Error("reset"), empty(200, { etag: '"p"' }))
    expect((yield* patient(failure(Effect.provide(part, lost.layer)))).reason).toBe(ProviderReason.TIMEOUT)
    expect(lost.sent).toHaveLength(1)
    const denied = scripted(failed("AccessDenied", 403))
    expect((yield* patient(failure(Effect.provide(part, denied.layer)))).reason).toBe(ProviderReason.ACCESS_DENIED)
    expect(denied.sent).toHaveLength(1)
  })
)

it.effect("treats a write's unreadable answer as unknown", () => {
  const broken = () =>
    new Response(new ReadableStream({ pull: (controller) => controller.error(new Error("reset")) }), { status: 200 })
  return Effect.gen(function* () {
    const s3 = yield* S3
    const error = yield* failure(s3.copyObject(connection, { source: a, target: b }))
    expect(error.reason).toBe(ProviderReason.TIMEOUT)
  }).pipe(Effect.provide(scripted(broken).layer))
})

it.effect("reads bytes as they arrive and checks their count", () => {
  const bytes =
    (size: number, header: Record<string, string> = {}) =>
    () =>
      new Response(new Uint8Array(size), { headers: { ...headHeader, ...header } })
  return Effect.gen(function* () {
    const read = (reply: () => Response, option = {}) =>
      Effect.flatMap(S3, (s3) => s3.getObject(connection, { ...a, ...option })).pipe(
        Effect.flatMap(({ body }) =>
          Stream.runFold(
            body,
            () => 0,
            (total, chunk) => total + chunk.length
          )
        ),
        Effect.scoped,
        Effect.provide(scripted(reply).layer)
      )
    expect(yield* read(bytes(10))).toBe(10)
    expect((yield* failure(read(bytes(9)))).reason).toBe(ProviderReason.BYTE_COUNT)
    expect((yield* failure(read(bytes(11)))).reason).toBe(ProviderReason.BYTE_COUNT)
    // A cut connection is a short body too.
    const cut = () =>
      new Response(new ReadableStream({ pull: (c) => c.error(new Error("x")) }), { headers: headHeader })
    expect((yield* failure(read(cut))).reason).toBe(ProviderReason.BYTE_COUNT)
    // The provider ignored the range, or answered another one.
    expect((yield* failure(read(bytes(10), { range: { start: 2, end: 3 } }))).reason).toBe(ProviderReason.PROTOCOL)
    const other = () =>
      new Response(new Uint8Array(2), { status: 206, headers: { ...headHeader, "content-range": "bytes 0-1/10" } })
    expect((yield* failure(read(other, { range: { start: 2, end: 3 } }))).reason).toBe(ProviderReason.PROTOCOL)
    expect(yield* read(bytes(10), { range: { start: 0, end: 50 } })).toBe(10)
  })
})

it.effect("takes the start of an object from a provider that ignores the range, and no more", () =>
  Effect.gen(function* () {
    const pulled = yield* Ref.make(0)
    const context = yield* Effect.context()
    const body = yield* Stream.toReadableStreamEffect(
      Stream.range(1, 1_000).pipe(
        Stream.rechunk(1),
        Stream.mapEffect((serial) =>
          Effect.as(
            Ref.update(pulled, (count) => count + 1),
            new Uint8Array(1_024).fill(serial)
          )
        )
      )
    )
    const { layer } = scripted(() => new Response(body, { headers: { ...headHeader, "content-length": "1024000" } }))
    const found = yield* Effect.provide(
      Effect.flatMap(S3, (s3) => s3.getObject(connection, { ...a, range: { start: 0, end: 1_499 } })),
      layer
    )
    // The head still tells the whole size.
    expect([found.length, found.head.size]).toEqual([1_500, 1_024_000])
    const part = yield* Stream.runCollect(found.body).pipe(Effect.provide(context))
    expect(part.map((chunk) => [chunk.length, chunk[0]])).toEqual([
      [1_024, 1],
      [476, 2]
    ])
    expect(yield* Ref.get(pulled)).toBeLessThan(10)
  }).pipe(Effect.scoped)
)

it.effect("does not wait for the whole object before giving the first bytes", () =>
  Effect.gen(function* () {
    const pulled = yield* Ref.make(0)
    const context = yield* Effect.context<never>()
    const body = Stream.toReadableStream(
      Stream.range(1, 1_000).pipe(
        Stream.rechunk(1),
        Stream.mapEffect(() =>
          Effect.as(
            Ref.update(pulled, (count) => count + 1),
            new Uint8Array(1_024)
          )
        )
      )
    )
    const { layer } = scripted(() => new Response(body, { headers: { ...headHeader, "content-length": "1024000" } }))
    const found = yield* Effect.provide(
      Effect.flatMap(S3, (s3) => s3.getObject(connection, a)),
      layer
    )
    yield* Stream.runDrain(Stream.take(found.body, 1)).pipe(Effect.provide(context))
    expect(yield* Ref.get(pulled)).toBeLessThan(10)
  }).pipe(Effect.scoped)
)

it.effect("gives up on a body that stalls", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const stalled = () =>
      new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(1)) }), { headers: headHeader })
    const read = Effect.flatMap(S3, (s3) => s3.getObject(connection, a)).pipe(
      Effect.flatMap(({ body }) => Stream.runForEach(body, () => Deferred.succeed(started, undefined))),
      Effect.scoped,
      Effect.provide(scripted(stalled).layer)
    )
    const fiber = yield* Effect.forkChild(failure(read))
    yield* Deferred.await(started)
    yield* TestClock.adjust("5 minutes")
    expect((yield* Fiber.join(fiber)).reason).toBe(ProviderReason.TIMEOUT)
  })
)

it.effect("refuses heads without the facts it must report", () =>
  Effect.gen(function* () {
    const head = (headers: Record<string, string>) =>
      failure(Effect.flatMap(S3, (s3) => s3.headObject(connection, a))).pipe(
        Effect.provide(scripted(empty(200, headers)).layer)
      )
    expect((yield* head({})).reason).toBe(ProviderReason.PROTOCOL)
    expect((yield* head({ ...headHeader, "content-length": "-1" })).reason).toBe(ProviderReason.PROTOCOL)
    const put = Effect.flatMap(S3, (s3) => s3.putObject(connection, { ...a, byte: new Uint8Array(), header: plain }))
    expect((yield* failure(Effect.provide(put, scripted(empty(200)).layer))).reason).toBe(ProviderReason.PROTOCOL)
  })
)

it.effect("reads a storage class", () =>
  Effect.gen(function* () {
    const s3 = yield* S3
    expect((yield* s3.headObject(connection, a)).storageClass).toEqual(Option.some("GLACIER"))
  }).pipe(Effect.provide(scripted(empty(200, { ...headHeader, "x-amz-storage-class": "GLACIER" })).layer))
)

it.effect("pages through every part and refuses to loop", () => {
  const part = (number: number, next: string) =>
    text(
      `<ListPartsResult>${next}<Part><PartNumber>${number}</PartNumber><ETag>e</ETag><Size>1</Size></Part></ListPartsResult>`
    )
  const more = (marker: number) =>
    `<IsTruncated>true</IsTruncated><NextPartNumberMarker>${marker}</NextPartNumberMarker>`
  return Effect.gen(function* () {
    const list = Effect.flatMap(S3, (s3) => s3.listPart(connection, upload))
    const { layer, sent } = scripted(part(1, more(1)), part(2, "<IsTruncated>false</IsTruncated>"))
    expect((yield* Effect.provide(list, layer)).map(({ number }) => number)).toEqual([1, 2])
    expect(sent[1]?.url).toBe("https://one.test/photo/b?uploadId=u%2F1%2B&max-parts=1000&part-number-marker=1")
    expect((yield* failure(Effect.provide(list, scripted(part(1, more(1))).layer))).reason).toBe("protocol")
    const same = scripted(
      text(
        "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>c</NextContinuationToken></ListBucketResult>"
      )
    )
    const loop = Effect.flatMap(S3, (s3) => s3.listObject(connection, { ...listing, cursor: "c" }))
    expect((yield* failure(Effect.provide(loop, same.layer))).reason).toBe(ProviderReason.PROTOCOL)
  })
})

it.effect("aborts and deletes what is already gone, and reports other refusals", () =>
  Effect.gen(function* () {
    const gone = (code: string) => scripted(failed(code, 404)).layer
    const abort = Effect.flatMap(S3, (s3) => s3.abortUpload(connection, upload))
    const remove = Effect.flatMap(S3, (s3) => s3.deleteObject(connection, a))
    yield* Effect.provide(abort, gone("NoSuchUpload"))
    yield* Effect.provide(remove, gone("NoSuchKey"))
    expect((yield* failure(Effect.provide(abort, gone("NoSuchBucket")))).reason).toBe(ProviderReason.NO_SUCH_BUCKET)
    expect((yield* failure(Effect.provide(remove, gone("NoSuchBucket")))).reason).toBe(ProviderReason.NO_SUCH_BUCKET)
  })
)

it.effect("refuses a header value that would start another header", () => {
  const { layer, sent } = scripted(empty(200))
  return Effect.gen(function* () {
    const s3 = yield* S3
    const put = (metadata: Record<string, string>) =>
      failure(s3.putObject(connection, { ...a, byte: new Uint8Array(), header: { metadata } }))
    yield* put({ a: "x\r\nx-evil: 1" })
    yield* put({ "a b": "x" })
    expect(sent).toEqual([])
  }).pipe(Effect.provide(layer))
})

it.effect("asks for stored bytes, not a transcoded copy", () => {
  const { layer, sent } = scripted(empty(200, headHeader))
  return Effect.gen(function* () {
    const s3 = yield* S3
    yield* s3.headObject({ ...connection, endpoint: "http://box.test:9000/s3/" }, a)
    expect(sent[0]?.url).toBe("http://box.test:9000/s3/photo/a")
    expect(sent[0]?.request.headers["accept-encoding"]).toBe("identity")
  }).pipe(Effect.provide(layer))
})

it.effect("leaks no credential into errors, logs or spans", () => {
  const span: Tracer.Span[] = []
  const line: unknown[] = []
  const tracer = Tracer.make({
    span: (option) => {
      const made = new Tracer.NativeSpan(option)
      span.push(made)
      return made
    }
  })
  const logger = Logger.layer([Logger.make(({ cause, message }) => line.push(message, cause))])
  const secret = /very-secret|very-token|AKIDEXAMPLE|Signature=/
  const show = (value: unknown) => {
    const seen = new Set<unknown>()
    const walk = (item: unknown): string => {
      if (typeof item !== "object" || item === null) return String(item)
      if (seen.has(item)) return ""
      seen.add(item)
      if (item instanceof Map) return Array.from(item, ([name, entry]) => `${name}${walk(entry)}`).join()
      return Reflect.ownKeys(item)
        .map((name) => `${String(name)}${walk(Reflect.get(item, name))}`)
        .join()
    }
    return walk(value)
  }
  return Effect.gen(function* () {
    const reply = [
      failed("SignatureDoesNotMatch", 403, "<StringToSign>AKIDEXAMPLE</StringToSign>"),
      failed("AKIDEXAMPLE", 400),
      () => new Error("very-secret"),
      empty(200, headHeader)
    ]
    for (const item of reply) {
      const read = Effect.flatMap(S3, (s3) => s3.headObject(connection, a)).pipe(
        Effect.tapError((error) => Effect.logError("failed", error)),
        Effect.provide(scripted(item).layer),
        Effect.exit
      )
      expect(show(yield* patient(read))).not.toMatch(secret)
    }
    expect(span.map(({ name }) => name)).toContain("S3.headObject")
    expect(span.length).toBeGreaterThan(3)
    expect(line.length).toBeGreaterThan(2)
    expect(show([span.map(({ attributes, name, status }) => [name, attributes, status]), line])).not.toMatch(secret)
  }).pipe(Effect.provide(logger), Effect.withTracer(tracer))
})

it.effect("the memory server answers metadata exactly as Amazon S3 and Cloudflare R2 did", () =>
  Effect.gen(function* () {
    const [memory, s3, client] = [yield* S3Memory, yield* S3, yield* HttpClient.HttpClient]
    let raw: string | undefined
    const listen = HttpClient.transformResponse(
      client,
      Effect.tap((response) => Effect.sync(() => void (raw = response.headers["x-amz-meta-note"])))
    )
    const watched = Layer.fresh(S3Layer).pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, listen)),
      Layer.provide(crypto)
    )
    const answer = Effect.fnUntraced(function* (metadata: MetadataForm, note: string) {
      yield* memory.configure(endpoint, { metadata })
      yield* s3.putObject(connection, { ...a, byte: new Uint8Array(1), header: { metadata: { note } } })
      yield* Effect.flatMap(S3, (other) => other.headObject(connection, a)).pipe(Effect.provide(watched))
      return raw
    })
    expect(yield* answer(MetadataForm.WORD_B, "สวัสดี ชาวโลก")).toBe(
      "=?UTF-8?B?w6DCuMKqw6DCuMKnw6DCuMKxw6DCuMKqw6DCuMKUw6DCuMK1?= =?UTF-8?B?IMOgwrjCisOgwrjCssOgwrjCp8OgwrnCgsOgwrjCpcOgwrjCgQ==?="
    )
    expect(yield* answer(MetadataForm.WORD_Q, "สวัสดี ชาวโลก")).toBe(
      "=?utf-8?Q?=E0=B8=AA=E0=B8=A7=E0=B8=B1=E0=B8=AA=E0=B8=94=E0=B8=B5?= =?utf-8?Q?_=E0=B8=8A=E0=B8=B2=E0=B8=A7=E0=B9=82=E0=B8=A5=E0=B8=81?="
    )
    expect(yield* answer(MetadataForm.WORD_Q, "café")).toBe("=?utf-8?Q?caf=C3=A9?=")
    expect(yield* answer(MetadataForm.RAW, "plain")).toBe("plain")
  }).pipe(Effect.provide(Layer.fresh(seeded)))
)

it.effect("counts each list and head that is sent, repeats too, and nothing else", () =>
  Effect.gen(function* () {
    const asked = <A>(layer: Layer.Layer<S3>, call: (s3: S3["Service"]) => Effect.Effect<A, S3Error, Scope.Scope>) => {
      const heard: string[] = []
      return Effect.flatMap(S3, call).pipe(
        Effect.exit,
        Effect.scoped,
        patient,
        Effect.provide(layer),
        Effect.provideService(CurrentTrafficMeter, { request: (kind) => void heard.push(kind), file: () => {} }),
        Effect.as(heard)
      )
    }
    const list = asked(scripted(failed("SlowDown", 503), page()).layer, (s3) => s3.listObject(connection, listing))
    expect(yield* list).toEqual(["list", "list"])
    expect(yield* asked(scripted(empty(200, headHeader)).layer, (s3) => s3.headObject(connection, a))).toEqual(["head"])
    // Where the bucket is, is asked in between.
    const located = scripted(empty(400), text("<LocationConstraint>garage</LocationConstraint>"), empty(200))
    expect(yield* asked(located.layer, (s3) => s3.headBucket(connection, bucket))).toEqual(["head", "head"])
    expect(yield* asked(scripted(empty(200, headHeader)).layer, (s3) => s3.getObject(connection, a))).toEqual([])
    // It was never sent.
    const wrong = { bucket, key: ObjectKey.make("a/../b") }
    expect(yield* asked(scripted(empty(200)).layer, (s3) => s3.headObject(connection, wrong))).toEqual([])
  })
)
