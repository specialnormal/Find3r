import { Effect, Layer, Option, Redacted, Result, Stream } from "effect"
import type { Digest, Mac } from "effect/crypto"
import { Base64 } from "effect/encoding"
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http"

import { ProviderReason } from "@/shared/config/error.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { BucketName, KeyPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId, type Credential } from "@/shared/dto/remote.dto"

import type { Connection } from "../entity/connection.entity"
import type { ObjectEntry, ObjectHead } from "../entity/object.entity"
import { S3, type S3Error } from "./s3.adapter"
import { MetadataForm, S3Memory } from "./s3.memory.adapter"
import { HeaderText, HeaderWire, Sign } from "./sigv4.adapter"
import { ReadXml } from "./xml.adapter"

const code: Partial<Record<ProviderReason, string>> = {
  [ProviderReason.ACCESS_DENIED]: "AccessDenied",
  [ProviderReason.INVALID_CREDENTIAL]: "InvalidAccessKeyId",
  [ProviderReason.NO_SUCH_BUCKET]: "NoSuchBucket",
  [ProviderReason.NO_SUCH_KEY]: "NoSuchKey",
  [ProviderReason.NO_SUCH_UPLOAD]: "NoSuchUpload",
  [ProviderReason.PRECONDITION_FAILED]: "PreconditionFailed",
  [ProviderReason.CONDITION_UNSUPPORTED]: "NotImplemented",
  [ProviderReason.NOT_IMPLEMENTED]: "NotImplemented",
  [ProviderReason.INVALID_PART]: "InvalidPart",
  [ProviderReason.INVALID_RANGE]: "InvalidRange",
  [ProviderReason.THROTTLED]: "SlowDown",
  [ProviderReason.INTERNAL]: "InternalError"
}

const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
const tag = (name: string, ...body: ReadonlyArray<string>) => `<${name}>${body.join("")}</${name}>`
const xml = (name: string, ...body: ReadonlyArray<string>) =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${tag(name, ...body)}`)

const refusal = (status: number, name: string, ...extra: ReadonlyArray<string>) =>
  new Response(tag("Error", tag("Code", name), ...extra), { status })

/** AWS writes a space as `+` and escapes `/`. */
const url = (wire: string) => wire.replaceAll("%20", "+").replaceAll("/", "%2F")
const entry = ({ etag, key, modifiedEpoch, size }: ObjectEntry) =>
  tag(
    "Contents",
    tag("Key", url(key)),
    tag("LastModified", new Date(modifiedEpoch).toISOString()),
    tag("ETag", escape(etag)),
    tag("Size", `${size}`)
  )

/** What the provider keeps of a metadata header, as text. Amazon and R2 both undo RFC 2047 words first. */
const keep = (form: MetadataForm, wire: string) => {
  if (form === MetadataForm.RAW) return HeaderText(wire)
  const text = form === MetadataForm.WORD_B ? wire : HeaderText(wire)
  const word = /=\?utf-8\?([qb])\?([^?]*)\?=/i.exec(text)
  if (word?.[0] !== text) return text
  const content = word[2] ?? ""
  const byte =
    word[1]?.toLowerCase() === "b"
      ? Result.getOrElse(Base64.decode(content), () => new Uint8Array())
      : Uint8Array.from(
          content
            .replaceAll("_", " ")
            .replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
          (letter) => letter.charCodeAt(0)
        )
  return new TextDecoder().decode(byte)
}
/** How the provider answers it, copied from real answers of Amazon S3 and Cloudflare R2. */
const show = (form: MetadataForm, text: string) => {
  if (form === MetadataForm.RAW || !/[^\0-\x7f]/.test(text)) return HeaderWire(text)
  const encode = (one: string) => {
    if (form === MetadataForm.WORD_B) return `=?UTF-8?B?${Base64.encode(new TextEncoder().encode(one))}?=`
    const letter = Array.from(HeaderWire(one), (byte) => {
      if (byte === " ") return "_"
      return /[A-Za-z0-9]/.test(byte) ? byte : `=${byte.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`
    })
    return `=?utf-8?Q?${letter.join("")}?=`
  }
  // A space goes with the word behind it.
  return (text.match(/ *[^ ]+| +$/g) ?? []).map(encode).join(" ")
}

const headerOf = ({ etag, header, modifiedEpoch }: ObjectHead, form: MetadataForm): Record<string, string> => {
  const { cacheControl, contentDisposition, contentEncoding, contentLanguage, contentType, metadata } = header
  const named = {
    "content-type": contentType,
    "content-encoding": contentEncoding,
    "content-disposition": contentDisposition,
    "content-language": contentLanguage,
    "cache-control": cacheControl
  }
  return {
    etag,
    "last-modified": new Date(modifiedEpoch).toUTCString(),
    ...Object.fromEntries(
      Object.entries(named).flatMap(([name, value]) => (value === undefined ? [] : [[name, HeaderWire(value)]]))
    ),
    ...Object.fromEntries(Object.entries(metadata).map(([name, value]) => [`x-amz-meta-${name}`, show(form, value)]))
  }
}

/**
 * `S3Memory` behind the S3 REST protocol, so the real client can pass the contract suite without a network. It
 * recomputes every signature from the URL and headers it received and refuses the request when they differ.
 */
export const WireMemoryLayer = (credential: Credential) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const [s3, memory] = [yield* S3, yield* S3Memory]
      const crypto = yield* Effect.context<Digest.Digest | Mac.Mac>()

      const answer = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest, target: URL) {
        const { headers, method } = request
        const [, scope = "", signedName = ""] =
          /Credential=([^,]+), SignedHeaders=([^,]+)/.exec(headers["authorization"] ?? "") ?? []
        const region = scope.split("/")[2] ?? ""
        const query = target.search
          .slice(1)
          .split("&")
          .filter(Boolean)
          .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)] as const)
        const signed = signedName.split(";").filter((name) => name !== "host")
        const expected = yield* Sign({
          method,
          host: target.host,
          path: target.pathname,
          query,
          header: Object.fromEntries(signed.map((name) => [name, headers[name] ?? ""])),
          payload: headers["x-amz-content-sha256"] ?? "",
          region,
          credential,
          epoch: Date.parse((headers["x-amz-date"] ?? "").replace(/^(....)(..)(..T..)(..)(..Z)$/, "$1-$2-$3:$4:$5"))
        }).pipe(Effect.provide(crypto), Effect.orDie)
        if (expected.authorization !== headers["authorization"]) return refusal(403, "SignatureDoesNotMatch")

        const setting = yield* memory.setting(target.origin)
        if (region !== setting.region && region !== "auto") {
          const hint = setting.regionHint ? [tag("Region", setting.region)] : []
          return refusal(400, "AuthorizationHeaderMalformed", ...hint)
        }

        const connection: Connection = {
          remoteId: RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"),
          provider: Provider.CUSTOM,
          endpoint: target.origin,
          region,
          addressing: Addressing.PATH,
          credential: { ...credential, accessKeyId: Redacted.make(scope.split("/")[0] ?? "") }
        }
        const input = new Map(query.map(([name, value]) => [name, decodeURIComponent(value)]))
        const [, bucketText = "", keyText = ""] = /^\/([^/]*)\/?(.*)$/.exec(target.pathname) ?? []
        if (bucketText === "") {
          const found = yield* s3.listBucket(connection)
          const item = found.map(({ createdEpoch, name }) =>
            tag(
              "Bucket",
              tag("Name", name),
              ...Option.match(createdEpoch, {
                onNone: () => [],
                onSome: (epoch) => [tag("CreationDate", new Date(epoch).toISOString())]
              })
            )
          )
          return xml("ListAllMyBucketsResult", tag("Buckets", ...item))
        }

        const bucket = BucketName.make(bucketText)
        if (keyText === "") {
          if (method === "HEAD") {
            const found = yield* s3.headBucket(connection, bucket)
            return new Response(null, { headers: { "x-amz-bucket-region": found.region } })
          }
          const cursor = input.get("continuation-token")
          const page = yield* s3.listObject(connection, {
            bucket,
            prefix: KeyPrefix.make(new Map(query).get("prefix")?.replaceAll("%2F", "/") ?? ""),
            delimiter: input.get("delimiter") === "/",
            limit: Number(input.get("max-keys")),
            ...(cursor === undefined ? {} : { cursor })
          })
          return xml(
            "ListBucketResult",
            tag("EncodingType", "url"),
            tag("IsTruncated", `${Option.isSome(page.cursor)}`),
            ...Option.match(page.cursor, {
              onNone: () => [],
              onSome: (next) => [tag("NextContinuationToken", escape(next))]
            }),
            ...page.object.map(entry),
            ...page.folder.map((folder) => tag("CommonPrefixes", tag("Prefix", url(folder))))
          )
        }

        const address = { bucket, key: ObjectKey.make(keyText) }
        const uploadId = input.get("uploadId")
        const number = Number(input.get("partNumber"))
        const { body } = request
        const sent = body._tag === "Raw" && body.body instanceof Uint8Array ? body.body : new Uint8Array()
        const metadata = Object.fromEntries(
          Object.entries(headers).flatMap(([name, value]) =>
            name.startsWith("x-amz-meta-") ? [[name.slice(11), keep(setting.metadata, value)]] : []
          )
        )
        const text = (name: string, field: string) => {
          const value = headers[name]
          return value === undefined ? {} : { [field]: HeaderText(value) }
        }
        const header = {
          ...text("content-type", "contentType"),
          ...text("content-encoding", "contentEncoding"),
          ...text("content-disposition", "contentDisposition"),
          ...text("content-language", "contentLanguage"),
          ...text("cache-control", "cacheControl"),
          metadata
        }
        const absent = headers["if-none-match"] === "*" ? ({ ifNoneMatch: true } as const) : {}
        const ifMatch = headers["if-match"]
        const [, from = "", sourceKey = ""] = /^\/([^/]*)\/(.*)$/.exec(headers["x-amz-copy-source"] ?? "") ?? []
        const sourceIfMatch = headers["x-amz-copy-source-if-match"]
        const copy = () => ({
          source: { bucket: BucketName.make(from), key: ObjectKey.make(sourceKey) },
          ...(sourceIfMatch === undefined ? {} : { sourceIfMatch })
        })
        const rangeOf = (value: string | undefined) => {
          const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(value ?? "") ?? []
          return start === undefined ? undefined : { start: Number(start), end: Number(end) }
        }

        if (uploadId !== undefined) {
          const upload = { ...address, uploadId }
          if (method === "DELETE") {
            yield* s3.abortUpload(connection, upload)
            return new Response(null, { status: 204 })
          }
          if (method === "GET") {
            const part = (yield* s3.listPart(connection, upload)).map(({ etag, number, size }) =>
              tag("Part", tag("PartNumber", `${number}`), tag("ETag", escape(etag)), tag("Size", `${size}`))
            )
            return xml("ListPartsResult", tag("IsTruncated", "false"), ...part)
          }
          if (method === "POST") {
            const root = yield* Effect.orDie(ReadXml(new TextDecoder().decode(sent)))
            const part = root.child.map(({ child }) => ({
              number: Number(child[0]?.text),
              etag: child[1]?.text ?? "",
              size: 0
            }))
            const { etag } = yield* s3.completeUpload(connection, { ...upload, part, ...absent })
            return xml("CompleteMultipartUploadResult", tag("ETag", escape(etag)))
          }
          const range = rangeOf(headers["x-amz-copy-source-range"])
          if (headers["x-amz-copy-source"] !== undefined) {
            const wanted = range ? { range } : { range: { start: 0, end: 0 }, whole: true as const }
            const part = yield* s3.copyPart(connection, { ...copy(), target: upload, number, ...wanted })
            return xml("CopyPartResult", tag("ETag", escape(part.etag)))
          }
          const part = yield* s3.uploadPart(connection, { ...upload, number, byte: sent })
          return new Response(null, { headers: { etag: part.etag } })
        }

        switch (method) {
          case "HEAD": {
            const head = yield* s3.headObject(connection, address)
            return new Response(null, {
              headers: { ...headerOf(head, setting.metadata), "content-length": `${head.size}` }
            })
          }
          case "GET": {
            const range = rangeOf(headers["range"])
            const found = yield* Effect.scoped(
              s3.getObject(connection, {
                ...address,
                ...(range ? { range } : {}),
                ...(ifMatch === undefined ? {} : { ifMatch })
              })
            )
            const last = (range?.start ?? 0) + found.length - 1
            const partial = range && { "content-range": `bytes ${range.start}-${last}/${found.head.size}` }
            return new Response(found.length === 0 ? null : Stream.toReadableStream(found.body), {
              status: range ? 206 : 200,
              headers: { ...headerOf(found.head, setting.metadata), "content-length": `${found.length}`, ...partial }
            })
          }
          case "DELETE": {
            yield* s3.deleteObject(connection, { ...address, ...(ifMatch === undefined ? {} : { ifMatch }) })
            return new Response(null, { status: 204 })
          }
          case "POST": {
            const upload = yield* s3.createUpload(connection, { ...address, header })
            return xml("InitiateMultipartUploadResult", tag("UploadId", upload.uploadId))
          }
          default: {
            if (sourceKey !== "") {
              const { etag } = yield* s3.copyObject(connection, { ...copy(), target: address, ...absent })
              return xml("CopyObjectResult", tag("ETag", escape(etag)))
            }
            const { etag } = yield* s3.putObject(connection, { ...address, byte: sent, header, ...absent })
            return new Response(null, { headers: { etag } })
          }
        }
      })

      const refuse = ({ reason, status = 500 }: S3Error) => refusal(status, code[reason] ?? "InvalidRequest")

      return HttpClient.make((request, target) =>
        answer(request, target).pipe(
          Effect.catch((error) => Effect.succeed(refuse(error))),
          Effect.map((response) =>
            HttpClientResponse.fromWeb(request, request.method === "HEAD" ? new Response(null, response) : response)
          )
        )
      )
    })
  )
