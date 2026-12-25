import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

import { Effect } from "effect"

import { EncodeKey } from "@/shared/dto/key.dto"

/** What a request gets instead of its ordinary answer. */
export const ShopFault = {
  /** Nothing is done, and the line is cut. */
  LOST: "lost",
  /** It is done, and the line is cut. */
  SILENT: "silent",
  /** Nothing is done, and the provider says that it failed. */
  FAILED: "failed",
  /** It is done, and the provider says that it failed. */
  LIED: "lied",
  /** The line is cut, and only later it is done all the same. */
  LATE: "late"
} as const
export type ShopFault = (typeof ShopFault)[keyof typeof ShopFault]

interface Held {
  readonly byte: Uint8Array<ArrayBuffer>
  readonly etag: string
  readonly type: string
  readonly modified: number
  readonly metadata: Readonly<Record<string, string>>
}
interface Coming {
  readonly bucket: string
  readonly key: string
  readonly type: string
  readonly metadata: Readonly<Record<string, string>>
  readonly part: Map<number, { readonly byte: Uint8Array<ArrayBuffer>; readonly etag: string }>
}

/** Longer than a service tries again by itself. */
const LATE = 5_000
const START = Date.UTC(2026, 7, 14, 1)
const md5 = (byte: Uint8Array) => new Bun.CryptoHasher("md5").update(byte).digest("hex")
const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
const header = (date: number) => new Date(date).toUTCString()

/**
 * An S3 server in memory, strict about conditions, that keeps what it was asked. Its clock only moves with a write, so
 * that two of them that are asked the same say the same.
 */
export const MakeShop = async (
  option: {
    readonly fault?: (serial: number, line: string) => ShopFault | undefined
  } = {}
) => {
  const bucket = new Map<string, Map<string, Held>>()
  const coming = new Map<string, Coming>()
  const line: string[] = []
  const late: Promise<void>[] = []
  let tick = 0
  let serial = 0

  const put = (into: string, key: string, byte: Uint8Array<ArrayBuffer> | string, type = "text/plain") => {
    const content = typeof byte === "string" ? new TextEncoder().encode(byte) : byte
    const own = bucket.get(into) ?? new Map<string, Held>()
    bucket.set(into, own)
    own.set(key, { byte: content, etag: `"${md5(content)}"`, type, modified: START + tick++ * 1_000, metadata: {} })
  }
  const xml = (text: string, status = 200) =>
    new Response(`<?xml version="1.0" encoding="UTF-8"?>${text}`, {
      status,
      headers: { "content-type": "application/xml" }
    })
  const refuse = (status: number, code: string) =>
    xml(`<Error><Code>${code}</Code><Message>${code}</Message></Error>`, status)
  const metadataOf = (request: Request) =>
    Object.fromEntries(
      Array.from(request.headers).flatMap(([name, value]) => (name.startsWith("x-amz-meta-") ? [[name, value]] : []))
    )
  const factOf = (one: Held) => ({
    etag: one.etag,
    "last-modified": header(one.modified),
    "content-type": one.type,
    ...one.metadata
  })
  /** Whether the conditions of the request allow it to change what is there. */
  const allowed = (request: Request, now: Held | undefined) => {
    const match = request.headers.get("if-match")
    if (request.headers.get("if-none-match") === "*" && now) return false
    return match === null || now?.etag === match
  }
  const list = (name: string, query: URLSearchParams) => {
    const own = bucket.get(name)
    if (!own) return refuse(404, "NoSuchBucket")
    const prefix = query.get("prefix") ?? ""
    const delimiter = query.get("delimiter") ?? ""
    const after = query.get("continuation-token") ?? query.get("start-after") ?? ""
    const most = Number(query.get("max-keys") ?? 1_000)
    const seen = new Set<string>()
    const row: string[] = []
    let last = ""
    let more = false
    // The order of S3 is that of UTF-8 bytes, which is not that of JavaScript.
    const all = Array.from(own.keys()).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
    for (const key of all) {
      if (!key.startsWith(prefix)) continue
      const end = delimiter === "" ? -1 : key.indexOf(delimiter, prefix.length)
      const name = end < 0 ? key : key.slice(0, end + 1)
      if (Buffer.compare(Buffer.from(name), Buffer.from(after)) <= 0 || seen.has(name)) continue
      if (seen.size >= most) {
        more = true
        break
      }
      seen.add(name)
      last = name
      const one = own.get(key)
      if (end >= 0) row.push(`<CommonPrefixes><Prefix>${EncodeKey(name)}</Prefix></CommonPrefixes>`)
      else if (one)
        row.push(
          `<Contents><Key>${EncodeKey(key)}</Key><LastModified>${new Date(one.modified).toISOString()}</LastModified><ETag>${escape(one.etag)}</ETag><Size>${one.byte.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`
        )
    }
    return xml(
      `<ListBucketResult><Name>${name}</Name><Prefix>${EncodeKey(prefix)}</Prefix><KeyCount>${seen.size}</KeyCount><MaxKeys>${most}</MaxKeys><EncodingType>url</EncodingType><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${escape(last)}</NextContinuationToken>` : ""}${row.join("")}</ListBucketResult>`
    )
  }
  const read = (request: Request, name: string, key: string) => {
    const one = bucket.get(name)?.get(key)
    if (!one) return request.method === "HEAD" ? new Response(null, { status: 404 }) : refuse(404, "NoSuchKey")
    const match = request.headers.get("if-match")
    if (match !== null && match !== one.etag) return refuse(412, "PreconditionFailed")
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") ?? "")
    const start = Number(range?.[1] ?? 0)
    const end = range?.[2] ? Math.min(Number(range[2]) + 1, one.byte.length) : one.byte.length
    if (range && start >= one.byte.length) return refuse(416, "InvalidRange")
    const own = {
      ...factOf(one),
      "accept-ranges": "bytes",
      "content-length": String(end - start),
      ...(range ? { "content-range": `bytes ${start}-${end - 1}/${one.byte.length}` } : {})
    }
    return new Response(request.method === "HEAD" ? null : one.byte.slice(start, end), {
      status: range ? 206 : 200,
      headers: own
    })
  }
  const sourceOf = (request: Request) => {
    const path = decodeURIComponent(request.headers.get("x-amz-copy-source") ?? "").replace(/^\//, "")
    const cut = path.indexOf("/")
    const one = bucket.get(path.slice(0, cut))?.get(path.slice(cut + 1))
    const match = request.headers.get("x-amz-copy-source-if-match")
    if (!one) return refuse(404, "NoSuchKey")
    return match !== null && match !== one.etag ? refuse(412, "PreconditionFailed") : one
  }
  const write = (request: Request, name: string, key: string, body: Uint8Array<ArrayBuffer>) => {
    const own = bucket.get(name)
    if (!own) return refuse(404, "NoSuchBucket")
    if (!allowed(request, own.get(key))) return refuse(412, "PreconditionFailed")
    const copying = request.headers.has("x-amz-copy-source")
    const source = copying ? sourceOf(request) : undefined
    if (source instanceof Response) return source
    const byte = source?.byte ?? body
    const replaced = request.headers.get("x-amz-metadata-directive") === "REPLACE" || !source
    const one: Held = {
      byte,
      etag: `"${md5(byte)}"`,
      type: replaced ? (request.headers.get("content-type") ?? "binary/octet-stream") : source.type,
      modified: START + tick++ * 1_000,
      metadata: replaced ? metadataOf(request) : source.metadata
    }
    own.set(key, one)
    return copying
      ? xml(
          `<CopyObjectResult><LastModified>${new Date(one.modified).toISOString()}</LastModified><ETag>${escape(one.etag)}</ETag></CopyObjectResult>`
        )
      : new Response(null, { headers: { etag: one.etag } })
  }
  const part = (request: Request, id: string, number: number, body: Uint8Array<ArrayBuffer>) => {
    const one = coming.get(id)
    if (!one) return refuse(404, "NoSuchUpload")
    const source = request.headers.has("x-amz-copy-source") ? sourceOf(request) : undefined
    if (source instanceof Response) return source
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("x-amz-copy-source-range") ?? "")
    const byte = source ? (range ? source.byte.slice(Number(range[1]), Number(range[2]) + 1) : source.byte) : body
    const etag = `"${md5(byte)}"`
    one.part.set(number, { byte, etag })
    return source
      ? xml(
          `<CopyPartResult><LastModified>${new Date(START).toISOString()}</LastModified><ETag>${escape(etag)}</ETag></CopyPartResult>`
        )
      : new Response(null, { headers: { etag } })
  }
  const complete = (request: Request, id: string, body: string) => {
    const one = coming.get(id)
    const own = one && bucket.get(one.bucket)
    if (!one || !own) return refuse(404, "NoSuchUpload")
    if (!allowed(request, own.get(one.key))) return refuse(412, "PreconditionFailed")
    const number = Array.from(body.matchAll(/<PartNumber>(\d+)</g), ([, text]) => Number(text))
    const all = number.map((at) => one.part.get(at))
    if (all.some((found) => !found)) return refuse(400, "InvalidPart")
    const byte = new Uint8Array(Buffer.concat(all.map((found) => found?.byte ?? new Uint8Array())))
    const etag = `"${md5(Buffer.concat(all.map((found) => Buffer.from((found?.etag ?? "").slice(1, -1), "hex"))))}-${all.length}"`
    own.set(one.key, { byte, etag, type: one.type, modified: START + tick++ * 1_000, metadata: one.metadata })
    coming.delete(id)
    return xml(`<CompleteMultipartUploadResult><ETag>${escape(etag)}</ETag></CompleteMultipartUploadResult>`)
  }
  const answer = (request: Request, url: URL, body: Uint8Array<ArrayBuffer>): Response => {
    const path = decodeURIComponent(url.pathname).slice(1)
    if (path === "")
      return xml(
        `<ListAllMyBucketsResult><Buckets>${Array.from(bucket.keys(), (name) => `<Bucket><Name>${name}</Name><CreationDate>${new Date(START).toISOString()}</CreationDate></Bucket>`).join("")}</Buckets></ListAllMyBucketsResult>`
      )
    const cut = path.indexOf("/")
    const name = cut < 0 ? path : path.slice(0, cut)
    const key = cut < 0 ? "" : path.slice(cut + 1)
    const query = url.searchParams
    const id = query.get("uploadId")
    if (key === "") return list(name, query)
    switch (request.method) {
      case "GET":
        if (id === null) return read(request, name, key)
        return xml(
          `<ListPartsResult><IsTruncated>false</IsTruncated>${Array.from(coming.get(id)?.part ?? [], ([number, one]) => `<Part><PartNumber>${number}</PartNumber><ETag>${escape(one.etag)}</ETag><Size>${one.byte.length}</Size></Part>`).join("")}</ListPartsResult>`,
          coming.has(id) ? 200 : 404
        )
      case "HEAD":
        return read(request, name, key)
      case "PUT":
        return id === null ? write(request, name, key, body) : part(request, id, Number(query.get("partNumber")), body)
      case "POST": {
        if (id !== null) return complete(request, id, new TextDecoder().decode(body))
        const own = `upload-${coming.size}-${tick++}`
        const type = request.headers.get("content-type") ?? "binary/octet-stream"
        coming.set(own, { bucket: name, key, type, metadata: metadataOf(request), part: new Map() })
        return xml(`<InitiateMultipartUploadResult><UploadId>${own}</UploadId></InitiateMultipartUploadResult>`)
      }
      case "DELETE": {
        if (id !== null) return new Response(null, { status: coming.delete(id) ? 204 : 404 })
        const own = bucket.get(name)
        if (!allowed(request, own?.get(key))) return refuse(412, "PreconditionFailed")
        own?.delete(key)
        return new Response(null, { status: 204 })
      }
      default:
        return refuse(405, "MethodNotAllowed")
    }
  }

  const asked = [
    "if-match",
    "if-none-match",
    "range",
    "x-amz-copy-source",
    "x-amz-copy-source-if-match",
    "x-amz-copy-source-range",
    "x-amz-metadata-directive"
  ]
  const listen = async (ask: IncomingMessage, reply: ServerResponse) => {
    const url = new URL(ask.url ?? "/", "http://shop")
    const body = new Uint8Array(Buffer.concat(await Array.fromAsync(ask)))
    const request = new Request(url, {
      method: ask.method ?? "GET",
      headers: Object.entries(ask.headersDistinct).flatMap(([name, all]) => (all ?? []).map((one) => [name, one]))
    })
    const text = [
      request.method,
      decodeURIComponent(url.pathname),
      ...Array.from(url.searchParams, ([name, value]) => `${name}=${value}`).sort(),
      ...asked.flatMap((name) => (request.headers.has(name) ? [`${name}=${request.headers.get(name)}`] : [])),
      ...(body.length > 0 ? [`${body.length} byte`] : [])
    ].join(" ")
    line.push(text)
    const fault = option.fault?.(serial++, text)
    if (fault === ShopFault.LATE) {
      ask.socket.destroy()
      late.push(Bun.sleep(LATE).then(() => void answer(request, url, body)))
      return
    }
    const done = fault === ShopFault.LOST || fault === ShopFault.FAILED ? undefined : answer(request, url, body)
    if (fault === ShopFault.LOST || fault === ShopFault.SILENT) {
      ask.socket.destroy()
      return
    }
    const given = fault === undefined && done ? done : refuse(500, "InternalError")
    const content = new Uint8Array(await given.arrayBuffer())
    if (request.method !== "HEAD") given.headers.set("content-length", String(content.length))
    reply.writeHead(given.status, Object.fromEntries(given.headers))
    reply.end(request.method === "HEAD" ? undefined : content)
  }
  const server = createServer((ask, reply) => void listen(ask, reply).catch(() => ask.socket.destroy()))
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const address = server.address()
  return {
    endpoint: `http://127.0.0.1:${typeof address === "object" ? address?.port : 0}`,
    put,
    /** Every object of a bucket as text, in order. */
    content: (name: string) =>
      Array.from(
        bucket.get(name) ?? [],
        ([key, one]) => `${key}=${one.byte.length > 64 ? md5(one.byte) : new TextDecoder().decode(one.byte)}`
      ).sort(),
    line,
    /** Until everything late is done. */
    rest: async () => void (await Promise.all(late)),
    open: coming,
    stop: () => {
      server.closeAllConnections()
      server.close()
    }
  }
}
export type Shop = Awaited<ReturnType<typeof MakeShop>>

export const Shop = (option?: Parameters<typeof MakeShop>[0]) =>
  Effect.acquireRelease(
    Effect.promise(() => MakeShop(option)),
    (shop) => Effect.sync(() => shop.stop())
  )
