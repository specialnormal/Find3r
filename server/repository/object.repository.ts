import { Context, Data, Effect, Layer, Option, Random, Result, Schedule, Stream, type Scope } from "effect"

import { ProviderReason } from "@/shared/config/error.config"
import { ListingLimit } from "@/shared/config/listing.config"
import { GuardState } from "@/shared/config/remote.config"
import { RetryConfig } from "@/shared/config/retry.config"
import { ObjectChanged, ObjectConflict, ObjectNotFound, ProviderError } from "@/shared/dto/error.dto"
import { KeyPrefix, ObjectKey, type BucketName } from "@/shared/dto/key.dto"
import type { Guard } from "@/shared/dto/remote.dto"

import { S3, type S3Error, type S3Interface } from "../adapter/s3.adapter"
import { KeyIdentity, type Connection, type ServerKind } from "../entity/connection.entity"
import {
  IsVersion,
  ReadCondition,
  type ByteRange,
  type ObjectAddress,
  type ObjectEntry,
  type ObjectHead,
  type ObjectHeader,
  type UploadAddress,
  type UploadedPart,
  type Version
} from "../entity/object.entity"
import { ToProviderError, ToReadError } from "./object.mapper"

/** What must be at the destination for a write to go ahead. There is no way to say "whatever is there". */
export type Expectation = Data.TaggedEnum<{
  /** Nothing. Otherwise `ObjectConflict`. */
  Absent: {}
  /** Exactly the object the user agreed to replace. Otherwise `ObjectChanged`. */
  Present: { readonly version: Version }
}>
export const Expectation = Data.taggedEnum<Expectation>()

/**
 * Runs around each request that changes an object, and around nothing else. The looks before it are outside, so a
 * caller learns the one thing a failure cannot tell: whether something was sent. What it refuses with stops the request.
 */
export interface Attempt<E = never> {
  <A>(request: Effect.Effect<A, ProviderError>): Effect.Effect<A, ProviderError | E>
}

export interface Receipt {
  readonly etag: string
  /** The bucket is proven to enforce this condition. False means another writer could have slipped in after the HEAD. */
  readonly guarded: boolean
}

export interface ObjectPage {
  readonly object: ReadonlyArray<ObjectEntry>
  readonly folder: ReadonlyArray<ObjectKey>
  readonly cursor: Option.Option<string>
}

export interface ObjectBody {
  readonly head: ObjectHead
  readonly length: number
  /** Fails unless exactly `length` bytes arrive. */
  readonly body: Stream.Stream<Uint8Array, ProviderError>
}

export interface CopyInput<E = never> {
  readonly source: ObjectAddress
  /** The source must still be this version, otherwise `ObjectChanged` names the source. */
  readonly version: Version
  readonly target: ObjectAddress
  /** Checked with HEAD only, because one 412 cannot say which condition failed. `guarded` is about the source. */
  readonly expect: Expectation
  readonly attempt?: Attempt<E>
}

type WriteFailure = ProviderError | ObjectConflict | ObjectChanged

/**
 * Objects in domain terms, over the S3 adapter.
 *
 * Every write and delete takes the state the caller relied on and protects it the same way: a fresh HEAD, then
 * the request with its conditional header. When the provider rejects the header itself (400 or 501), that header
 * is recorded as unsupported for the remote and bucket, the HEAD is repeated and the request is sent without it.
 * A 412 always means changed and never drops the condition. Support is remembered for the life of the process.
 *
 * A `ProviderError` with reason `timeout` means the outcome is unknown, unless `attempt` never ran. Check with `head`
 * before trying again.
 */
export interface ObjectRepositoryInterface {
  readonly bucket: (
    connection: Connection
  ) => Effect.Effect<
    ReadonlyArray<{ readonly name: BucketName; readonly createdEpoch: Option.Option<number> }>,
    ProviderError
  >
  /**
   * Confirms that the files of this bucket can be listed, by asking for one. HEAD of a bucket would not do: Backblaze
   * wants another right for it, and a refused HEAD has no body that says why.
   */
  readonly browse: (connection: Connection, bucket: BucketName) => Effect.Effect<void, ProviderError>
  /** One page of up to 1,000 entries in provider order. */
  readonly page: (
    connection: Connection,
    input: {
      readonly bucket: BucketName
      readonly prefix: KeyPrefix
      readonly delimiter: boolean
      readonly cursor?: string
    }
  ) => Effect.Effect<ObjectPage, ProviderError>
  /** Every object under a prefix, markers included, read page by page as the consumer pulls. Has no cap. */
  readonly enumerate: (
    connection: Connection,
    input: { readonly bucket: BucketName; readonly prefix: KeyPrefix }
  ) => Stream.Stream<ObjectEntry, ProviderError>
  /** None when absent. Always asks the provider. */
  readonly head: (
    connection: Connection,
    address: ObjectAddress
  ) => Effect.Effect<Option.Option<ObjectHead>, ProviderError>
  /**
   * With `version`, fails with `ObjectChanged` when the object is no longer that one. `show` is for bytes that are only
   * shown or given to a person: then a weak ETag is not sent as a condition, because no
   * weak one may match (RFC 9110 13.1.1). The version of the answer is compared in any case.
   */
  readonly read: (
    connection: Connection,
    input: ObjectAddress & { readonly range?: ByteRange; readonly version?: Version; readonly show?: boolean }
  ) => Effect.Effect<ObjectBody, ProviderError | ObjectNotFound | ObjectChanged, Scope.Scope>
  readonly write: <E = never>(
    connection: Connection,
    input: ObjectAddress & {
      readonly byte: Uint8Array
      readonly header: ObjectHeader
      readonly expect: Expectation
      readonly attempt?: Attempt<E>
    }
  ) => Effect.Effect<Receipt, WriteFailure | E>
  /** One request, so at most 5 GB. Larger copies use `createUpload` and `copyPart`. */
  readonly copy: <E = never>(
    connection: Connection,
    input: CopyInput<E>
  ) => Effect.Effect<Receipt, WriteFailure | ObjectNotFound | E>
  /**
   * Deletes the object only while it is this version. An absent object succeeds with `guarded: true`. `accept` sees
   * the very HEAD that the delete relies on, and its failure keeps the object.
   */
  readonly remove: <E = never>(
    connection: Connection,
    input: ObjectAddress & {
      readonly version: Version
      readonly accept?: (head: ObjectHead) => Effect.Effect<void, E>
      readonly attempt?: Attempt<E>
    }
  ) => Effect.Effect<{ readonly guarded: boolean }, ProviderError | ObjectChanged | E>
  readonly createUpload: (
    connection: Connection,
    input: ObjectAddress & { readonly header: ObjectHeader }
  ) => Effect.Effect<UploadAddress, ProviderError>
  readonly uploadPart: (
    connection: Connection,
    input: UploadAddress & { readonly number: number; readonly byte: Uint8Array }
  ) => Effect.Effect<UploadedPart, ProviderError>
  /** Copies a range inside one remote. The source must still be this version. */
  readonly copyPart: (
    connection: Connection,
    input: {
      readonly source: ObjectAddress
      readonly version: Version
      readonly target: UploadAddress
      readonly number: number
      readonly range: ByteRange
    }
  ) => Effect.Effect<UploadedPart, ProviderError | ObjectNotFound | ObjectChanged>
  readonly listPart: (
    connection: Connection,
    upload: UploadAddress
  ) => Effect.Effect<ReadonlyArray<UploadedPart>, ProviderError>
  readonly completeUpload: <E = never>(
    connection: Connection,
    input: UploadAddress & {
      readonly part: ReadonlyArray<UploadedPart>
      readonly expect: Expectation
      readonly attempt?: Attempt<E>
    }
  ) => Effect.Effect<Receipt, WriteFailure | E>
  /** Succeeds when the upload is already gone. */
  readonly abortUpload: (connection: Connection, upload: UploadAddress) => Effect.Effect<void, ProviderError>
  /** What is known so far. Contacts nobody. */
  readonly guard: (connection: Connection, bucket: BucketName) => Effect.Effect<Guard>
  /** Proves each header with a false condition on a temporary object, which it always deletes again. */
  readonly probe: (connection: Connection, bucket: BucketName) => Effect.Effect<Guard, ProviderError>
  /**
   * The object's address with scheme, host, port, bucket and key normalized, the key by `KeyIdentity`. Equal text means the same object,
   * even through two remotes. Different text does not prove two objects.
   */
  readonly locate: (server: ServerKind, address: ObjectAddress) => string
}

export class ObjectRepository extends Context.Service<ObjectRepository, ObjectRepositoryInterface>()(
  "find3r/ObjectRepository"
) {}

/** Requests that can carry a condition. A provider may honour a header on one and ignore it on another. */
const guardOf = {
  copySourceIfMatch: ["copyObject", "copyPart"],
  putIfNoneMatch: ["putObject", "completeUpload"],
  deleteIfMatch: ["deleteObject"]
} as const satisfies Record<keyof Guard, ReadonlyArray<keyof S3Interface>>
type Guarded = (typeof guardOf)[keyof Guard][number]

/** Shaped like a real ETag, so that a provider refuses the condition and not the syntax. */
const falseEtag = `"${"0".repeat(32)}"`

/** No version of an object lacks an ETag, so an empty one matches nothing. */
const etagOf = ({ etag }: Version) => etag ?? ""
const plainly: Attempt = (request) => request

const make = Effect.gen(function* () {
  const s3 = yield* S3
  const known = new Map<string, GuardState>()

  /** The endpoint is part of the name, because an edited remote may point at another provider. */
  const slot = ({ endpoint, remoteId }: Connection, bucket: BucketName, operation: Guarded) =>
    [remoteId, endpoint, bucket, operation].join(" ")
  const stateOf = (connection: Connection, bucket: BucketName, operation: Guarded) =>
    known.get(slot(connection, bucket, operation)) ?? GuardState.UNKNOWN
  const learn = (connection: Connection, bucket: BucketName, operation: Guarded, state: GuardState) =>
    Effect.sync(() => {
      known.set(slot(connection, bucket, operation), state)
    })
  const guard = (connection: Connection, bucket: BucketName): Guard => {
    const merge = (name: keyof Guard) => {
      const state = guardOf[name].map((operation) => stateOf(connection, bucket, operation))
      if (state.includes(GuardState.UNSUPPORTED)) return GuardState.UNSUPPORTED
      return state.includes(GuardState.UNKNOWN) ? GuardState.UNKNOWN : GuardState.PROVEN
    }
    return {
      copySourceIfMatch: merge("copySourceIfMatch"),
      putIfNoneMatch: merge("putIfNoneMatch"),
      deleteIfMatch: merge("deleteIfMatch")
    }
  }

  const head = (connection: Connection, address: ObjectAddress) =>
    s3.headObject(connection, address).pipe(
      Effect.asSome,
      Effect.catch((error) =>
        error.reason === ProviderReason.NO_SUCH_KEY ? Effect.succeedNone : Effect.fail(ToProviderError(error))
      )
    )

  /**
   * Checks with HEAD, then sends the request with its condition. When the header itself is refused, it checks again
   * and sends without it. A failed condition is a change, and is never retried without the header.
   */
  const guarded = Effect.fnUntraced(function* <A, E1, E2, E3>(
    connection: Connection,
    bucket: BucketName,
    operation: Guarded,
    check: Effect.Effect<void, E1>,
    changed: E2,
    attempt: Attempt<E3>,
    send: (conditional: boolean) => Effect.Effect<A, S3Error>
  ) {
    const request = (conditional: boolean) => attempt(Effect.mapError(send(conditional), ToProviderError))
    yield* check
    const conditional = stateOf(connection, bucket, operation) !== GuardState.UNSUPPORTED
    const sent = yield* Effect.result(request(conditional))
    let result: A
    if (Result.isSuccess(sent)) result = sent.success
    else {
      const error = sent.failure
      const reason = error instanceof ProviderError ? error.reason : undefined
      if (conditional && reason === ProviderReason.CONDITION_UNSUPPORTED) {
        yield* check
        result = yield* request(false)
        // Only now is it certain that the header was the problem.
        yield* learn(connection, bucket, operation, GuardState.UNSUPPORTED)
      } else {
        if (reason !== ProviderReason.PRECONDITION_FAILED) return yield* Effect.fail(error)
        if (conditional) yield* learn(connection, bucket, operation, GuardState.PROVEN)
        return yield* Effect.fail(changed)
      }
    }
    return { result, guarded: stateOf(connection, bucket, operation) === GuardState.PROVEN }
  })

  const targetCheck = Effect.fnUntraced(function* (
    connection: Connection,
    { bucket, key }: ObjectAddress,
    expect: Expectation
  ) {
    const found = Option.getOrUndefined(yield* head(connection, { bucket, key }))
    if (expect._tag === "Absent") return found ? yield* new ObjectConflict({ key }) : undefined
    if (!found || !IsVersion(expect.version, found)) return yield* new ObjectChanged({ key })
  })

  const sourceCheck = Effect.fnUntraced(function* (
    connection: Connection,
    { bucket, key }: ObjectAddress,
    version: Version
  ) {
    const found = yield* head(connection, { bucket, key })
    if (Option.isNone(found)) return yield* new ObjectNotFound({ key })
    if (!IsVersion(version, found.value)) return yield* new ObjectChanged({ key })
    return found.value
  })

  /** A replacement has no conditional header in the contract, so only Absent can be enforced by the provider. */
  const written = Effect.fnUntraced(function* <E>(
    connection: Connection,
    operation: "putObject" | "completeUpload",
    address: ObjectAddress,
    expect: Expectation,
    attempt: Attempt<E>,
    send: (condition: { readonly ifNoneMatch?: true }) => Effect.Effect<{ readonly etag: string }, S3Error>
  ) {
    const check = targetCheck(connection, address, expect)
    if (expect._tag === "Present") {
      yield* check
      return { ...(yield* attempt(Effect.mapError(send({}), ToProviderError))), guarded: false }
    }
    const conflict = new ObjectConflict({ key: address.key })
    const { guarded: proven, result } = yield* guarded(
      connection,
      address.bucket,
      operation,
      check,
      conflict,
      attempt,
      (conditional) => send(conditional ? { ifNoneMatch: true } : {})
    )
    return { ...result, guarded: proven }
  })

  const page: ObjectRepositoryInterface["page"] = (connection, input) =>
    Effect.mapError(s3.listObject(connection, { ...input, limit: ListingLimit.PAGE }), ToProviderError)

  /** Sends a condition that is false. Only a provider that enforces it refuses. */
  const prove = (
    connection: Connection,
    bucket: BucketName,
    operation: Guarded,
    send: Effect.Effect<unknown, S3Error>
  ) =>
    send.pipe(
      Effect.as(GuardState.UNSUPPORTED),
      Effect.catch((error) => {
        if (error.reason === ProviderReason.PRECONDITION_FAILED) return Effect.succeed(GuardState.PROVEN)
        if (error.reason === ProviderReason.CONDITION_UNSUPPORTED) return Effect.succeed(GuardState.UNSUPPORTED)
        return Effect.fail(error)
      }),
      Effect.flatMap((state) => learn(connection, bucket, operation, state))
    )

  /** Removes what only this probe can have written, so repeating it is safe. */
  const sweep = <A>(effect: Effect.Effect<A, S3Error>) =>
    effect.pipe(
      Effect.retry({
        schedule: Schedule.exponential(RetryConfig.BACKOFF_MILLIS).pipe(Schedule.jittered),
        times: RetryConfig.ATTEMPTS - 1
      }),
      Effect.exit
    )

  const probe = Effect.fnUntraced(function* (connection: Connection, bucket: BucketName) {
    const serial = yield* Effect.replicateEffect(Random.nextIntBetween(0, 0xffff_ffff), 4)
    const name = `.find3r-probe-${serial.map((part) => part.toString(16).padStart(8, "0")).join("")}`
    const source = { bucket, key: ObjectKey.make(name) }
    const target = { bucket, key: ObjectKey.make(`${name}-copy`) }
    const content = { byte: new TextEncoder().encode("find3r"), header: { metadata: {} } }

    const multipart = Effect.acquireUseRelease(
      s3.createUpload(connection, { ...source, header: content.header }),
      Effect.fnUntraced(function* (upload) {
        const part = yield* s3.uploadPart(connection, { ...upload, number: 1, byte: content.byte })
        const range = { start: 0, end: content.byte.length - 1 }
        // Amazon refuses a range of so small a source, whatever the condition says.
        const copy = { source, target: upload, number: 2, range, whole: true, sourceIfMatch: falseEtag } as const
        yield* prove(connection, bucket, "copyPart", s3.copyPart(connection, copy))
        const complete = s3.completeUpload(connection, { ...upload, part: [part], ifNoneMatch: true })
        yield* prove(connection, bucket, "completeUpload", complete)
      }),
      (upload) => Effect.flatten(sweep(s3.abortUpload(connection, upload)))
    )

    yield* Effect.acquireUseRelease(
      Effect.void,
      Effect.fnUntraced(function* () {
        yield* s3.putObject(connection, { ...source, ...content })
        const again = s3.putObject(connection, { ...source, ...content, ifNoneMatch: true })
        yield* prove(connection, bucket, "putObject", again)
        const copy = s3.copyObject(connection, { source, target, sourceIfMatch: falseEtag })
        yield* prove(connection, bucket, "copyObject", copy)
        yield* multipart
        const remove = s3.deleteObject(connection, { ...source, ifMatch: falseEtag })
        yield* prove(connection, bucket, "deleteObject", remove)
      }),
      Effect.fnUntraced(function* () {
        const swept = yield* Effect.forEach([source, target], (address) => sweep(s3.deleteObject(connection, address)))
        yield* Effect.all(swept)
      })
    )
    return guard(connection, bucket)
  })

  return ObjectRepository.of({
    bucket: (connection) => Effect.mapError(s3.listBucket(connection), ToProviderError),
    browse: (connection, bucket) =>
      s3
        .listObject(connection, { bucket, prefix: KeyPrefix.make(""), delimiter: true, limit: 1 })
        .pipe(Effect.mapError(ToProviderError), Effect.asVoid),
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
      s3.getObject(connection, { ...input, ...(version ? ReadCondition(version, show) : {}) }).pipe(
        Effect.mapBoth({
          onFailure: ToReadError(input.key),
          onSuccess: (found) => ({ ...found, body: Stream.mapError(found.body, ToProviderError) })
        }),
        // The condition may be missing or ignored, and it does not cover metadata.
        Effect.filterOrFail(
          ({ head: sent }) => !version || IsVersion(version, sent),
          () => new ObjectChanged({ key: input.key })
        )
      ),
    write: (connection, { attempt, byte, expect, header, ...address }) =>
      written(connection, "putObject", address, expect, attempt ?? plainly, (condition) =>
        s3.putObject(connection, { ...address, byte, header, ...condition })
      ),
    copy: (connection, { attempt, expect, source, target, version }) =>
      guarded(
        connection,
        source.bucket,
        "copyObject",
        Effect.andThen(targetCheck(connection, target, expect), sourceCheck(connection, source, version)),
        new ObjectChanged({ key: source.key }),
        attempt ?? plainly,
        (conditional) =>
          s3.copyObject(connection, { source, target, ...(conditional ? { sourceIfMatch: etagOf(version) } : {}) })
      ).pipe(Effect.map(({ guarded: proven, result }) => ({ ...result, guarded: proven }))),
    remove: (connection, { accept, attempt, version, ...address }) => {
      const changed = new ObjectChanged({ key: address.key })
      // An object that is already gone stops here as a success, since there is nothing left to protect.
      const check = Effect.flatMap(sourceCheck(connection, address, version), (found) =>
        accept ? accept(found) : Effect.void
      )
      return guarded(connection, address.bucket, "deleteObject", check, changed, attempt ?? plainly, (conditional) =>
        s3.deleteObject(connection, { ...address, ...(conditional ? { ifMatch: etagOf(version) } : {}) })
      ).pipe(
        Effect.map(({ guarded: proven }) => ({ guarded: proven })),
        Effect.catchTag("ObjectNotFound", () => Effect.succeed({ guarded: true }))
      )
    },
    createUpload: (connection, input) => Effect.mapError(s3.createUpload(connection, input), ToProviderError),
    uploadPart: (connection, input) => Effect.mapError(s3.uploadPart(connection, input), ToProviderError),
    copyPart: (connection, { version, ...input }) =>
      guarded(
        connection,
        input.source.bucket,
        "copyPart",
        sourceCheck(connection, input.source, version),
        new ObjectChanged({ key: input.source.key }),
        plainly,
        (conditional) =>
          s3.copyPart(connection, { ...input, ...(conditional ? { sourceIfMatch: etagOf(version) } : {}) })
      ).pipe(Effect.map(({ result }) => result)),
    listPart: (connection, upload) => Effect.mapError(s3.listPart(connection, upload), ToProviderError),
    completeUpload: (connection, { attempt, expect, part, ...upload }) =>
      written(connection, "completeUpload", upload, expect, attempt ?? plainly, (condition) =>
        s3.completeUpload(connection, { ...upload, part, ...condition })
      ),
    abortUpload: (connection, upload) => Effect.mapError(s3.abortUpload(connection, upload), ToProviderError),
    guard: (connection, bucket) => Effect.sync(() => guard(connection, bucket)),
    probe: (connection, bucket) => Effect.mapError(probe(connection, bucket), ToProviderError),
    locate: (server, { bucket, key }) => {
      const { origin, pathname } = new URL(server.endpoint)
      return `${origin}${pathname.replace(/\/+$/, "")}/${bucket}/${KeyIdentity(server)(key)}`
    }
  })
})

/** Provide it once: guard support is remembered inside. */
export const ObjectLayer = Layer.effect(ObjectRepository, make)
