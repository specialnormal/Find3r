import { expect, it } from "@effect/vitest"
import { Effect, Option, Stream, type Layer } from "effect"
import { describe } from "vitest"

import { ProviderReason } from "@/shared/config/error.config"
import { KeyPrefix, ObjectKey, type BucketName } from "@/shared/dto/key.dto"

import type { Connection } from "../entity/connection.entity"
import { S3 } from "./s3.adapter"

const byte = (text: string) => new TextEncoder().encode(text)
const plain = { metadata: {} }

/**
 * What every `S3` implementation must do against a strict provider. `bucket` must exist and be empty when the
 * layer is built. Each test uses its own prefix.
 */
export const S3Suite = <E>(
  name: string,
  option: {
    readonly layer: Layer.Layer<S3, E>
    readonly connection: Connection
    readonly bucket: BucketName
  }
) => {
  const { bucket, connection, layer } = option
  const list = (prefix: string, input: { delimiter?: boolean; limit?: number; cursor?: string } = {}) =>
    Effect.flatMap(S3, (s3) =>
      s3.listObject(connection, {
        bucket,
        prefix: KeyPrefix.make(prefix),
        delimiter: input.delimiter ?? false,
        limit: input.limit ?? 1_000,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor })
      })
    )
  const put = (key: string, text = key) =>
    Effect.flatMap(S3, (s3) =>
      s3.putObject(connection, { bucket, key: ObjectKey.make(key), byte: byte(text), header: plain })
    )

  describe(`${name} S3`, () => {
    it.effect("stores bytes and headers and reads them back, whole and by range", () =>
      Effect.gen(function* () {
        const s3 = yield* S3
        const address = { bucket, key: ObjectKey.make("read/%E0%B8%81%20%2B%2F%2F.txt".replaceAll("%2F", "/")) }
        const header = { contentType: "text/plain", cacheControl: "no-store", metadata: { owner: "me" } }
        const { etag } = yield* s3.putObject(connection, { ...address, byte: byte("0123456789"), header })
        expect(yield* s3.headObject(connection, address)).toMatchObject({ key: address.key, size: 10, etag, header })
        const whole = yield* s3.getObject(connection, address)
        expect(yield* Stream.mkString(Stream.decodeText(whole.body))).toBe("0123456789")
        const part = yield* s3.getObject(connection, { ...address, range: { start: 2, end: 4 }, ifMatch: etag })
        expect([part.length, part.head.size]).toEqual([3, 10])
        expect(yield* Stream.mkString(Stream.decodeText(part.body))).toBe("234")
        const stale = yield* Effect.flip(s3.getObject(connection, { ...address, ifMatch: '"other"' }))
        expect(stale.reason).toBe(ProviderReason.PRECONDITION_FAILED)
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("keeps an empty object", () =>
      Effect.gen(function* () {
        const s3 = yield* S3
        yield* put("empty/", "")
        const { body, length } = yield* s3.getObject(connection, { bucket, key: ObjectKey.make("empty/") })
        expect([length, yield* Stream.runCount(body)]).toEqual([0, 0])
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("reports an absent key and deletes it without complaint", () =>
      Effect.gen(function* () {
        const s3 = yield* S3
        const address = { bucket, key: ObjectKey.make("absent") }
        expect((yield* Effect.flip(s3.headObject(connection, address))).reason).toBe(ProviderReason.NO_SUCH_KEY)
        expect((yield* Effect.flip(s3.getObject(connection, address))).reason).toBe(ProviderReason.NO_SUCH_KEY)
        yield* s3.deleteObject(connection, address)
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("pages in byte order and groups folders once", () =>
      Effect.gen(function* () {
        yield* Effect.forEach(["b", "a/1", "a/2", "A", "%C3%A9", "c/1"], (key) => put(`page/${key}`))
        const flat = yield* list("page/")
        expect(flat.object.map(({ key }) => key)).toEqual(
          ["A", "a/1", "a/2", "b", "c/1", "%C3%A9"].map((key) => `page/${key}`)
        )
        const seen: string[] = []
        let cursor: string | undefined
        do {
          const page = yield* list("page/", { delimiter: true, limit: 1, ...(cursor === undefined ? {} : { cursor }) })
          seen.push(...page.object.map(({ key }) => key), ...page.folder)
          cursor = Option.getOrUndefined(page.cursor)
        } while (cursor !== undefined)
        expect(seen).toEqual(["A", "a/", "b", "c/", "%C3%A9"].map((key) => `page/${key}`))
      }).pipe(Effect.provide(layer))
    )

    it.effect("enforces each condition", () =>
      Effect.gen(function* () {
        const s3 = yield* S3
        const source = { bucket, key: ObjectKey.make("guard/source") }
        const target = { bucket, key: ObjectKey.make("guard/target") }
        const { etag } = yield* put(source.key)
        const reason = <A>(effect: Effect.Effect<A, { readonly reason: ProviderReason }>) =>
          Effect.map(Effect.flip(effect), (error) => error.reason)
        const again = { ...source, byte: byte("x"), header: plain, ifNoneMatch: true } as const
        expect(yield* reason(s3.putObject(connection, again))).toBe(ProviderReason.PRECONDITION_FAILED)
        const copy = { source, target }
        expect(yield* reason(s3.copyObject(connection, { ...copy, sourceIfMatch: '"no"' }))).toBe("precondition-failed")
        yield* s3.copyObject(connection, { ...copy, sourceIfMatch: etag, ifNoneMatch: true })
        expect(yield* reason(s3.copyObject(connection, { ...copy, ifNoneMatch: true }))).toBe("precondition-failed")
        expect(yield* reason(s3.deleteObject(connection, { ...source, ifMatch: '"no"' }))).toBe("precondition-failed")
        yield* s3.deleteObject(connection, { ...source, ifMatch: etag })
        expect((yield* list("guard/")).object.map(({ key }) => key)).toEqual([target.key])
      }).pipe(Effect.provide(layer))
    )

    it.effect("assembles a multipart upload and forgets an aborted one", () =>
      Effect.gen(function* () {
        const s3 = yield* S3
        const key = ObjectKey.make("multipart/a")
        const long = new Uint8Array(5 * 1024 * 1024 + 4).fill(1)
        yield* s3.putObject(connection, { bucket, key: ObjectKey.make("multipart/source"), byte: long, header: plain })
        const upload = yield* s3.createUpload(connection, { bucket, key, header: { metadata: { a: "1" } } })
        const large = new Uint8Array(5 * 1024 * 1024).fill(7)
        const first = yield* s3.uploadPart(connection, { ...upload, number: 1, byte: large })
        const source = { bucket, key: ObjectKey.make("multipart/source") }
        const second = yield* s3.copyPart(connection, {
          source,
          target: upload,
          number: 2,
          range: { start: 1, end: 3 }
        })
        const part = yield* s3.listPart(connection, upload)
        expect(part).toEqual([first, second])
        expect((yield* list("multipart/a")).object).toEqual([])
        const { etag } = yield* s3.completeUpload(connection, { ...upload, part })
        const head = yield* s3.headObject(connection, { bucket, key })
        expect(head).toMatchObject({ etag, size: large.length + 3, header: { metadata: { a: "1" } } })

        const dropped = yield* s3.createUpload(connection, { bucket, key, header: plain })
        yield* s3.abortUpload(connection, dropped)
        yield* s3.abortUpload(connection, dropped)
        expect((yield* Effect.flip(s3.listPart(connection, dropped))).reason).toBe(ProviderReason.NO_SUCH_UPLOAD)
      }).pipe(Effect.provide(layer))
    )

    it.effect("copies a small source as a part only when it is whole", () =>
      Effect.gen(function* () {
        const s3 = yield* S3
        const source = { bucket, key: ObjectKey.make("whole/source") }
        const { etag } = yield* put(source.key, "small")
        const target = yield* s3.createUpload(connection, { bucket, key: ObjectKey.make("whole/a"), header: plain })
        const copy = { source, target, number: 1, range: { start: 0, end: 4 } }
        yield* Effect.flip(s3.copyPart(connection, copy))
        const stale = yield* Effect.flip(s3.copyPart(connection, { ...copy, whole: true, sourceIfMatch: '"no"' }))
        expect(stale.reason).toBe(ProviderReason.PRECONDITION_FAILED)
        const part = yield* s3.copyPart(connection, { ...copy, whole: true, sourceIfMatch: etag })
        expect(yield* s3.listPart(connection, target)).toEqual([part])
        yield* s3.abortUpload(connection, target)
      }).pipe(Effect.provide(layer))
    )

    it.effect("finds the bucket and its region", () =>
      Effect.gen(function* () {
        const s3 = yield* S3
        expect((yield* s3.listBucket(connection)).map((item) => item.name)).toContain(bucket)
        expect(yield* s3.headBucket(connection, bucket)).toEqual({ region: connection.region })
      }).pipe(Effect.provide(layer))
    )
  })
}
