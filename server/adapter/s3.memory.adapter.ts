import { Clock, Context, Effect, Layer, Option, Redacted, Stream } from "effect"

import { ProviderReason } from "@/shared/config/error.config"
import { ListingLimit } from "@/shared/config/listing.config"
import { TransferLimit } from "@/shared/config/transfer.config"
import type { ValueOf } from "@/shared/config/value.config"
import { KeyOrder, NormalKey, ObjectKey, type BucketName } from "@/shared/dto/key.dto"

import type { Connection } from "../entity/connection.entity"
import type { ObjectAddress, ObjectHead, ObjectHeader, UploadAddress, UploadedPart } from "../entity/object.entity"
import { S3, S3Error, type S3Interface } from "./s3.adapter"

export type S3Operation = keyof S3Interface

/** How the provider treats a conditional header. */
export const ConditionMode = {
  ENFORCED: "enforced",
  /** Fails any request that carries the header, even when the condition holds. */
  REFUSED: "refused",
  /** Accepts the header and does nothing with it. This is the dangerous kind. */
  IGNORED: "ignored"
} as const
export type ConditionMode = ValueOf<typeof ConditionMode>

/** How a provider answers metadata that is not ASCII. It matters only over the wire, see `WireMemoryLayer`. */
export const MetadataForm = {
  /** The bytes that were sent. */
  RAW: "raw",
  /** Cloudflare R2: RFC 2047 words of UTF-8 in Q form, one for each word of the text. */
  WORD_Q: "word-q",
  /** Amazon: takes the bytes for Latin-1, and answers that text as RFC 2047 words of UTF-8 in Base64. */
  WORD_B: "word-b"
} as const
export type MetadataForm = ValueOf<typeof MetadataForm>

/** One provider's behaviour. The defaults are a strict AWS. */
export interface S3MemorySetting {
  /** Most entries per page, whatever the caller asks for. */
  readonly pageSize: number
  readonly region: string
  /** False for providers whose wrong-region answer does not name the right one, so it cannot be learned. */
  readonly regionHint: boolean
  /** Only this access key works. Undefined accepts any. */
  readonly accessKeyId: string | undefined
  /** Fail with 403. */
  readonly denied: ReadonlyArray<S3Operation>
  /** Fail with 501. */
  readonly missing: ReadonlyArray<S3Operation>
  readonly sourceIfMatch: ConditionMode
  readonly ifNoneMatch: ConditionMode
  readonly ifMatch: ConditionMode
  /** Status for a refused header: 400 or 501. */
  readonly refusedStatus: number
  /** Answer 200 with an error body and change nothing. */
  readonly errorInSuccess: ReadonlyArray<S3Operation>
  /** Close `getObject` bodies one byte early. */
  readonly shortBody: boolean
  /** Answers a range with the whole object. */
  readonly rangeIgnored: boolean
  /** Lists the whole bucket, whatever prefix was asked for. */
  readonly prefixIgnored: boolean
  /** `getObject` honours If-Match. */
  readonly readIfMatch: boolean
  /** As RFC 9110 13.1.1 wants it: a weak ETag matches nothing in If-Match, not even itself. */
  readonly strongMatch: boolean
  readonly copyLimit: number
  readonly partMinimum: number
  /** A range is copied only from a source larger than this. */
  readonly rangeMinimum: number
  /** Two spellings of one text are one object, as at Cloudflare R2. It is listed as it was last written. */
  readonly foldKey: boolean
  readonly metadata: MetadataForm
}

export interface S3Call {
  readonly operation: S3Operation
  readonly endpoint: string
  /** The key written, read or deleted, or the listed prefix. Empty for bucket calls. */
  readonly target: string
  /** 2 when the region had to be learned first. */
  readonly attempt: number
}

export interface S3Fault {
  /** Calls that succeed first. 0 fails the next one. */
  readonly after: number
  /** Count and fail only these. Every operation by default. */
  readonly operation?: ReadonlyArray<S3Operation>
  readonly reason?: ProviderReason
  /** The provider did the work but the answer was lost. The default reason is then `timeout`. */
  readonly applied?: boolean
  /** How many calls fail. Every later call by default. */
  readonly count?: number
}

export interface S3Seed {
  readonly key: ObjectKey
  readonly byte?: Uint8Array
  /** Size without `byte`: the object reads as zeros and takes no memory, so it can exceed 5 GB. */
  readonly size?: number
  readonly header?: ObjectHeader
  readonly modifiedEpoch?: number
  /** Quoted. Left out, it follows from the bytes, as with a strong one. */
  readonly etag?: string
}

/** The test's view of the providers. Endpoints exist from first use; buckets must be added. */
export interface S3MemoryInterface {
  readonly configure: (endpoint: string, setting: Partial<S3MemorySetting>) => Effect.Effect<void>
  /** What the endpoint is set to do. */
  readonly setting: (endpoint: string) => Effect.Effect<S3MemorySetting>
  /** Makes a second endpoint reach the same provider, as two DNS names would. */
  readonly alias: (endpoint: string, existing: string) => Effect.Effect<void>
  /** Adds the bucket if needed, then the objects, bypassing every switch and the call log. */
  readonly seed: (endpoint: string, bucket: BucketName, object: ReadonlyArray<S3Seed>) => Effect.Effect<void>
  /** Keys in the bucket, in byte order. */
  readonly key: (endpoint: string, bucket: BucketName) => Effect.Effect<ReadonlyArray<ObjectKey>>
  /** The object without going through S3. None when absent. Meant for small objects. */
  readonly object: (
    endpoint: string,
    address: ObjectAddress
  ) => Effect.Effect<Option.Option<ObjectHead & { readonly byte: Uint8Array }>>
  /** Multipart uploads neither completed nor aborted. */
  readonly openUpload: (endpoint: string) => Effect.Effect<ReadonlyArray<UploadAddress>>
  /** Replaces an earlier fault and restarts its count. */
  readonly fail: (fault: S3Fault) => Effect.Effect<void>
  readonly heal: Effect.Effect<void>
  /** Runs before the next call of this operation, once. Use it to play another writer. */
  readonly before: (operation: S3Operation, effect: Effect.Effect<void>) => Effect.Effect<void>
  /** The same for the call after the next `skip` ones, whatever it is. */
  readonly meddle: (skip: number, act: (operation: S3Operation) => Effect.Effect<void>) => Effect.Effect<void>
  /** Every call since the start, failed ones included. */
  readonly call: Effect.Effect<ReadonlyArray<S3Call>>
}

export class S3Memory extends Context.Service<S3Memory, S3MemoryInterface>()("find3r/S3Memory") {}

/** A run of bytes. Null bytes stand for zeros, so a huge object costs nothing. */
interface Segment {
  readonly length: number
  readonly byte: Uint8Array | null
}

interface Stored extends ObjectHead {
  readonly content: ReadonlyArray<Segment>
}

interface Upload {
  readonly address: UploadAddress
  readonly header: ObjectHeader
  readonly part: Map<number, UploadedPart & { readonly content: ReadonlyArray<Segment> }>
}

interface Bucket {
  readonly createdEpoch: number
  /** By identity, see `identityOf`. */
  readonly object: Map<string, Stored>
  /** Identities in byte order, rebuilt after one appears or goes. It keeps paging a 250,000-key bucket fast. */
  sorted: ReadonlyArray<{ readonly key: string; readonly order: string }> | undefined
}

interface Provider {
  setting: S3MemorySetting
  readonly bucket: Map<BucketName, Bucket>
  readonly upload: Map<string, Upload>
}

const strict: S3MemorySetting = {
  pageSize: ListingLimit.PAGE,
  region: "us-east-1",
  regionHint: true,
  accessKeyId: undefined,
  denied: [],
  missing: [],
  sourceIfMatch: ConditionMode.ENFORCED,
  ifNoneMatch: ConditionMode.ENFORCED,
  ifMatch: ConditionMode.ENFORCED,
  refusedStatus: 501,
  errorInSuccess: [],
  shortBody: false,
  rangeIgnored: false,
  prefixIgnored: false,
  readIfMatch: true,
  strongMatch: false,
  copyLimit: TransferLimit.COPY_SINGLE,
  partMinimum: TransferLimit.PART_MINIMUM,
  rangeMinimum: TransferLimit.PART_MINIMUM,
  foldKey: false,
  metadata: MetadataForm.RAW
}

const chunkSize = 64 * 1024
const sizeOf = (content: ReadonlyArray<Segment>) => content.reduce((total, { length }) => total + length, 0)
const solid = (byte: Uint8Array): ReadonlyArray<Segment> =>
  byte.length === 0 ? [] : [{ length: byte.length, byte: byte.slice() }]

const slice = (content: ReadonlyArray<Segment>, start: number, end: number): ReadonlyArray<Segment> => {
  const result: Segment[] = []
  let offset = 0
  for (const { byte, length } of content) {
    const from = Math.max(start - offset, 0)
    const to = Math.min(end + 1 - offset, length)
    if (from < to) result.push({ length: to - from, byte: byte && byte.slice(from, to) })
    offset += length
  }
  return result
}

const read = (content: ReadonlyArray<Segment>) => {
  const result = new Uint8Array(sizeOf(content))
  let offset = 0
  for (const { byte, length } of content) {
    if (byte) result.set(byte, offset)
    offset += length
  }
  return result
}

/** FNV-1a. Like S3's MD5, equal content gives an equal ETag, and a multipart ETag has a part count. */
const hash = (content: ReadonlyArray<Segment>) => {
  let value = 0x811c9dc5
  // A plain loop, because tests send parts of many MiB.
  for (const { byte, length } of content) {
    if (!byte) value = Math.imul(value ^ length, 0x01000193)
    else for (let index = 0; index < length; index++) value = Math.imul(value ^ (byte[index] ?? 0), 0x01000193)
  }
  return (value >>> 0).toString(16).padStart(8, "0")
}

const identityOf = ({ setting }: Provider, key: string) => (setting.foldKey ? NormalKey(key) : key)

const sortKey = (bucket: Bucket) =>
  (bucket.sorted ??= Array.from(bucket.object.keys(), (key) => ({ key, order: KeyOrder(key) })).sort((left, right) =>
    left.order < right.order ? -1 : 1
  ))

/** The first position whose order is above `after`, or at least `from`. */
const seek = (sorted: ReturnType<typeof sortKey>, from: string, after: string) => {
  let [low, high] = [0, sorted.length]
  while (low < high) {
    const middle = (low + high) >> 1
    const order = sorted[middle]?.order ?? ""
    if (order < from || (after !== "" && order <= after)) low = middle + 1
    else high = middle
  }
  return low
}

const headOf = ({ content: _, ...head }: Stored): ObjectHead => head

const status: Partial<Record<ProviderReason, number>> = {
  [ProviderReason.ACCESS_DENIED]: 403,
  [ProviderReason.INVALID_CREDENTIAL]: 403,
  [ProviderReason.NO_SUCH_BUCKET]: 404,
  [ProviderReason.NO_SUCH_KEY]: 404,
  [ProviderReason.NO_SUCH_UPLOAD]: 404,
  [ProviderReason.WRONG_REGION]: 400,
  [ProviderReason.PRECONDITION_FAILED]: 412,
  [ProviderReason.NOT_IMPLEMENTED]: 501,
  [ProviderReason.TOO_LARGE]: 400,
  [ProviderReason.INVALID_PART]: 400,
  [ProviderReason.INVALID_RANGE]: 416,
  [ProviderReason.THROTTLED]: 503,
  [ProviderReason.INTERNAL]: 500
}

const make = Effect.sync(() => {
  const provider = new Map<string, Provider>()
  const log: S3Call[] = []
  const interruption = new Map<S3Operation, Effect.Effect<void>>()
  let meddler: { left: number; readonly act: (operation: S3Operation) => Effect.Effect<void> } | undefined
  let fault: (S3Fault & { seen: number }) | undefined
  let serial = 0

  const at = (endpoint: string): Provider => {
    const origin = new URL(endpoint).origin
    const found = provider.get(origin)
    if (found) return found
    const created: Provider = { setting: strict, bucket: new Map(), upload: new Map() }
    provider.set(origin, created)
    return created
  }

  const failure = (operation: S3Operation, reason: ProviderReason, override?: number) => {
    const code = override ?? status[reason]
    return new S3Error({
      operation,
      reason,
      detail: `${operation} failed: ${reason}`,
      ...(code === undefined ? {} : { status: code })
    })
  }

  /** Counts a call against the fault. Returns the fault when this call must fail. */
  const strike = (operation: S3Operation) => {
    if (!fault || (fault.operation && !fault.operation.includes(operation))) return
    const position = fault.seen++ - fault.after
    return position >= 0 && position < (fault.count ?? Number.POSITIVE_INFINITY) ? fault : undefined
  }

  /** Runs one request: log, interference, fault, access checks, then the work itself in one synchronous step. */
  const request = <A>(
    operation: S3Operation,
    { credential, endpoint, region }: Connection,
    target: string,
    work: (server: Provider, now: number, fail: (reason: ProviderReason) => S3Error) => A | S3Error
  ): Effect.Effect<A, S3Error> =>
    Effect.gen(function* () {
      const server = at(endpoint)
      const { setting } = server
      const learned = region !== setting.region && region !== "auto"
      log.push({ operation, endpoint, target, attempt: learned && setting.regionHint ? 2 : 1 })
      const interfere = interruption.get(operation)
      interruption.delete(operation)
      if (interfere) yield* interfere
      if (meddler && meddler.left-- === 0) yield* meddler.act(operation)

      const struck = strike(operation)
      const lost = struck && failure(operation, struck.reason ?? (struck.applied ? "timeout" : "unreachable"))
      if (lost && !struck.applied) return yield* lost
      if (setting.accessKeyId !== undefined && Redacted.value(credential.accessKeyId) !== setting.accessKeyId) {
        return yield* failure(operation, ProviderReason.INVALID_CREDENTIAL)
      }
      if (learned && !setting.regionHint) return yield* failure(operation, ProviderReason.WRONG_REGION)
      if (setting.denied.includes(operation)) return yield* failure(operation, ProviderReason.ACCESS_DENIED)
      if (setting.missing.includes(operation)) return yield* failure(operation, ProviderReason.NOT_IMPLEMENTED)
      if (setting.errorInSuccess.includes(operation)) return yield* failure(operation, ProviderReason.INTERNAL, 200)
      const now = yield* Clock.currentTimeMillis
      const result = work(server, now, (reason) => failure(operation, reason))
      if (result instanceof S3Error) return yield* result
      return lost ? yield* lost : result
    })

  const objectOf = (server: Provider, bucket: BucketName, key: ObjectKey) =>
    server.bucket.get(bucket)?.object.get(identityOf(server, key))

  /** Undefined lets the request go on. */
  const blocked = (
    operation: S3Operation,
    { setting }: Provider,
    mode: ConditionMode,
    sent: boolean,
    holds: boolean
  ) => {
    if (!sent || mode === ConditionMode.IGNORED) return
    if (mode === ConditionMode.REFUSED) {
      return failure(operation, ProviderReason.CONDITION_UNSUPPORTED, setting.refusedStatus)
    }
    return holds ? undefined : failure(operation, ProviderReason.PRECONDITION_FAILED)
  }

  const store = (
    server: Provider,
    bucket: Bucket,
    key: ObjectKey,
    content: ReadonlyArray<Segment>,
    header: ObjectHeader,
    now: number,
    etag = `"${hash(content)}"`
  ) => {
    // HTTP dates have whole seconds, so S3 cannot tell two writes within one second apart by time.
    const modifiedEpoch = Math.floor(now / 1_000) * 1_000
    const identity = identityOf(server, key)
    if (!bucket.object.has(identity)) bucket.sorted = undefined
    bucket.object.set(identity, {
      key,
      size: sizeOf(content),
      etag,
      modifiedEpoch,
      storageClass: Option.none(),
      header,
      content
    })
    return { etag }
  }

  const s3 = S3.of({
    listBucket: (connection) =>
      request("listBucket", connection, "", ({ bucket }) =>
        Array.from(bucket, ([name, { createdEpoch }]) => ({ name, createdEpoch: Option.some(createdEpoch) })).sort(
          (left, right) => (left.name < right.name ? -1 : 1)
        )
      ),
    headBucket: (connection, bucket) =>
      request("headBucket", connection, "", (server, _, fail) =>
        server.bucket.has(bucket) ? { region: server.setting.region } : fail(ProviderReason.NO_SUCH_BUCKET)
      ),
    listObject: (connection, { bucket, cursor, delimiter, limit, prefix }) =>
      request("listObject", connection, prefix, (server, _, fail) => {
        const found = server.bucket.get(bucket)
        if (!found) return fail(ProviderReason.NO_SUCH_BUCKET)
        const start = server.setting.prefixIgnored ? "" : identityOf(server, prefix)
        const after = identityOf(server, cursor ?? "")
        const maximum = Math.min(limit, server.setting.pageSize)
        const sorted = sortKey(found)
        const object: ObjectHead[] = []
        const folder: ObjectKey[] = []
        let last: string | undefined
        for (const { key } of sorted.slice(seek(sorted, KeyOrder(start), KeyOrder(after)))) {
          const item = found.object.get(key)
          if (!item || !key.startsWith(start)) break
          const slash = delimiter ? key.indexOf("/", start.length) : -1
          const group = slash < 0 ? undefined : key.slice(0, slash + 1)
          // The cursor may be a folder whose keys were already grouped on the page before.
          if (group !== undefined && (group === last || group === after)) continue
          if (object.length + folder.length === maximum) return { object, folder, cursor: Option.fromNullishOr(last) }
          if (group === undefined) object.push(headOf(item))
          // The folder as the listed object spells it. Both spellings have the same number of slashes.
          else {
            const depth = group.split("/").length - 1
            folder.push(ObjectKey.make(`${item.key.split("/").slice(0, depth).join("/")}/`))
          }
          last = group ?? key
        }
        return { object, folder, cursor: Option.none() }
      }),
    headObject: (connection, { bucket, key }) =>
      request("headObject", connection, key, (server, _, fail) => {
        const found = objectOf(server, bucket, key)
        return found ? headOf(found) : fail(ProviderReason.NO_SUCH_KEY)
      }),
    getObject: (connection, { bucket, ifMatch, key, range }) =>
      request("getObject", connection, key, (server, _, fail) => {
        const found = objectOf(server, bucket, key)
        if (!found) return fail(ProviderReason.NO_SUCH_KEY)
        const weak = server.setting.strongMatch && ifMatch?.startsWith("W/")
        const stale = ifMatch !== undefined && (weak || ifMatch !== found.etag)
        if (stale && server.setting.readIfMatch) return fail(ProviderReason.PRECONDITION_FAILED)
        if (range && (range.start >= found.size || range.end < range.start)) return fail(ProviderReason.INVALID_RANGE)
        // The start can be cut from the whole object. Anything else would first have to be skipped.
        if (range && range.start > 0 && server.setting.rangeIgnored) return fail(ProviderReason.PROTOCOL)
        const first = range?.start ?? 0
        const content = slice(found.content, first, range?.end ?? found.size - 1)
        const length = sizeOf(content)
        const sent = server.setting.shortBody ? Math.max(length - 1, 0) : length
        const body = Stream.range(0, Math.ceil(sent / chunkSize) - 1).pipe(
          Stream.map((index) => read(slice(content, index * chunkSize, Math.min((index + 1) * chunkSize, sent) - 1))),
          Stream.concat(sent === length ? Stream.empty : Stream.fail(fail(ProviderReason.BYTE_COUNT)))
        )
        return { head: headOf(found), length, body }
      }),
    putObject: (connection, { bucket, byte, header, ifNoneMatch, key }) =>
      request("putObject", connection, key, (server, now, fail) => {
        const found = server.bucket.get(bucket)
        if (!found) return fail(ProviderReason.NO_SUCH_BUCKET)
        const { ifNoneMatch: mode } = server.setting
        const stop = blocked(
          "putObject",
          server,
          mode,
          ifNoneMatch === true,
          !found.object.has(identityOf(server, key))
        )
        return stop ?? store(server, found, key, solid(byte), header, now)
      }),
    copyObject: (connection, { ifNoneMatch, source, sourceIfMatch, target }) =>
      request("copyObject", connection, target.key, (server, now, fail) => {
        const place = server.bucket.get(target.bucket)
        const found = objectOf(server, source.bucket, source.key)
        if (!place) return fail(ProviderReason.NO_SUCH_BUCKET)
        if (!found) return fail(ProviderReason.NO_SUCH_KEY)
        if (found.size > server.setting.copyLimit) return fail(ProviderReason.TOO_LARGE)
        const { ifNoneMatch: absent, sourceIfMatch: match } = server.setting
        const stop =
          blocked("copyObject", server, match, sourceIfMatch !== undefined, sourceIfMatch === found.etag) ??
          blocked("copyObject", server, absent, ifNoneMatch === true, !place.object.has(identityOf(server, target.key)))
        // A copy of a multipart object gets a new, plain ETag. That is why ETags are not checksums.
        return stop ?? store(server, place, target.key, found.content, found.header, now)
      }),
    deleteObject: (connection, { bucket, ifMatch, key }) =>
      request("deleteObject", connection, key, (server, _, fail) => {
        const place = server.bucket.get(bucket)
        if (!place) return fail(ProviderReason.NO_SUCH_BUCKET)
        const identity = identityOf(server, key)
        const found = place.object.get(identity)
        const holds = found === undefined || found.etag === ifMatch
        const stop = blocked("deleteObject", server, server.setting.ifMatch, ifMatch !== undefined, holds)
        if (stop) return stop
        if (place.object.delete(identity)) place.sorted = undefined
      }),
    createUpload: (connection, { bucket, header, key }) =>
      request("createUpload", connection, key, (server, _, fail) => {
        if (!server.bucket.has(bucket)) return fail(ProviderReason.NO_SUCH_BUCKET)
        const address = { bucket, key, uploadId: `upload-${++serial}` }
        server.upload.set(address.uploadId, { address, header, part: new Map() })
        return address
      }),
    uploadPart: (connection, { byte, key, number, uploadId }) =>
      request("uploadPart", connection, key, (server, _, fail) => {
        const upload = server.upload.get(uploadId)
        if (!upload) return fail(ProviderReason.NO_SUCH_UPLOAD)
        const content = solid(byte)
        const part = { number, etag: `"${hash(content)}"`, size: byte.length }
        upload.part.set(number, { ...part, content })
        return part
      }),
    copyPart: (connection, { number, range: asked, source, sourceIfMatch, target, whole }) =>
      request("copyPart", connection, target.key, (server, _, fail) => {
        const upload = server.upload.get(target.uploadId)
        const found = objectOf(server, source.bucket, source.key)
        if (!upload) return fail(ProviderReason.NO_SUCH_UPLOAD)
        if (!found) return fail(ProviderReason.NO_SUCH_KEY)
        const range = whole ? { start: 0, end: found.size - 1 } : asked
        if (!whole && found.size <= server.setting.rangeMinimum) {
          // Amazon's `InvalidRequest`, which a request with a condition cannot tell from a refused header.
          const conditional = sourceIfMatch !== undefined
          return failure("copyPart", conditional ? ProviderReason.CONDITION_UNSUPPORTED : ProviderReason.INTERNAL, 400)
        }
        if (range.end >= found.size || range.end < range.start) return fail(ProviderReason.INVALID_RANGE)
        const match = server.setting.sourceIfMatch
        const stop = blocked("copyPart", server, match, sourceIfMatch !== undefined, sourceIfMatch === found.etag)
        if (stop) return stop
        const content = slice(found.content, range.start, range.end)
        const part = { number, etag: `"${hash(content)}"`, size: sizeOf(content) }
        if (part.size > server.setting.copyLimit) return fail(ProviderReason.TOO_LARGE)
        upload.part.set(number, { ...part, content })
        return part
      }),
    listPart: (connection, { key, uploadId }) =>
      request("listPart", connection, key, (server, _, fail) => {
        const upload = server.upload.get(uploadId)
        if (!upload) return fail(ProviderReason.NO_SUCH_UPLOAD)
        return Array.from(upload.part.values(), ({ etag, number, size }) => ({ etag, number, size })).sort(
          (left, right) => left.number - right.number
        )
      }),
    completeUpload: (connection, { bucket, ifNoneMatch, key, part, uploadId }) =>
      request("completeUpload", connection, key, (server, now, fail) => {
        const upload = server.upload.get(uploadId)
        const place = server.bucket.get(bucket)
        if (!upload || !place) return fail(ProviderReason.NO_SUCH_UPLOAD)
        const content: Segment[] = []
        for (const [index, { etag, number }] of part.entries()) {
          const held = upload.part.get(number)
          const ordered = number > (part[index - 1]?.number ?? 0)
          const small = index < part.length - 1 && (held?.size ?? 0) < server.setting.partMinimum
          if (!held || held.etag !== etag || !ordered || small) return fail(ProviderReason.INVALID_PART)
          content.push(...held.content)
        }
        if (part.length === 0) return fail(ProviderReason.INVALID_PART)
        const { ifNoneMatch: mode } = server.setting
        const stop = blocked(
          "completeUpload",
          server,
          mode,
          ifNoneMatch === true,
          !place.object.has(identityOf(server, key))
        )
        if (stop) return stop
        server.upload.delete(uploadId)
        return store(server, place, key, content, upload.header, now, `"${hash(content)}-${part.length}"`)
      }),
    abortUpload: (connection, { key, uploadId }) =>
      request("abortUpload", connection, key, ({ upload }) => {
        upload.delete(uploadId)
      })
  })

  const memory = S3Memory.of({
    configure: (endpoint, setting) =>
      Effect.sync(() => {
        const server = at(endpoint)
        server.setting = { ...server.setting, ...setting }
      }),
    setting: (endpoint) => Effect.sync(() => at(endpoint).setting),
    alias: (endpoint, existing) =>
      Effect.sync(() => {
        provider.set(new URL(endpoint).origin, at(existing))
      }),
    seed: (endpoint, bucket, seed) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const server = at(endpoint)
        const place = server.bucket.get(bucket) ?? { createdEpoch: now, object: new Map(), sorted: undefined }
        server.bucket.set(bucket, place)
        for (const { byte, etag, header, key, modifiedEpoch, size } of seed) {
          const content = byte || !size ? solid(byte ?? new Uint8Array()) : [{ length: size, byte: null }]
          store(server, place, key, content, header ?? { metadata: {} }, modifiedEpoch ?? now, etag)
        }
      }),
    key: (endpoint, bucket) =>
      Effect.sync(() => {
        const place = at(endpoint).bucket.get(bucket)
        return place ? sortKey(place).flatMap(({ key }) => place.object.get(key)?.key ?? []) : []
      }),
    object: (endpoint, { bucket, key }) =>
      Effect.sync(() =>
        Option.fromNullishOr(objectOf(at(endpoint), bucket, key)).pipe(
          Option.map((found) => ({ ...headOf(found), byte: read(found.content) }))
        )
      ),
    openUpload: (endpoint) => Effect.sync(() => Array.from(at(endpoint).upload.values(), ({ address }) => address)),
    fail: (next) =>
      Effect.sync(() => {
        fault = { ...next, seen: 0 }
      }),
    heal: Effect.sync(() => {
      fault = undefined
    }),
    before: (operation, effect) =>
      Effect.sync(() => {
        interruption.set(operation, effect)
      }),
    meddle: (skip, act) =>
      Effect.sync(() => {
        meddler = { left: skip, act }
      }),
    call: Effect.sync(() => [...log])
  })

  return Context.empty().pipe(Context.add(S3, s3), Context.add(S3Memory, memory))
})

/** Fresh providers for each build of the layer, reached through `S3` and steered through `S3Memory`. */
export const S3MemoryLayer = Layer.effectContext(make)
