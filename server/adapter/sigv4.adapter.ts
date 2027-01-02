import { Effect, Option, Redacted, Result } from "effect"
import { Digest, Mac } from "effect/crypto"
import { Base64, Hex } from "effect/encoding"

import { EncodeKey } from "@/shared/dto/key.dto"

import { WordForm, type Connection } from "../entity/connection.entity"

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const Algorithm = "AWS4-HMAC-SHA256"
const Service = "s3"
const ServiceBytes = encoder.encode(Service)
const RequestBytes = encoder.encode("aws4_request")
const SigningKeyCacheLimit = 64

type SigningKey = Effect.Success<ReturnType<typeof Mac.key>>
const signingKeyCache = new WeakMap<Mac.Mac["Service"], Map<string, SigningKey>>()

let cachedSecond = Number.NaN
let cachedInstant = ""
let cachedDay = ""

const instantOf = (epoch: number) => {
  const second = Math.floor(epoch / 1_000)
  if (second !== cachedSecond) {
    cachedSecond = second
    cachedInstant = new Date(second * 1_000).toISOString().replace(/[-:]|\.\d+/g, "")
    cachedDay = cachedInstant.slice(0, 8)
  }
  return { instant: cachedInstant, day: cachedDay }
}

/** Stands in for the body's hash, so a body is never read twice. */
export const UnsignedPayload = "UNSIGNED-PAYLOAD"

/** Escapes text for a query, where `/` is not special. Percent sequences of an `ObjectKey` are kept as they are. */
export const EncodeQuery = (wire: string): string => wire.replaceAll("/", "%2F")

/** Header values are bytes, which `fetch` takes as one character each. Text beyond ASCII travels as UTF-8. */
export const HeaderWire = (text: string): string => {
  if (!/[^\0-\x7f]/.test(text)) return text
  const encoded = encoder.encode(text)
  let out = ""
  for (const byte of encoded) out += String.fromCharCode(byte)
  return out
}

const headerByte = (wire: string) => {
  const length = wire.length
  const byte = new Uint8Array(length)
  for (let i = 0; i < length; i++) byte[i] = wire.charCodeAt(i)
  return byte
}

/** None when the bytes are not UTF-8. A replacement character would not tell, since text may contain a real one. */
const utf8 = (byte: Uint8Array): Option.Option<string> => Result.getSuccess(Result.try(() => decoder.decode(byte)))

/** Undoes `HeaderWire`. A value that is not UTF-8 stays as Latin-1. */
export const HeaderText = (wire: string): string => {
  if (!/[\u0080-\u00ff]/.test(wire) || /[\u0100-\uffff]/.test(wire)) return wire
  return Option.getOrElse(utf8(headerByte(wire)), () => wire)
}

const word = String.raw`=\?utf-8(?:\*[a-z-]+)?\?(?:q\?(?:[!-<>@-~]|=[0-9a-f]{2})*|b\?[a-z0-9+/]*={0,2})\?=`
/** Encoded words with only spaces between them. RFC 2047 wants a space or an end around each word. */
const wordRun = new RegExp(String.raw`(?<![^ \t])${word}(?:[ \t]+${word})*(?![^ \t])`, "gi")

const wordByte = (one: string): Uint8Array | undefined => {
  const [, , form = "", content = ""] = one.split("?")
  if (form.toLowerCase() === "b") {
    const byte = Base64.decode(content)
    // A provider writes the one canonical form. Missing padding or stray bits mean that somebody else wrote it.
    return Result.isSuccess(byte) && Base64.encode(byte.success) === content ? byte.success : undefined
  }
  return headerByte(
    content
      .replaceAll("_", " ")
      .replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
  )
}

/**
 * User metadata as it was meant. Amazon and R2 answer text beyond ASCII as RFC 2047 words, in Base64 or in Q form.
 * The bytes of neighbouring words are joined before they are read, because a word may end inside a character. Anything
 * that is not complete and valid stays as it is, and so do words of plain ASCII, which no provider makes. Elsewhere
 * nobody encodes, so a word there is the user's own text.
 *
 * Amazon takes the UTF-8 that we send for Latin-1 and encodes that, so the decoded text is `HeaderWire` once more.
 * There `Ã©` is read as `é`.
 */
export const MetadataText = (wire: string, form: WordForm): string => {
  const text = HeaderText(wire)
  if (form === WordForm.NONE) return text
  return text.replace(wordRun, (run) => {
    const byte: number[] = []
    for (const one of run.split(/[ \t]+/)) {
      const part = wordByte(one)
      if (!part) return run
      byte.push(...part)
    }
    const found = Option.getOrElse(utf8(Uint8Array.from(byte)), () => "")
    // A line break in a header would be refused, or worse, start another header.
    const broken = Array.from(found).some((one) => one < " " || one === "\x7f")
    if (broken || !/[^\0-\x7f]/.test(found)) return run
    return form === WordForm.LATIN ? HeaderText(found) : found
  })
}

export const HashPayload = (byte: Uint8Array) =>
  Effect.flatMap(Digest.Digest, (digest) => digest.digestHex(Digest.sha256, byte))

export interface SignInput {
  readonly method: string
  /** With the port, when it is not the scheme's own. */
  readonly host: string
  /** Percent-encoded exactly as it travels. S3 does not normalize it, so neither does the signature. */
  readonly path: string
  /** Names and values already percent-encoded, in any order. */
  readonly query: ReadonlyArray<readonly [name: string, value: string]>
  /** Lowercase names. All are signed except `content-length`, which the transport owns. */
  readonly header: Readonly<Record<string, string>>
  readonly payload: string
  readonly region: string
  readonly credential: Connection["credential"]
  readonly epoch: number
}

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

/** Only for the signed text. A name or metadata value may have two spaces, and what is sent must keep them. */
const canonicalValue = (value: string) => {
  if (value.length === 0) return value
  const first = value.charCodeAt(0)
  const last = value.charCodeAt(value.length - 1)
  if (first !== 32 && first !== 9 && last !== 32 && last !== 9 && !value.includes("  ")) return value
  return value.replace(/^[ \t]+|[ \t]+$/g, "").replace(/ +/g, " ")
}

const formatQuery = (query: ReadonlyArray<readonly [name: string, value: string]>): string => {
  if (query.length === 0) return ""
  if (query.length === 1) {
    const first = query[0]
    return first === undefined ? "" : `${first[0]}=${first[1]}`
  }
  return query
    .toSorted(([left, first], [right, second]) => compare(left, right) || compare(first, second))
    .map(([name, value]) => `${name}=${value}`)
    .join("&")
}

const signingKeyOf = Effect.fnUntraced(function* (
  mac: Mac.Mac["Service"],
  secret: string,
  day: string,
  region: string
) {
  let cache = signingKeyCache.get(mac)
  if (cache === undefined) {
    cache = new Map()
    signingKeyCache.set(mac, cache)
  }
  const slot = `${day}\0${region}\0${secret}`
  const existing = cache.get(slot)
  if (existing !== undefined) return existing
  const hmac = Effect.fnUntraced(function* (key: Uint8Array, data: Uint8Array) {
    return yield* mac.sign(yield* Mac.key(Mac.hmacSha256, key), data)
  })
  const kDate = yield* hmac(encoder.encode(`AWS4${secret}`), headerByte(day))
  const kRegion = yield* hmac(kDate, headerByte(region))
  const kService = yield* hmac(kRegion, ServiceBytes)
  const kSigning = yield* hmac(kService, RequestBytes)
  const derived = yield* Mac.key(Mac.hmacSha256, kSigning)
  if (cache.size >= SigningKeyCacheLimit) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(slot, derived)
  return derived
})

/** AWS Signature Version 4 for S3. Returns the given headers and those that authorize the request. */
export const Sign = Effect.fnUntraced(function* (input: SignInput) {
  const [digest, mac] = [yield* Digest.Digest, yield* Mac.Mac]
  const { accessKeyId, secretAccessKey, sessionToken } = input.credential
  const { day, instant } = instantOf(input.epoch)

  const header: Record<string, string> = {}
  let hasExtra = false
  for (const name in input.header) {
    if (name === "content-length") continue
    const value = input.header[name]
    if (value !== undefined) {
      header[name] = value
      hasExtra = true
    }
  }
  header["x-amz-content-sha256"] = input.payload
  header["x-amz-date"] = instant
  const token = sessionToken === undefined ? undefined : Redacted.value(sessionToken)
  if (token !== undefined) header["x-amz-security-token"] = token

  let signedHeader: string
  let canonicalHeaders: string
  if (!hasExtra) {
    if (token === undefined) {
      signedHeader = "host;x-amz-content-sha256;x-amz-date"
      canonicalHeaders = `host:${canonicalValue(input.host)}\nx-amz-content-sha256:${input.payload}\nx-amz-date:${instant}`
    } else {
      signedHeader = "host;x-amz-content-sha256;x-amz-date;x-amz-security-token"
      canonicalHeaders =
        `host:${canonicalValue(input.host)}\n` +
        `x-amz-content-sha256:${input.payload}\n` +
        `x-amz-date:${instant}\n` +
        `x-amz-security-token:${canonicalValue(token)}`
    }
  } else {
    const entries: Array<readonly [string, string]> = [["host", input.host]]
    for (const name in header) {
      const value = header[name]
      if (value !== undefined) entries.push([name, value])
    }
    entries.sort(([left], [right]) => compare(left, right))
    signedHeader = entries.map(([name]) => name).join(";")
    canonicalHeaders = entries.map(([name, value]) => `${name}:${canonicalValue(value)}`).join("\n")
  }

  const query = formatQuery(input.query)
  const canonical = `${input.method}\n${input.path}\n${query}\n${canonicalHeaders}\n\n${signedHeader}\n${input.payload}`

  const scope = `${day}/${input.region}/${Service}/aws4_request`
  // Every value here is one character per byte, so hashing the characters hashes what travels.
  const hash = yield* digest.digestHex(Digest.sha256, headerByte(canonical))
  const signingKey = yield* signingKeyOf(mac, Redacted.value(secretAccessKey), day, input.region)
  const signature = Hex.encode(yield* mac.sign(signingKey, headerByte(`${Algorithm}\n${instant}\n${scope}\n${hash}`)))
  header["authorization"] =
    `${Algorithm} Credential=${Redacted.value(accessKeyId)}/${scope}, SignedHeaders=${signedHeader}, Signature=${signature}`
  return header
})

/** Escapes any text for a query. */
export const EncodeQueryText = (text: string): string => EncodeQuery(EncodeKey(text))
