import { expect, it } from "@effect/vitest"
import { Effect, Option, Stream, type Layer } from "effect"
import { TestClock } from "effect/testing"
import { describe } from "vitest"

import { KeyPrefix, ObjectKey, BucketName } from "@/shared/dto/key.dto"

import { ConditionMode, S3Memory } from "../adapter/s3.memory.adapter"
import type { Connection } from "../entity/connection.entity"
import type { ObjectAddress } from "../entity/object.entity"
import { Expectation, ObjectRepository, type Attempt } from "./object.repository"

const { Absent, Present } = Expectation

/**
 * What every `ObjectRepository` must do. The layer must expose the `S3Memory` it runs against, and `bucket` must
 * exist there and be empty.
 */
export const ObjectSuite = <E>(
  name: string,
  option: {
    readonly layer: Layer.Layer<ObjectRepository | S3Memory, E>
    readonly connection: Connection
    readonly bucket: BucketName
  }
) => {
  const { bucket, connection, layer } = option
  const { endpoint } = connection
  const at = (key: string) => ({ bucket, key: ObjectKey.make(key) })
  const [a, b] = [at("a"), at("b")]
  const byte = new Uint8Array([1, 2, 3])
  const other = new Uint8Array([9])
  const create = { ...a, byte, header: { metadata: {} }, expect: Absent() }
  const old = { etag: '"old"', size: 3, modifiedEpoch: 0 }
  const versionOf = Effect.fnUntraced(function* (address: ObjectAddress) {
    const object = yield* ObjectRepository
    return Option.getOrThrow(yield* object.head(connection, address))
  })

  describe(`${name} object repository`, () => {
    it.effect("answers None for an absent object and typed errors for reads", () =>
      Effect.gen(function* () {
        const object = yield* ObjectRepository
        expect(yield* object.head(connection, a)).toEqual(Option.none())
        expect((yield* Effect.flip(object.read(connection, a)))._tag).toBe("ObjectNotFound")
        yield* object.write(connection, create)
        expect((yield* Effect.flip(object.read(connection, { ...a, version: old })))._tag).toBe("ObjectChanged")
        const found = yield* object.read(connection, { ...a, range: { start: 1, end: 2 } })
        expect(yield* Stream.runCollect(found.body)).toEqual([new Uint8Array([2, 3])])
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("enumerates across pages without a cap", () =>
      Effect.gen(function* () {
        const [object, memory] = [yield* ObjectRepository, yield* S3Memory]
        const key = Array.from({ length: 25 }, (_, index) => ObjectKey.make(`many/${index + 10}`))
        yield* memory.seed(
          endpoint,
          bucket,
          key.map((value) => ({ key: value }))
        )
        yield* memory.configure(endpoint, { pageSize: 10 })
        const found = yield* Stream.runCollect(
          object.enumerate(connection, { bucket, prefix: KeyPrefix.make("many/") })
        )
        expect(found.map((entry) => entry.key)).toEqual(key)
      }).pipe(Effect.provide(layer))
    )

    it.effect("creates only into an empty place and replaces only the agreed object", () =>
      Effect.gen(function* () {
        const object = yield* ObjectRepository
        const { etag } = yield* object.write(connection, create)
        expect((yield* Effect.flip(object.write(connection, create)))._tag).toBe("ObjectConflict")
        const wrong = { ...create, byte: other, expect: Present({ version: old }) }
        expect((yield* Effect.flip(object.write(connection, wrong)))._tag).toBe("ObjectChanged")
        const version = yield* versionOf(a)
        const next = yield* object.write(connection, { ...wrong, expect: Present({ version }) })
        expect(next.etag).not.toBe(etag)
      }).pipe(Effect.provide(layer))
    )

    it.effect("reports a writer who slips in after the HEAD, and never drops the condition", () =>
      Effect.gen(function* () {
        const [object, memory] = [yield* ObjectRepository, yield* S3Memory]
        yield* memory.before("putObject", memory.seed(endpoint, bucket, [{ key: a.key, byte: other }]))
        expect((yield* Effect.flip(object.write(connection, create)))._tag).toBe("ObjectConflict")

        const version = yield* versionOf(a)
        yield* memory.before("copyObject", memory.seed(endpoint, bucket, [{ key: a.key, byte }]))
        const copy = object.copy(connection, { source: a, version, target: b, expect: Absent() })
        expect(yield* Effect.flip(copy)).toMatchObject({ _tag: "ObjectChanged", key: a.key })

        const now = yield* versionOf(a)
        yield* memory.before("deleteObject", memory.seed(endpoint, bucket, [{ key: a.key, byte: other }]))
        expect((yield* Effect.flip(object.remove(connection, { ...a, version: now })))._tag).toBe("ObjectChanged")
        expect(yield* memory.key(endpoint, bucket)).toEqual([a.key])
        const sent = (yield* memory.call).filter((call) => /^(put|copy|delete)/.test(call.operation))
        expect(sent).toHaveLength(3)
      }).pipe(Effect.provide(layer))
    )

    it.effect("works without a header the provider refuses, and remembers that", () =>
      Effect.gen(function* () {
        const [object, memory] = [yield* ObjectRepository, yield* S3Memory]
        const refused = ConditionMode.REFUSED
        yield* memory.configure(endpoint, { ifNoneMatch: refused, ifMatch: refused, sourceIfMatch: refused })
        expect((yield* object.write(connection, create)).guarded).toBe(false)
        const version = yield* versionOf(a)
        yield* object.copy(connection, { source: a, version, target: b, expect: Absent() })
        expect(yield* object.remove(connection, { ...a, version })).toEqual({ guarded: false })
        expect(yield* memory.key(endpoint, bucket)).toEqual([b.key])
        const unsupported = "unsupported"
        expect(yield* object.guard(connection, bucket)).toEqual({
          copySourceIfMatch: unsupported,
          putIfNoneMatch: unsupported,
          deleteIfMatch: unsupported
        })
        const before = (yield* memory.call).length
        yield* object.write(connection, create)
        // One HEAD and one PUT: the refused header is not tried again.
        expect((yield* memory.call).slice(before).map((call) => call.operation)).toEqual(["headObject", "putObject"])
      }).pipe(Effect.provide(layer))
    )

    it.effect("refuses to copy or delete an object that changed or is gone", () =>
      Effect.gen(function* () {
        const object = yield* ObjectRepository
        const copy = { source: a, version: old, target: b, expect: Absent() }
        expect((yield* Effect.flip(object.copy(connection, copy)))._tag).toBe("ObjectNotFound")
        yield* object.write(connection, create)
        expect((yield* Effect.flip(object.copy(connection, copy)))._tag).toBe("ObjectChanged")
        const version = yield* versionOf(a)
        const ready = { ...copy, version }
        yield* object.copy(connection, ready)
        expect((yield* Effect.flip(object.copy(connection, ready)))._tag).toBe("ObjectConflict")
        const stale = { ...ready, expect: Present({ version: old }) }
        expect((yield* Effect.flip(object.copy(connection, stale)))._tag).toBe("ObjectChanged")
        const kept = object.remove(connection, { ...a, version, accept: () => Effect.fail("not yet") })
        expect(yield* Effect.flip(kept)).toBe("not yet")
        yield* versionOf(a)
        yield* object.remove(connection, { ...a, version })
        yield* object.remove(connection, { ...a, version })
      }).pipe(Effect.provide(layer))
    )

    it.effect("takes the same bytes written again with other metadata for another version", () =>
      Effect.gen(function* () {
        const [object, memory] = [yield* ObjectRepository, yield* S3Memory]
        yield* object.write(connection, create)
        const version = yield* versionOf(a)
        yield* TestClock.adjust(1_000)
        yield* memory.seed(endpoint, bucket, [{ key: a.key, byte, header: { metadata: { title: "x" } } }])
        expect((yield* versionOf(a)).etag).toBe(version.etag)
        const changed = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
          Effect.map(Effect.flip(call), (error) => expect(error._tag).toBe("ObjectChanged"))
        yield* changed(object.write(connection, { ...create, expect: Present({ version }) }))
        yield* changed(object.copy(connection, { source: a, version, target: b, expect: Absent() }))
        yield* changed(object.remove(connection, { ...a, version }))
        yield* changed(Effect.scoped(object.read(connection, { ...a, version })))
        expect((yield* versionOf(a)).header.metadata).toEqual({ title: "x" })
      }).pipe(Effect.provide(layer))
    )

    it.effect("tells its caller about every request that changes something, and about no other", () =>
      Effect.gen(function* () {
        const [object, memory] = [yield* ObjectRepository, yield* S3Memory]
        const seen: string[] = []
        const attempt: Attempt = (request) =>
          Effect.gen(function* () {
            seen.push("sending")
            const last = yield* Effect.onError(request, () => Effect.sync(() => void seen.push("refused")))
            seen.push("sent")
            return last
          })
        yield* memory.fail({ after: 0, count: 1 })
        yield* Effect.flip(object.write(connection, { ...create, attempt }))
        expect(seen).toEqual([])
        // The refused header is one request, and the one without it another.
        yield* memory.configure(endpoint, { ifNoneMatch: ConditionMode.REFUSED })
        yield* object.write(connection, { ...create, attempt })
        expect(seen.splice(0)).toEqual(["sending", "refused", "sending", "sent"])
        const version = yield* versionOf(a)
        yield* object.write(connection, { ...create, attempt, expect: Present({ version }) })
        const copy = { source: a, version: yield* versionOf(a), target: b, expect: Absent(), attempt }
        yield* object.copy(connection, copy)
        yield* Effect.flip(object.copy(connection, copy))
        expect(seen.splice(0)).toEqual(["sending", "sent", "sending", "sent"])
        const stop: Attempt<string> = () => Effect.fail("no record")
        expect(yield* Effect.flip(object.write(connection, { ...create, ...at("c"), attempt: stop }))).toBe("no record")
        expect(yield* object.head(connection, at("c"))).toEqual(Option.none())
      }).pipe(Effect.provide(layer))
    )

    it.effect("completes a multipart copy into an empty place", () =>
      Effect.gen(function* () {
        const object = yield* ObjectRepository
        // Only a source above 5 MB may be copied by range.
        yield* object.write(connection, { ...create, byte: new Uint8Array(5 * 1024 * 1024 + 1) })
        const version = yield* versionOf(a)
        const upload = yield* object.createUpload(connection, { ...b, header: { metadata: {} } })
        const input = { source: a, target: upload, number: 1, range: { start: 0, end: 2 } }
        expect((yield* Effect.flip(object.copyPart(connection, { ...input, version: old })))._tag).toBe("ObjectChanged")
        yield* object.copyPart(connection, { ...input, version })
        yield* object.uploadPart(connection, { ...upload, number: 1, byte })
        const part = yield* object.listPart(connection, upload)
        yield* object.completeUpload(connection, { ...upload, part, expect: Absent() })
        expect(Option.getOrThrow(yield* object.head(connection, b)).size).toBe(3)
        yield* object.abortUpload(connection, upload)
      }).pipe(Effect.provide(layer))
    )

    it.effect("proves header support and leaves no probe object", () =>
      Effect.gen(function* () {
        const [object, memory] = [yield* ObjectRepository, yield* S3Memory]
        yield* memory.configure(endpoint, { ifMatch: ConditionMode.IGNORED })
        const guard = { copySourceIfMatch: "proven", putIfNoneMatch: "proven", deleteIfMatch: "unsupported" }
        expect(yield* object.probe(connection, bucket)).toEqual(guard)
        expect(yield* object.guard(connection, bucket)).toEqual(guard)
        expect(yield* memory.key(endpoint, bucket)).toEqual([])
        expect((yield* object.write(connection, create)).guarded).toBe(true)
      }).pipe(Effect.provide(layer))
    )

    it.effect("maps provider failures and locates one object through equal endpoints", () =>
      Effect.gen(function* () {
        const [object, memory] = [yield* ObjectRepository, yield* S3Memory]
        expect((yield* object.bucket(connection)).map((item) => item.name)).toEqual([bucket])
        yield* object.browse(connection, bucket)
        expect((yield* memory.call).at(-1)).toMatchObject({ operation: "listObject" })
        const absent = yield* Effect.flip(object.browse(connection, BucketName.make("absent")))
        expect(absent).toMatchObject({ _tag: "ProviderError", reason: "no-such-bucket" })
        yield* memory.configure(endpoint, { denied: ["headObject"] })
        const error = yield* Effect.flip(object.head(connection, a))
        expect(error).toMatchObject({ _tag: "ProviderError", reason: "access-denied", status: 403 })
        const upper = { ...connection, endpoint: `${endpoint.toUpperCase()}:443/` }
        expect(object.locate(upper, a)).toBe(object.locate(connection, a))
        expect(object.locate(connection, b)).not.toBe(object.locate(connection, a))
      }).pipe(Effect.provide(layer))
    )
  })
}
