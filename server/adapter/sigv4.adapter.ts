import { Effect, Option, Redacted, Result } from "effect"
import { Digest, Mac } from "effect/crypto"
import { Base64, Hex } from "effect/encoding"

import { EncodeKey } from "@/shared/dto/key.dto"

import { WordForm, type Connection } from "../entity/connection.entity"

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const Algorithm = "AWS4-HMAC-SHA256"
const Service = "s3"

/** Stands in for the body's hash, so a body is never read twice. */
export const UnsignedPayload = "UNSIGNED-PAYLOAD"

/** Escapes text for a query, where `/` is not special. Percent sequences of an `ObjectKey` are kept as they are. */
export const EncodeQuery = (wire: string): string => wire.replaceAll("/", "%2F")

/** Header values are bytes, which `fetch` takes as one character each. Text beyond ASCII travels as UTF-8. */
export const HeaderWire = (text: string): string =>
  Array.from(encoder.encode(text), (byte) => String.fromCharCode(byte)).join("")

const headerByte = (wire: string) => Uint8Array.from(wire, (character) => character.charCodeAt(0))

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
const canonicalValue = (value: string) => value.replace(/^[ \t]+|[ \t]+$/g, "").replace(/ +/g, " ")

/** AWS Signature Version 4 for S3. Returns the given headers and those that authorize the request. */
export const Sign = Effect.fnUntraced(function* (input: SignInput) {
  const [digest, mac] = [yield* Digest.Digest, yield* Mac.Mac]
  const { accessKeyId, secretAccessKey, sessionToken } = input.credential
  const instant = new Date(input.epoch).toISOString().replace(/[-:]|\.\d+/g, "")
  const day = instant.slice(0, 8)
  const { "content-length": _, ...given } = input.header

  const header: Record<string, string> = {
    ...given,
    "x-amz-content-sha256": input.payload,
    "x-amz-date": instant,
    ...(sessionToken === undefined ? {} : { "x-amz-security-token": Redacted.value(sessionToken) })
  }
  const signed = Object.entries({ ...header, host: input.host }).sort(([left], [right]) => compare(left, right))
  const name = signed.map(([name]) => name).join(";")
  const query = input.query
    .toSorted(([left, first], [right, second]) => compare(left, right) || compare(first, second))
    .map(([name, value]) => `${name}=${value}`)
    .join("&")
  const canonical = [
    input.method,
    input.path,
    query,
    ...signed.map(([name, value]) => `${name}:${canonicalValue(value)}`),
    "",
    name,
    input.payload
  ].join("\n")

  const scope = `${day}/${input.region}/${Service}/aws4_request`
  // Every value here is one character per byte, so hashing the characters hashes what travels.
  const hash = yield* digest.digestHex(Digest.sha256, headerByte(canonical))
  const hmac = Effect.fnUntraced(function* (secret: Uint8Array, text: string) {
    return yield* mac.sign(yield* Mac.key(Mac.hmacSha256, secret), encoder.encode(text))
  })
  let key: Uint8Array = encoder.encode(`AWS4${Redacted.value(secretAccessKey)}`)
  for (const part of scope.split("/")) key = yield* hmac(key, part)
  const signature = Hex.encode(yield* hmac(key, [Algorithm, instant, scope, hash].join("\n")))
  const authorization = `${Algorithm} Credential=${Redacted.value(accessKeyId)}/${scope}, SignedHeaders=${name}, Signature=${signature}`
  return { ...header, authorization }
})

/** Escapes any text for a query. */
export const EncodeQueryText = (text: string): string => EncodeQuery(EncodeKey(text))
