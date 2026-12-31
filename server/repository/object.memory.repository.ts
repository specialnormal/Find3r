import { Effect, Layer, Option, Schedule, Stream } from "effect"

import { ProviderReason } from "@/shared/config/error.config"
import { ListingLimit } from "@/shared/config/listing.config"
import { GuardState } from "@/shared/config/remote.config"
import { IsRefusalReason, IsTransientReason, RetryConfig } from "@/shared/config/retry.config"
import { ObjectChanged, ObjectConflict, ObjectNotFound, ProviderError } from "@/shared/dto/error.dto"
import { KeyPrefix, type BucketName, type ObjectKey } from "@/shared/dto/key.dto"
import type { Guard } from "@/shared/dto/remote.dto"

import { S3, type S3Error } from "../adapter/s3.adapter"
import { ConditionMode, S3Memory, S3MemoryLayer } from "../adapter/s3.memory.adapter"
import { KeyIdentity, type Connection } from "../entity/connection.entity"
import { IsVersion, ReadCondition, type ObjectAddress, type ObjectHead, type Version } from "../entity/object.entity"
import { ObjectRepository, type Attempt, type Expectation } from "./object.repository"

const toProviderError = ({ detail, reason, status }: S3Error) =>
  new ProviderError({ reason, detail, status: status ?? null })

const plainly: Attempt = (request) => request

const unknown: Guard = {
  copySourceIfMatch: GuardState.UNKNOWN,
  putIfNoneMatch: GuardState.UNKNOWN,
  deleteIfMatch: GuardState.UNKNOWN
}

/**
 * The repository's contract over the in-memory S3, so usecase tests can steer providers through `S3Memory`.
 * `probe` reads the switches instead of sending the real probe requests.
 */
const retryRead = <A, R>(effect: Effect.Effect<A, S3Error, R>): Effect.Effect<A, S3Error, R> =>
  effect.pipe(
    Effect.retry({
      schedule: Schedule.recurs(RetryConfig.ATTEMPTS - 1),
      while: ({ reason, status }) => IsTransientReason(reason, status)
    })
  )

const retryRefused = <A, R>(effect: Effect.Effect<A, S3Error, R>): Effect.Effect<A, S3Error, R> =>
  effect.pipe(
    Effect.retry({
      schedule: Schedule.recurs(RetryConfig.ATTEMPTS - 1),
      while: ({ reason, status }) => IsRefusalReason(reason, status)
    })
  )

const make = Effect.gen(function* () {
  const raw = yield* S3
  const memory = yield* S3Memory
  const known = new Map<string, Guard>()

  const slot = ({ remoteId }: Connection, bucket: BucketName) => `${remoteId}/${bucket}`
  const guardOf = (connection: Connection, bucket: BucketName) => known.get(slot(connection, bucket)) ?? unknown
  const learn = (connection: Connection, bucket: BucketName, name: keyof Guard, state: GuardState) =>
    Effect.sync(() => {
      known.set(slot(connection, bucket), { ...guardOf(connection, bucket), [name]: state })
    })

  const mappedHead = (effect: Effect.Effect<ObjectHead, S3Error>) =>
    effect.pipe(
      Effect.asSome,
      Effect.catch((error) =>
        error.reason === ProviderReason.NO_SUCH_KEY ? Effect.succeedNone : Effect.fail(toProviderError(error))
      )
    )
  const head = (connection: Connection, address: ObjectAddress) =>
    mappedHead(retryRead(raw.headObject(connection, address)))
  const plainHead = (connection: Connection, address: ObjectAddress) => mappedHead(raw.headObject(connection, address))

  /**
   * Checks with HEAD, then sends the request with its condition. A refused header is remembered, checked by HEAD
   * again and dropped. A failed condition is a change, and is never retried without the header.
   */
  const guarded = <A, E1, E2, E3>(
    connection: Connection,
    bucket: BucketName,
    name: keyof Guard,
    check: Effect.Effect<void, E1>,
    changed: E2,
    attempt: Attempt<E3>,
    send: (conditional: boolean) => Effect.Effect<A, S3Error>
  ): Effect.Effect<A & { readonly guarded: boolean }, E1 | E2 | E3 | ProviderError> =>
    Effect.gen(function* () {
      const request = (conditional: boolean) => attempt(Effect.mapError(send(conditional), toProviderError))
      yield* check
      const conditional = guardOf(connection, bucket)[name] !== GuardState.UNSUPPORTED
      const result = yield* request(conditional).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const reason = error instanceof ProviderError ? error.reason : undefined
            if (reason === ProviderReason.CONDITION_UNSUPPORTED) {
              yield* learn(connection, bucket, name, GuardState.UNSUPPORTED)
              yield* check
              return yield* request(false)
            }
            if (reason !== ProviderReason.PRECONDITION_FAILED) return yield* Effect.fail(error)
            yield* learn(connection, bucket, name, GuardState.PROVEN)
            return yield* Effect.fail(changed)
          })
        )
      )
      return { ...result, guarded: guardOf(connection, bucket)[name] === GuardState.PROVEN }
    })

  /** Replace has no conditional header of its own, so only Absent can be enforced by the provider. */
  const written = <A, E>(
    connection: Connection,
    address: ObjectAddress,
    expect: Expectation,
    attempt: Attempt<E>,
    send: (ifNoneMatch: { readonly ifNoneMatch?: true }) => Effect.Effect<A, S3Error>
  ) => {
    const conflict = new ObjectConflict({ key: address.key })
    const changed = new ObjectChanged({ key: address.key })
    if (expect._tag === "Present") {
      return Effect.gen(function* () {
        const found = Option.getOrUndefined(yield* plainHead(connection, address))
        if (!found || !IsVersion(expect.version, found)) return yield* changed
        const result = yield* attempt(Effect.mapError(send({}), toProviderError))
        return { ...result, guarded: false }
      })
    }
    const check = Effect.flatMap(plainHead(connection, address), (found) =>
      Option.isSome(found) ? Effect.fail(conflict) : Effect.void
    )
    return guarded(connection, address.bucket, "putIfNoneMatch", check, conflict, attempt, (conditional) =>
      send(conditional ? { ifNoneMatch: true } : {})
    )
  }

  const sourceCheck = Effect.fnUntraced(function* (connection: Connection, source: ObjectAddress, version: Version) {
    const found = yield* plainHead(connection, source)
    if (Option.isNone(found)) return yield* new ObjectNotFound({ key: source.key })
    if (!IsVersion(version, found.value)) return yield* new ObjectChanged({ key: source.key })
  })

  const page = (
    connection: Connection,
    input: { bucket: BucketName; prefix: KeyPrefix; delimiter: boolean; cursor?: string }
  ) => Effect.mapError(retryRead(raw.listObject(connection, { ...input, limit: ListingLimit.PAGE })), toProviderError)

  const readable = (key: ObjectKey) => (error: S3Error) => {
    if (error.reason === ProviderReason.NO_SUCH_KEY) return new ObjectNotFound({ key })
    if (error.reason === ProviderReason.PRECONDITION_FAILED) return new ObjectChanged({ key })
    return toProviderError(error)
  }

  return ObjectRepository.of({
    bucket: (connection) => Effect.mapError(retryRead(raw.listBucket(connection)), toProviderError),
    browse: (connection, bucket) =>
      retryRead(raw.listObject(connection, { bucket, prefix: KeyPrefix.make(""), delimiter: true, limit: 1 })).pipe(
        Effect.mapError(toProviderError),
        Effect.asVoid
      ),
    page,
    enumerate: (connection, input) =>
      Stream.paginate(Option.none<string>(), (cursor) =>
        page(connection, {
          ...input,
          delimiter: false,
          ...(Option.isSome(cursor) ? { cursor: cursor.value } : {})
        }).pipe(Effect.map((found) => [found.object, Option.map(found.cursor, Option.some)] as const))
      ),
    head,
    read: (connection, { show = false, version, ...input }) =>
      retryRead(raw.getObject(connection, { ...input, ...(version ? ReadCondition(version, show) : {}) })).pipe(
        Effect.mapBoth({
          onFailure: readable(input.key),
          onSuccess: (found) => ({ ...found, body: Stream.mapError(found.body, toProviderError) })
        }),
        Effect.filterOrFail(
          ({ head: sent }) => !version || IsVersion(version, sent),
          () => new ObjectChanged({ key: input.key })
        )
      ),
    write: (connection, { attempt, byte, expect, header, ...address }) =>
      written(connection, address, expect, attempt ?? plainly, (condition) =>
        raw.putObject(connection, { ...address, byte, header, ...condition })
      ),
    copy: (connection, { attempt, expect, source, target, version }) =>
      guarded(
        connection,
        source.bucket,
        "copySourceIfMatch",
        sourceCheck(connection, source, version),
        new ObjectChanged({ key: source.key }),
        attempt ?? plainly,
        (conditional) =>
          raw.copyObject(connection, { source, target, ...(conditional ? { sourceIfMatch: version.etag ?? "" } : {}) })
      ).pipe((send) =>
        Effect.gen(function* () {
          // One 412 cannot say which of two conditions failed, so the destination relies on its HEAD here.
          const found = Option.getOrUndefined(yield* plainHead(connection, target))
          if (expect._tag === "Absent" && found) return yield* new ObjectConflict({ key: target.key })
          if (expect._tag === "Present" && !(found && IsVersion(expect.version, found))) {
            return yield* new ObjectChanged({ key: target.key })
          }
          return yield* send
        })
      ),
    remove: (connection, { accept, attempt, version, ...address }) =>
      Effect.gen(function* () {
        if (Option.isNone(yield* plainHead(connection, address))) return { guarded: true }
        const changed = new ObjectChanged({ key: address.key })
        const check = Effect.gen(function* () {
          const found = Option.getOrUndefined(yield* plainHead(connection, address))
          if (found && !IsVersion(version, found)) return yield* changed
          if (found && accept) yield* accept(found)
        })
        return yield* guarded(
          connection,
          address.bucket,
          "deleteIfMatch",
          check,
          changed,
          attempt ?? plainly,
          (conditional) =>
            Effect.as(
              raw.deleteObject(connection, { ...address, ...(conditional ? { ifMatch: version.etag ?? "" } : {}) }),
              {}
            )
        )
      }),
    createUpload: (connection, input) => Effect.mapError(raw.createUpload(connection, input), toProviderError),
    uploadPart: (connection, input) =>
      Effect.mapError(retryRefused(raw.uploadPart(connection, input)), toProviderError),
    copyPart: (connection, { version, ...input }) =>
      guarded(
        connection,
        input.source.bucket,
        "copySourceIfMatch",
        sourceCheck(connection, input.source, version),
        new ObjectChanged({ key: input.source.key }),
        plainly,
        (conditional) =>
          retryRefused(
            raw.copyPart(connection, { ...input, ...(conditional ? { sourceIfMatch: version.etag ?? "" } : {}) })
          )
      ).pipe(Effect.map(({ etag, number, size }) => ({ etag, number, size }))),
    listPart: (connection, upload) => Effect.mapError(retryRead(raw.listPart(connection, upload)), toProviderError),
    completeUpload: (connection, { attempt, expect, part, ...upload }) =>
      written(connection, upload, expect, attempt ?? plainly, (condition) =>
        raw.completeUpload(connection, { ...upload, part, ...condition })
      ),
    abortUpload: (connection, upload) =>
      Effect.mapError(retryRefused(raw.abortUpload(connection, upload)), toProviderError),
    guard: (connection, bucket) => Effect.sync(() => guardOf(connection, bucket)),
    probe: (connection, bucket) =>
      Effect.gen(function* () {
        yield* Effect.mapError(retryRead(raw.headBucket(connection, bucket)), toProviderError)
        const { ifMatch, ifNoneMatch, sourceIfMatch } = yield* memory.setting(connection.endpoint)
        const state = (mode: ConditionMode) =>
          mode === ConditionMode.ENFORCED ? GuardState.PROVEN : GuardState.UNSUPPORTED
        const guard = {
          copySourceIfMatch: state(sourceIfMatch),
          putIfNoneMatch: state(ifNoneMatch),
          deleteIfMatch: state(ifMatch)
        }
        known.set(slot(connection, bucket), guard)
        return guard
      }),
    locate: (server, { bucket, key }) => `${new URL(server.endpoint).origin}/${bucket}/${KeyIdentity(server)(key)}`
  })
})

/** Provides `ObjectRepository` with the `S3Memory` that steers it. */
export const ObjectMemoryLayer = Layer.effect(ObjectRepository, make).pipe(Layer.provideMerge(S3MemoryLayer))
