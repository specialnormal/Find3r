import { Clock, Context, Effect, Layer, Option, Redacted, Schedule, Schema, Stream, identity, type Scope } from "effect"
import type { Digest, Mac } from "effect/crypto"
import { HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

import { ProviderReason } from "@/shared/config/error.config"
import { Addressing } from "@/shared/config/remote.config"
import { IsRefusalReason, IsTransientReason, RetryConfig } from "@/shared/config/retry.config"
import { TransferLimit } from "@/shared/config/transfer.config"
import type { ValueOf } from "@/shared/config/value.config"
import { IsAddressable, type BucketName, type KeyPrefix, type ObjectKey } from "@/shared/dto/key.dto"

import { WordFormOf, type Connection } from "../entity/connection.entity"
import type {
  ByteRange,
  ObjectAddress,
  ObjectEntry,
  ObjectHead,
  ObjectHeader,
  UploadAddress,
  UploadedPart
} from "../entity/object.entity"
import { CountRequest, TrafficRequest } from "../entity/report.entity"
import { IsUnopened, ReasonOf } from "./fault.adapter"
import {
  EncodeQuery,
  EncodeQueryText,
  HeaderText,
  HeaderWire,
  MetadataText,
  Sign,
  UnsignedPayload
} from "./sigv4.adapter"
import {
  DecodeBucketList,
  DecodeFailure,
  DecodeListingDocument,
  DecodePartList,
  DecodeText,
  EncodeComplete,
  QuoteEtag,
  ReadXml,
  XmlFault,
  type XmlFailure,
  type XmlNode
} from "./xml.adapter"

/** One failed S3 request. `detail` is sanitized: no credential, signature or signed URL. */
export class S3Error extends Schema.TaggedError<S3Error>()("S3Error", {
  operation: Schema.String,
  reason: Schema.Enum(ProviderReason),
  /** Absent when no response arrived. */
  status: Schema.optionalKey(Schema.Int),
  /** The provider's own code, such as `SlowDown`. */
  code: Schema.optionalKey(Schema.String),
  detail: Schema.String
}) {}

export interface ListObjectInput {
  readonly bucket: BucketName
  readonly prefix: KeyPrefix
  /** Group keys below the next `/`. Without it every key is listed. */
  readonly delimiter: boolean
  readonly cursor?: string
  readonly limit: number
}

export interface ListObjectOutput {
  readonly object: ReadonlyArray<ObjectEntry>
  /** Common prefixes, each ending in `/`. */
  readonly folder: ReadonlyArray<ObjectKey>
  /** None on the last page. */
  readonly cursor: Option.Option<string>
}

export interface GetObjectInput extends ObjectAddress {
  readonly range?: ByteRange
  readonly ifMatch?: string
}

export interface GetObjectOutput {
  /** The whole object's head, also for a ranged read. */
  readonly head: ObjectHead
  /** Bytes in `body`. */
  readonly length: number
  /** Stored bytes, never decompressed. Fails with `byte-count` unless exactly `length` bytes arrive. */
  readonly body: Stream.Stream<Uint8Array, S3Error>
}

export interface PutObjectInput extends ObjectAddress {
  readonly byte: Uint8Array
  readonly header: ObjectHeader
  /** Sends `if-none-match: *`. */
  readonly ifNoneMatch?: true
}

export interface CopyObjectInput {
  readonly source: ObjectAddress
  readonly target: ObjectAddress
  /** Sends `x-amz-copy-source-if-match`. */
  readonly sourceIfMatch?: string
  readonly ifNoneMatch?: true
}

export interface CopyPartInput {
  readonly source: ObjectAddress
  readonly target: UploadAddress
  readonly number: number
  /** Amazon takes a range only from a source above 5 MB. */
  readonly range: ByteRange
  /** The range is the whole source, whatever its size, and is not sent. */
  readonly whole?: true
  readonly sourceIfMatch?: string
}

export interface CompleteUploadInput extends UploadAddress {
  /** In ascending order. */
  readonly part: ReadonlyArray<UploadedPart>
  readonly ifNoneMatch?: true
}

export interface DeleteObjectInput extends ObjectAddress {
  readonly ifMatch?: string
}

/**
 * The S3 REST protocol, one method per request. It signs, encodes, parses and checks byte counts. It learns a
 * bucket's region once and re-signs once, follows no other redirect, and turns a 200 that carries an error or
 * lacks its success element into a failure. It decides nothing: no HEAD before a write, no condition fallback,
 * no retry of a write whose outcome is unknown (`timeout`).
 *
 * Keys go in and come out in canonical `ObjectKey` form whatever spelling the provider uses.
 */
export interface S3Interface {
  readonly listBucket: (
    connection: Connection
  ) => Effect.Effect<
    ReadonlyArray<{ readonly name: BucketName; readonly createdEpoch: Option.Option<number> }>,
    S3Error
  >
  /** The region that serves the bucket. */
  readonly headBucket: (
    connection: Connection,
    bucket: BucketName
  ) => Effect.Effect<{ readonly region: string }, S3Error>
  /** Entries keep the provider's order. */
  readonly listObject: (connection: Connection, input: ListObjectInput) => Effect.Effect<ListObjectOutput, S3Error>
  /** Fails with `no-such-key` when absent. */
  readonly headObject: (connection: Connection, input: ObjectAddress) => Effect.Effect<ObjectHead, S3Error>
  /** The scope owns the response. Closing it stops the download. */
  readonly getObject: (
    connection: Connection,
    input: GetObjectInput
  ) => Effect.Effect<GetObjectOutput, S3Error, Scope.Scope>
  readonly putObject: (
    connection: Connection,
    input: PutObjectInput
  ) => Effect.Effect<{ readonly etag: string }, S3Error>
  /** Copies up to 5 GB with its headers and metadata, inside one remote. */
  readonly copyObject: (
    connection: Connection,
    input: CopyObjectInput
  ) => Effect.Effect<{ readonly etag: string }, S3Error>
  /** Succeeds for an absent key. Never names a version. */
  readonly deleteObject: (connection: Connection, input: DeleteObjectInput) => Effect.Effect<void, S3Error>
  readonly createUpload: (
    connection: Connection,
    input: ObjectAddress & { readonly header: ObjectHeader }
  ) => Effect.Effect<UploadAddress, S3Error>
  readonly uploadPart: (
    connection: Connection,
    input: UploadAddress & { readonly number: number; readonly byte: Uint8Array }
  ) => Effect.Effect<UploadedPart, S3Error>
  readonly copyPart: (connection: Connection, input: CopyPartInput) => Effect.Effect<UploadedPart, S3Error>
  /** Every part the provider holds, in ascending order. */
  readonly listPart: (
    connection: Connection,
    input: UploadAddress
  ) => Effect.Effect<ReadonlyArray<UploadedPart>, S3Error>
  readonly completeUpload: (
    connection: Connection,
    input: CompleteUploadInput
  ) => Effect.Effect<{ readonly etag: string }, S3Error>
  /** Succeeds when the upload is already gone. */
  readonly abortUpload: (connection: Connection, input: UploadAddress) => Effect.Effect<void, S3Error>
}

export class S3 extends Context.Service<S3, S3Interface>()("find3r/S3") {}

/** Whether a request may be sent again. */
const Repeat = {
  /** Changes nothing. */
  ALWAYS: "always",
  /** Doing it twice has the same effect, but only a clear refusal is repeated. */
  REFUSED: "refused",
  NEVER: "never"
} as const
type Repeat = ValueOf<typeof Repeat>

/** The one place that says how each protocol method may be repeated. */
const RepeatOf = {
  listBucket: Repeat.ALWAYS,
  headBucket: Repeat.ALWAYS,
  listObject: Repeat.ALWAYS,
  headObject: Repeat.ALWAYS,
  getObject: Repeat.ALWAYS,
  putObject: Repeat.NEVER,
  copyObject: Repeat.NEVER,
  deleteObject: Repeat.NEVER,
  createUpload: Repeat.NEVER,
  uploadPart: Repeat.REFUSED,
  copyPart: Repeat.REFUSED,
  listPart: Repeat.ALWAYS,
  completeUpload: Repeat.NEVER,
  abortUpload: Repeat.REFUSED
} as const satisfies Record<keyof S3Interface, Repeat>

const S3Limit = {
  BACKOFF: `${RetryConfig.BACKOFF_MILLIS} millis`,
  READ_DEADLINE: RetryConfig.READ_DEADLINE,
  READ_BUDGET: RetryConfig.READ_BUDGET,
  WRITE_DEADLINE: TransferLimit.WRITE_MILLIS,
  /** One write, retries included, never waits longer than one write deadline. */
  WRITE_BUDGET: TransferLimit.WRITE_MILLIS,
  BODY_IDLE: "1 minute",
  /** Characters in a control response. A full page of 1,024-byte keys needs a third of this. */
  DOCUMENT: 16 * 1024 * 1024,
  PART_PAGE: 1_000
} as const

/** Passes this many bytes on and then asks for no more. */
const takeByte =
  (size: number) =>
  <E, R>(self: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Uint8Array, E, R> =>
    self.pipe(
      Stream.mapAccum(
        () => size,
        (rest, chunk) =>
          [rest - chunk.length, [{ chunk: chunk.subarray(0, rest), last: chunk.length >= rest }]] as const
      ),
      Stream.takeUntil(({ last }) => last),
      Stream.map(({ chunk }) => chunk)
    )

interface Call {
  readonly operation: keyof S3Interface
  readonly method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE"
  readonly missing: ProviderReason
  readonly bucket?: BucketName
  readonly key?: ObjectKey
  readonly query?: ReadonlyArray<readonly [name: string, value: string]>
  readonly header?: Readonly<Record<string, string>>
  readonly body?: Uint8Array
  readonly conditional?: boolean
  /** Asks where a bucket is, in the middle of another call. */
  readonly aside?: boolean
}

/** The calls whose requests are counted. */
const countedAs: Partial<Record<keyof S3Interface, TrafficRequest>> = {
  listBucket: TrafficRequest.LIST,
  listObject: TrafficRequest.LIST,
  listPart: TrafficRequest.LIST,
  headBucket: TrafficRequest.HEAD,
  headObject: TrafficRequest.HEAD
}

const regionPattern = /^[a-z0-9][a-z0-9-]{0,62}$/
const bodyDecoder = new TextDecoder()

/** AWS serves a bucket only from its own region's host. Every other provider keeps the configured one. */
const hostOf = (host: string, region: string) =>
  host === "s3.amazonaws.com"
    ? `s3.${region}.amazonaws.com`
    : host.replace(/\.[a-z]{2}(?:-[a-z]+)+-\d+(?=\.amazonaws\.com(?:\.cn)?$)/, `.${region}`)

/** Names cannot be put in front of an address, so a bucket in the host would never be found. */
const isAddress = (host: string) => host.startsWith("[") || /^\d+(?:\.\d+){3}$/.test(host)

interface ParsedEndpoint {
  readonly scheme: string
  readonly host: string
  readonly basePath: string
  readonly ip: boolean
}
const EndpointCacheLimit = 64
const endpointCache = new Map<string, ParsedEndpoint>()

const parseEndpoint = (endpoint: string): ParsedEndpoint => {
  const existing = endpointCache.get(endpoint)
  if (existing !== undefined) return existing
  const url = new URL(endpoint)
  const parsed: ParsedEndpoint = {
    scheme: url.protocol,
    host: url.host,
    basePath: url.pathname.replace(/\/+$/, ""),
    ip: isAddress(url.hostname)
  }
  if (endpointCache.size >= EndpointCacheLimit) {
    const oldest = endpointCache.keys().next().value
    if (oldest !== undefined) endpointCache.delete(oldest)
  }
  endpointCache.set(endpoint, parsed)
  return parsed
}

const addressOf = ({ addressing, endpoint, region }: Connection, learned: string, { bucket, key }: Call) => {
  const parsed = parseEndpoint(endpoint)
  const origin = learned === region ? parsed.host : hostOf(parsed.host, learned)
  const virtual = bucket !== undefined && addressing === Addressing.VIRTUAL_HOST && !parsed.ip
  let path = `${parsed.basePath}/`
  if (!virtual && bucket !== undefined) path = key === undefined ? `${path}${bucket}` : `${path}${bucket}/${key}`
  else if (key !== undefined) path = `${path}${key}`
  return { scheme: parsed.scheme, host: virtual ? `${bucket}.${origin}` : origin, path }
}

const headerPair = [
  ["content-type", "contentType"],
  ["content-encoding", "contentEncoding"],
  ["content-disposition", "contentDisposition"],
  ["content-language", "contentLanguage"],
  ["cache-control", "cacheControl"]
] as const
const metadataPrefix = "x-amz-meta-"

const headerOf = (header: ObjectHeader): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {}
  for (const [name, field] of headerPair) {
    const value = header[field]
    if (value !== undefined) out[name] = HeaderWire(value)
  }
  for (const name in header.metadata) {
    const value = header.metadata[name]
    if (value !== undefined) out[`${metadataPrefix}${name.toLowerCase()}`] = HeaderWire(value)
  }
  return out
}

const headerNamePattern = /^[a-z0-9!#$%&'*+.^_`|~-]+$/
const headerBadValuePattern = /[\0\r\n]/
const isHeaderValid = (header: Readonly<Record<string, string>>): boolean => {
  for (const name in header) {
    const value = header[name]
    if (value === undefined) continue
    if (!headerNamePattern.test(name) || headerBadValuePattern.test(value)) return false
  }
  return true
}

type HeaderMap = Readonly<Record<string, string | undefined>>

const countOf = (text: string | undefined) => (text !== undefined && /^\d+$/.test(text) ? Number(text) : undefined)

/** None when the response lacks a fact that every object has. */
const headOf = (
  connection: Connection,
  key: ObjectKey,
  header: HeaderMap,
  size: number | undefined
): Option.Option<ObjectHead> => {
  const etag = header["etag"]
  const modifiedEpoch = Date.parse(header["last-modified"] ?? "")
  if (size === undefined || etag === undefined || Number.isNaN(modifiedEpoch)) return Option.none()
  const form = WordFormOf(connection)
  const metadata: Record<string, string> = {}
  for (const name in header) {
    if (!name.startsWith(metadataPrefix)) continue
    const value = header[name]
    if (value !== undefined) metadata[name.slice(metadataPrefix.length)] = MetadataText(value, form)
  }
  const contentType = header["content-type"]
  const contentEncoding = header["content-encoding"]
  const contentDisposition = header["content-disposition"]
  const contentLanguage = header["content-language"]
  const cacheControl = header["cache-control"]
  const objectHeader: ObjectHeader = {
    ...(contentType === undefined ? {} : { contentType: HeaderText(contentType) }),
    ...(contentEncoding === undefined ? {} : { contentEncoding: HeaderText(contentEncoding) }),
    ...(contentDisposition === undefined ? {} : { contentDisposition: HeaderText(contentDisposition) }),
    ...(contentLanguage === undefined ? {} : { contentLanguage: HeaderText(contentLanguage) }),
    ...(cacheControl === undefined ? {} : { cacheControl: HeaderText(cacheControl) }),
    metadata
  }
  return Option.some({
    key,
    size,
    etag: QuoteEtag(etag),
    modifiedEpoch,
    storageClass: Option.fromUndefinedOr(header["x-amz-storage-class"]),
    header: objectHeader
  })
}

const absent = (sent: true | undefined) => (sent ? { "if-none-match": "*" } : {})
const copySource = ({ bucket, key }: ObjectAddress, ifMatch: string | undefined) => ({
  "x-amz-copy-source": `/${bucket}/${key}`,
  ...(ifMatch === undefined ? {} : { "x-amz-copy-source-if-match": ifMatch })
})

const IsRefusal = ({ reason, status }: S3Error) => IsRefusalReason(reason, status)
const IsTransient = ({ reason, status }: S3Error) => IsTransientReason(reason, status)

const timeoutOf = (operation: keyof S3Interface) =>
  new S3Error({ operation, reason: ProviderReason.TIMEOUT, detail: `${operation} failed: no answer in time` })

/** Bounds one operation in time and attempts, including the one shared with its test transport. */
export const Bound = <A, R>(
  operation: keyof S3Interface,
  effect: Effect.Effect<A, S3Error, R>
): Effect.Effect<A, S3Error, R> => {
  const repeat = RepeatOf[operation]
  if (repeat === Repeat.NEVER) {
    return effect.pipe(
      Effect.timeoutOrElse({
        duration: S3Limit.WRITE_DEADLINE,
        orElse: () => Effect.fail(timeoutOf(operation))
      }),
      Effect.withSpan(`S3.${operation}`)
    )
  }
  return effect.pipe(
    Effect.timeoutOrElse({
      duration: repeat === Repeat.ALWAYS ? S3Limit.READ_DEADLINE : S3Limit.WRITE_DEADLINE,
      orElse: () => Effect.fail(timeoutOf(operation))
    }),
    Effect.retry({
      schedule: Schedule.exponential(S3Limit.BACKOFF).pipe(Schedule.jittered),
      times: RetryConfig.ATTEMPTS - 1,
      while: repeat === Repeat.ALWAYS ? IsTransient : IsRefusal
    }),
    Effect.timeoutOrElse({
      duration: repeat === Repeat.ALWAYS ? S3Limit.READ_BUDGET : S3Limit.WRITE_BUDGET,
      orElse: () => Effect.fail(timeoutOf(operation))
    }),
    Effect.withSpan(`S3.${operation}`)
  )
}

const makeS3 = Effect.gen(function* () {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient)
  const crypto = yield* Effect.context<Digest.Digest | Mac.Mac>()
  /** Learned regions. A changed remote gets a new entry, so a stale one is never used. */
  const learned = new Map<string, string>()
  const slotOf = ({ endpoint, region, remoteId }: Connection, bucket: string | undefined) =>
    [remoteId, endpoint, region, bucket ?? ""].join(" ")

  /** Nothing from a request or a provider's message gets in here, because either may hold a credential. */
  const fault = (call: Call, reason: ProviderReason, note: string, answer: { status?: number; code?: string } = {}) =>
    new S3Error({ operation: call.operation, reason, detail: `${call.operation} failed: ${note}`, ...answer })

  const lost = (call: Call, note: string) =>
    fault(call, RepeatOf[call.operation] === Repeat.ALWAYS ? ProviderReason.UNREACHABLE : ProviderReason.TIMEOUT, note)

  const readText = (call: Call, response: HttpClientResponse.HttpClientResponse) => {
    if (call.method === "HEAD") return Effect.succeed("")
    const web = HttpClientResponse.toWeb(response)
    if (Option.isSome(web)) {
      const source = web.value
      if (source.body === null) return Effect.succeed("")
      const limit = S3Limit.DOCUMENT * 4
      const tooLong = () => fault(call, ProviderReason.PROTOCOL, "the answer is too long", { status: response.status })
      const cutOff = () => lost(call, "the answer was cut off")
      return Effect.acquireUseRelease(
        Effect.sync(() => source.body?.getReader()),
        (reader) => {
          if (reader === undefined) return Effect.succeed("")
          return Effect.tryPromise({
            try: async () => {
              const chunk: Uint8Array[] = []
              let size = 0
              for (;;) {
                const next = await reader.read()
                if (next.done) break
                const part = next.value
                size += part.length
                if (size > limit) return { overflow: true as const, chunk, size }
                if (part.length > 0) chunk.push(part)
              }
              return { overflow: false as const, chunk, size }
            },
            catch: cutOff
          }).pipe(
            Effect.flatMap(({ chunk, overflow, size }) => {
              if (overflow) return Effect.fail(tooLong())
              let text: string
              if (size === 0) text = ""
              else if (chunk.length === 1 && chunk[0] !== undefined) text = bodyDecoder.decode(chunk[0])
              else {
                const all = new Uint8Array(size)
                let offset = 0
                for (const part of chunk) {
                  all.set(part, offset)
                  offset += part.length
                }
                text = bodyDecoder.decode(all)
              }
              return text.length > S3Limit.DOCUMENT ? Effect.fail(tooLong()) : Effect.succeed(text)
            })
          )
        },
        (reader) => (reader === undefined ? Effect.void : Effect.promise(() => reader.cancel().catch(() => undefined)))
      )
    }
    return response.stream.pipe(
      Stream.catchIf(
        (error) => error.reason._tag === "EmptyBodyError",
        () => Stream.empty
      ),
      Stream.mapError(() => lost(call, "the answer was cut off")),
      Stream.runFoldEffect(
        (): { chunk: Uint8Array[]; size: number } => ({ chunk: [], size: 0 }),
        (text, chunk) => {
          if (text.size + chunk.length > S3Limit.DOCUMENT * 4) {
            return Effect.fail(
              fault(call, ProviderReason.PROTOCOL, "the answer is too long", { status: response.status })
            )
          }
          text.chunk.push(chunk)
          text.size += chunk.length
          return Effect.succeed(text)
        }
      ),
      Effect.flatMap(({ chunk, size }) => {
        let text: string
        if (size === 0) text = ""
        else if (chunk.length === 1 && chunk[0] !== undefined) text = bodyDecoder.decode(chunk[0])
        else {
          const all = new Uint8Array(size)
          let offset = 0
          for (const part of chunk) {
            all.set(part, offset)
            offset += part.length
          }
          text = bodyDecoder.decode(all)
        }
        return text.length > S3Limit.DOCUMENT
          ? Effect.fail(fault(call, ProviderReason.PROTOCOL, "the answer is too long", { status: response.status }))
          : Effect.succeed(text)
      })
    )
  }

  const emptyHeader: Readonly<Record<string, string>> = {}
  const emptyQuery: ReadonlyArray<readonly [name: string, value: string]> = []

  const send = Effect.fnUntraced(function* (connection: Connection, call: Call, region: string) {
    const { host, path, scheme } = addressOf(connection, region, call)
    const query = call.query ?? emptyQuery
    const rawHeader = call.header ?? emptyHeader
    if (call.header !== undefined && !isHeaderValid(rawHeader)) {
      return yield* fault(call, ProviderReason.INTERNAL, "unusable header")
    }
    const signed = yield* Sign({
      method: call.method,
      host,
      path,
      query,
      header: rawHeader,
      payload: UnsignedPayload,
      region,
      credential: connection.credential,
      epoch: yield* Clock.currentTimeMillis
    }).pipe(
      Effect.provide(crypto),
      Effect.mapError(() => fault(call, ProviderReason.INTERNAL, "could not sign"))
    )
    let search = ""
    if (query.length === 1 && query[0] !== undefined) search = `${query[0][0]}=${query[0][1]}`
    else if (query.length > 1) search = query.map(([name, value]) => `${name}=${value}`).join("&")
    const url = search === "" ? `${scheme}//${host}${path}` : `${scheme}//${host}${path}?${search}`
    const bare = HttpClientRequest.make(call.method)(url)
    // Not signed, because proxies rewrite it. It keeps them from handing over a transcoded object.
    signed["accept-encoding"] = "identity"
    const request = HttpClientRequest.setHeaders(
      call.body === undefined ? bare : HttpClientRequest.setBody(bare, HttpBody.raw(call.body)),
      signed
    )
    const kind = countedAs[call.operation]
    if (kind !== undefined && !call.aside) yield* CountRequest(kind)
    return yield* client.execute(request).pipe(
      Effect.mapError(({ reason }) =>
        IsUnopened(reason.cause)
          ? fault(call, ProviderReason.UNREACHABLE, "could not connect")
          : lost(call, "no answer arrived")
      ),
      // The client's own span would record the session token. Ours has no request in it.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true)
    )
  })

  const failureOf = (call: Call, connection: Connection, status: number, { code, message }: XmlFailure) => {
    const { accessKeyId, secretAccessKey, sessionToken } = connection.credential
    const secret = [accessKeyId, secretAccessKey, ...(sessionToken ? [sessionToken] : [])].map(Redacted.value)
    const safe =
      code !== undefined && /^[A-Za-z0-9.]{1,64}$/.test(code) && !secret.some((value) => code.includes(value))
        ? { code }
        : {}
    const reason = ReasonOf({
      status,
      ...safe,
      ...(message === undefined ? {} : { message }),
      missing: call.missing,
      write: RepeatOf[call.operation] !== Repeat.ALWAYS,
      conditional: call.conditional ?? false
    })
    return fault(call, reason, safe.code ?? `HTTP ${status}`, { status, ...safe })
  }

  /** Reads an error answer. The region hint may be in a header or in the body. */
  const explain = Effect.fnUntraced(function* (
    connection: Connection,
    call: Call,
    response: HttpClientResponse.HttpClientResponse
  ) {
    const text = yield* readText(call, response).pipe(Effect.orElseSucceed(() => ""))
    const failure = yield* ReadXml(text).pipe(
      Effect.map(DecodeFailure),
      Effect.orElseSucceed(() => Option.none())
    )
    const found = Option.getOrElse(failure, (): XmlFailure => ({}))
    return {
      error: failureOf(call, connection, response.status, found),
      hint: response.headers["x-amz-bucket-region"] ?? found.region
    }
  })

  /** Asks where a bucket is, for providers whose HEAD fails without saying why. */
  const askLocation = Effect.fnUntraced(function* (connection: Connection, call: Call, region: string) {
    const question: Call = { ...call, method: "GET", query: [["location", ""]], header: {}, aside: true }
    const { key: _, ...bucketOnly } = question
    const response = yield* send(connection, bucketOnly, region)
    if (response.status !== 200) return (yield* explain(connection, bucketOnly, response)).hint
    const root = yield* ReadXml(yield* readText(bucketOnly, response))
    if (root.name !== "LocationConstraint") return
    const location = root.text.trim()
    return location === "" ? "us-east-1" : location === "EU" ? "eu-west-1" : location
  })

  /** One request, plus one more when the first one taught us the bucket's region. */
  const exchange = Effect.fnUntraced(function* (connection: Connection, call: Call) {
    const slot = slotOf(connection, call.bucket)
    const region = learned.get(slot) ?? connection.region
    const first = yield* send(connection, call, region)
    if (first.status >= 200 && first.status < 300) return first
    const { error, hint } = yield* explain(connection, call, first)
    const mute = call.method === "HEAD" && call.bucket !== undefined && (first.status === 400 || first.status === 301)
    if (error.reason !== ProviderReason.WRONG_REGION && !mute) return yield* error
    const next =
      hint ??
      (mute ? yield* askLocation(connection, call, region).pipe(Effect.orElseSucceed(() => undefined)) : undefined)
    if (next === undefined || next === region || !regionPattern.test(next)) return yield* error
    learned.set(slot, next)
    const second = yield* send(connection, call, next)
    if (second.status >= 200 && second.status < 300) return second
    return yield* (yield* explain(connection, call, second)).error
  })

  const run = <A, R>(call: Call, effect: Effect.Effect<A, S3Error, R>) => Bound(call.operation, effect)

  const check = (call: Call, ...address: ReadonlyArray<ObjectAddress>) =>
    address.every(({ key }) => IsAddressable(key))
      ? Effect.void
      : Effect.fail(fault(call, ProviderReason.PROTOCOL, "a key with a . or .. segment cannot be addressed"))

  /** For answers whose headers say it all. The body is read so that the connection can be used again. */
  const header = (connection: Connection, call: Call) =>
    run(
      call,
      Effect.scoped(
        Effect.gen(function* () {
          const response = yield* exchange(connection, call)
          yield* readText(call, response)
          return { status: response.status, headers: response.headers }
        })
      )
    )

  /** For answers whose body decides. A 200 may still carry an error, and only the expected element is success. */
  const document = <A>(
    connection: Connection,
    call: Call,
    decode: (root: XmlNode) => Effect.Effect<A, XmlFault>
  ): Effect.Effect<A, S3Error> =>
    run(
      call,
      Effect.scoped(
        Effect.gen(function* () {
          const response = yield* exchange(connection, call)
          const { status } = response
          const protocol = ({ detail }: XmlFault) => fault(call, ProviderReason.PROTOCOL, detail, { status })
          const root = yield* Effect.mapError(ReadXml(yield* readText(call, response)), protocol)
          const failure = DecodeFailure(root)
          if (Option.isSome(failure)) return yield* failureOf(call, connection, status, failure.value)
          return yield* Effect.mapError(decode(root), protocol)
        })
      )
    )

  /** A listing answers with a page or, on 200, an error document; one scanner pass handles both. */
  const listingDocument = (connection: Connection, call: Call, cursor: string | undefined) =>
    run(
      call,
      Effect.scoped(
        Effect.gen(function* () {
          const response = yield* exchange(connection, call)
          const { status } = response
          const protocol = ({ detail }: XmlFault) => fault(call, ProviderReason.PROTOCOL, detail, { status })
          const result = yield* Effect.mapError(DecodeListingDocument(yield* readText(call, response)), protocol)
          if (result._tag === "Error") return yield* failureOf(call, connection, status, result.failure)
          const page = result.page
          if (cursor !== undefined && Option.getOrUndefined(page.cursor) === cursor) {
            return yield* protocol(new XmlFault({ detail: "a listing that repeats its cursor" }))
          }
          return page
        })
      )
    )

  const etagIn = (name: string) => (root: XmlNode) =>
    Effect.map(DecodeText(root, name, "ETag"), (etag) => ({ etag: QuoteEtag(etag) }))

  /** A write that answers with an ETag header. */
  const stored = (call: Call, headers: HeaderMap, status: number) => {
    const etag = headers["etag"]
    return etag
      ? Effect.succeed({ etag: QuoteEtag(etag) })
      : Effect.fail(fault(call, ProviderReason.PROTOCOL, "no ETag in the answer", { status }))
  }

  const uploadCall = (operation: keyof S3Interface, method: Call["method"], upload: UploadAddress) =>
    ({
      operation,
      method,
      missing: ProviderReason.NO_SUCH_UPLOAD,
      bucket: upload.bucket,
      key: upload.key,
      query: [["uploadId", EncodeQueryText(upload.uploadId)]]
    }) as const satisfies Call

  return S3.of({
    listBucket: (connection) =>
      document(
        connection,
        { operation: "listBucket", method: "GET", missing: ProviderReason.NO_SUCH_BUCKET },
        DecodeBucketList
      ),
    headBucket: (connection, bucket) => {
      const missing = ProviderReason.NO_SUCH_BUCKET
      const call = { operation: "headBucket", method: "HEAD", missing, bucket } as const
      return Effect.map(header(connection, call), ({ headers }) => ({
        region: headers["x-amz-bucket-region"] ?? learned.get(slotOf(connection, bucket)) ?? connection.region
      }))
    },
    listObject: (connection, { bucket, cursor, delimiter, limit, prefix }) => {
      const call: Call = {
        operation: "listObject",
        method: "GET",
        missing: ProviderReason.NO_SUCH_BUCKET,
        bucket,
        query: [
          ["list-type", "2"],
          ["encoding-type", "url"],
          ["max-keys", `${limit}`],
          ["prefix", EncodeQuery(prefix)],
          ...(delimiter ? [["delimiter", "%2F"] as const] : []),
          ...(cursor === undefined ? [] : [["continuation-token", EncodeQueryText(cursor)] as const])
        ]
      }
      return listingDocument(connection, call, cursor)
    },
    headObject: (connection, address) => {
      const missing = ProviderReason.NO_SUCH_KEY
      const call = { operation: "headObject", method: "HEAD", missing, ...address } as const
      return Effect.gen(function* () {
        yield* check(call, address)
        const { headers, status } = yield* header(connection, call)
        const head = headOf(connection, address.key, headers, countOf(headers["content-length"]))
        return Option.isSome(head)
          ? head.value
          : yield* fault(call, ProviderReason.PROTOCOL, "incomplete object headers", { status })
      })
    },
    getObject: (connection, { bucket, ifMatch, key, range }) => {
      const call: Call = {
        operation: "getObject",
        method: "GET",
        missing: ProviderReason.NO_SUCH_KEY,
        bucket,
        key,
        header: {
          ...(range ? { range: `bytes=${range.start}-${range.end}` } : {}),
          ...(ifMatch === undefined ? {} : { "if-match": ifMatch })
        }
      }
      return Effect.gen(function* () {
        yield* check(call, { bucket, key })
        const response = yield* run(call, exchange(connection, call))
        const { headers, status } = response
        const protocol = (note: string) => fault(call, ProviderReason.PROTOCOL, note, { status })
        const declared = countOf(headers["content-length"])
        const [, start, end, total] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers["content-range"] ?? "") ?? []
        const size = status === 206 ? countOf(total) : declared
        const found = headOf(connection, key, headers, size)
        if (Option.isNone(found) || size === undefined) return yield* protocol("incomplete object headers")
        const first = range?.start ?? 0
        const last = Math.min(range?.end ?? size - 1, size - 1)
        const [sentFirst, sentLast] = status === 206 ? [Number(start), Number(end)] : [0, size - 1]
        const length = last - first + 1
        // A provider that ignores the range sends the whole object. Its start is still what was asked for.
        const excess = status !== 206 && first === 0 && last < sentLast
        const announced = excess ? size : length
        if (
          sentFirst !== first ||
          (sentLast !== last && !excess) ||
          (declared !== undefined && declared !== announced)
        ) {
          return yield* protocol("not the requested range")
        }
        const miscount = fault(call, ProviderReason.BYTE_COUNT, `expected ${length} bytes`, { status })
        if (length === 0) return { head: found.value, length, body: Stream.empty }
        const stalled = fault(call, ProviderReason.TIMEOUT, "the body stalled", { status })
        const web = HttpClientResponse.toWeb(response)
        const webBody = Option.isSome(web) ? web.value.body : null
        const body =
          webBody !== null
            ? Stream.unwrap(
                Effect.map(
                  Effect.acquireRelease(
                    Effect.sync(() => webBody.getReader()),
                    (reader) => Effect.promise(() => reader.cancel().catch(() => undefined))
                  ),
                  (reader) =>
                    Stream.paginate(0, (count) =>
                      Effect.tryPromise({
                        try: () => reader.read(),
                        catch: () => miscount
                      }).pipe(
                        Effect.timeoutOrElse({
                          duration: S3Limit.BODY_IDLE,
                          orElse: () => Effect.fail(stalled)
                        }),
                        Effect.flatMap(
                          (
                            step
                          ): Effect.Effect<readonly [ReadonlyArray<Uint8Array>, Option.Option<number>], S3Error> => {
                            if (step.done) {
                              return count === length
                                ? Effect.succeed([[], Option.none<number>()] as const)
                                : Effect.fail(miscount)
                            }
                            const chunk = step.value
                            const next = count + chunk.length
                            if (excess && next >= length) {
                              const slice = next === length ? chunk : chunk.subarray(0, length - count)
                              return Effect.succeed([slice.length === 0 ? [] : [slice], Option.none<number>()] as const)
                            }
                            if (next > length) return Effect.fail(miscount)
                            return Effect.succeed([chunk.length === 0 ? [] : [chunk], Option.some(next)] as const)
                          }
                        )
                      )
                    )
                )
              )
            : response.stream.pipe(
                Stream.mapError(() => miscount),
                excess ? takeByte(length) : identity,
                Stream.timeoutOrElse({
                  duration: S3Limit.BODY_IDLE,
                  orElse: () => Stream.fail(stalled)
                }),
                // The end of the body is an element of its own, so that a short one can fail.
                Stream.concat(Stream.succeed(undefined)),
                Stream.mapAccumEffect(
                  () => 0,
                  (count, chunk) => {
                    const next = count + (chunk?.length ?? 0)
                    const wrong = chunk === undefined ? next !== length : next > length
                    return wrong
                      ? Effect.fail(miscount)
                      : Effect.succeed([next, chunk === undefined ? [] : [chunk]] as const)
                  }
                )
              )
        return { head: found.value, length, body }
      })
    },
    putObject: (connection, { bucket, byte, header: given, ifNoneMatch, key }) => {
      const call: Call = {
        operation: "putObject",
        method: "PUT",
        missing: ProviderReason.NO_SUCH_BUCKET,
        bucket,
        key,
        header: { ...headerOf(given), ...absent(ifNoneMatch) },
        body: byte,
        conditional: ifNoneMatch === true
      }
      return Effect.andThen(
        check(call, { bucket, key }),
        Effect.flatMap(header(connection, call), ({ headers, status }) => stored(call, headers, status))
      )
    },
    copyObject: (connection, { ifNoneMatch, source, sourceIfMatch, target }) => {
      const call: Call = {
        operation: "copyObject",
        method: "PUT",
        missing: ProviderReason.NO_SUCH_KEY,
        ...target,
        header: { ...copySource(source, sourceIfMatch), ...absent(ifNoneMatch) },
        conditional: ifNoneMatch === true || sourceIfMatch !== undefined
      }
      return Effect.andThen(check(call, source, target), document(connection, call, etagIn("CopyObjectResult")))
    },
    deleteObject: (connection, { bucket, ifMatch, key }) => {
      const call: Call = {
        operation: "deleteObject",
        method: "DELETE",
        missing: ProviderReason.NO_SUCH_KEY,
        bucket,
        key,
        header: ifMatch === undefined ? {} : { "if-match": ifMatch },
        conditional: ifMatch !== undefined
      }
      return Effect.andThen(check(call, { bucket, key }), Effect.asVoid(header(connection, call))).pipe(
        Effect.catchIf(
          ({ reason }) => reason === ProviderReason.NO_SUCH_KEY,
          () => Effect.void
        )
      )
    },
    createUpload: (connection, { bucket, header: given, key }) => {
      const call: Call = {
        operation: "createUpload",
        method: "POST",
        missing: ProviderReason.NO_SUCH_BUCKET,
        bucket,
        key,
        query: [["uploads", ""]],
        header: headerOf(given)
      }
      const decode = (root: XmlNode) => DecodeText(root, "InitiateMultipartUploadResult", "UploadId")
      return Effect.andThen(
        check(call, { bucket, key }),
        Effect.map(document(connection, call, decode), (uploadId) => ({ bucket, key, uploadId }))
      )
    },
    uploadPart: (connection, { byte, number, ...upload }) => {
      const base = uploadCall("uploadPart", "PUT", upload)
      const call: Call = { ...base, query: [["partNumber", `${number}`], ...base.query], body: byte }
      return Effect.andThen(
        check(call, upload),
        Effect.flatMap(header(connection, call), ({ headers, status }) => stored(call, headers, status))
      ).pipe(Effect.map(({ etag }) => ({ number, etag, size: byte.length })))
    },
    copyPart: (connection, { number, range, source, sourceIfMatch, target, whole }) => {
      const base = uploadCall("copyPart", "PUT", target)
      const call: Call = {
        ...base,
        query: [["partNumber", `${number}`], ...base.query],
        header: {
          ...copySource(source, sourceIfMatch),
          ...(whole ? {} : { "x-amz-copy-source-range": `bytes=${range.start}-${range.end}` })
        },
        conditional: sourceIfMatch !== undefined
      }
      return Effect.andThen(check(call, source, target), document(connection, call, etagIn("CopyPartResult"))).pipe(
        Effect.map(({ etag }) => ({ number, etag, size: range.end - range.start + 1 }))
      )
    },
    listPart: (connection, upload) => {
      const base = uploadCall("listPart", "GET", upload)
      return Effect.andThen(
        check(base, upload),
        Stream.paginate(0, (marker) => {
          const after = marker === 0 ? [] : [["part-number-marker", `${marker}`] as const]
          const query = [...base.query, ["max-parts", `${S3Limit.PART_PAGE}`] as const, ...after]
          return document(connection, { ...base, query }, (root) =>
            Effect.flatMap(DecodePartList(root), ({ next, part }) =>
              Option.isSome(next) && next.value <= marker
                ? Effect.fail(new XmlFault({ detail: "a part list that repeats its marker" }))
                : Effect.succeed([part, next] as const)
            )
          )
        }).pipe(Stream.runCollect)
      )
    },
    completeUpload: (connection, { ifNoneMatch, part, ...upload }) => {
      const base = uploadCall("completeUpload", "POST", upload)
      return Effect.gen(function* () {
        yield* check(base, upload)
        const text = yield* Effect.mapError(EncodeComplete(part), ({ detail }) =>
          fault(base, ProviderReason.PROTOCOL, detail)
        )
        const call: Call = {
          ...base,
          header: { "content-type": "application/xml", ...absent(ifNoneMatch) },
          body: new TextEncoder().encode(text),
          conditional: ifNoneMatch === true
        }
        return yield* document(connection, call, etagIn("CompleteMultipartUploadResult"))
      })
    },
    abortUpload: (connection, upload) => {
      const call = uploadCall("abortUpload", "DELETE", upload)
      return Effect.andThen(check(call, upload), Effect.asVoid(header(connection, call))).pipe(
        Effect.catchIf(
          ({ reason }) => reason === ProviderReason.NO_SUCH_UPLOAD,
          () => Effect.void
        )
      )
    }
  })
})

/** The protocol over any `HttpClient` that neither follows redirects nor decompresses. */
export const S3Layer = Layer.effect(S3, makeS3)
