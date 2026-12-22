import { Data, Effect, Option, Schedule, Stream } from "effect"

import { EncodeKey } from "@/shared/dto/key.dto"

import { ReadOpenUpload } from "./fence"

export interface OriginSetting {
  readonly endpoint: string
  readonly region: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string
}

export class OriginError extends Data.TaggedError("OriginError")<{
  readonly message: string
  readonly status?: number
  readonly code?: string
}> {}

const codeOf = (text: string) => /<Code>([A-Za-z0-9.]{1,64})</.exec(text)?.[1]
const hex = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex")
const mac = (key: string | Uint8Array, text: string) => new Bun.CryptoHasher("sha256", key).update(text).digest()

/**
 * A second, separate S3 client. The seeder and the smoke test look at a bucket through it, so a mistake in the
 * server's own adapter cannot hide itself.
 */
export const MakeOrigin = ({ accessKeyId, endpoint, region, secretAccessKey, sessionToken }: OriginSetting) => {
  const open = (
    method: string,
    wire: string,
    option: {
      readonly query?: Readonly<Record<string, string>>
      readonly header?: Readonly<Record<string, string>>
      readonly body?: Uint8Array<ArrayBuffer> | string
    } = {}
  ) =>
    Effect.tryPromise({
      try: async (signal) => {
        const url = new URL(endpoint)
        const date = `${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}`
        const scope = `${date.slice(0, 8)}/${region}/s3/aws4_request`
        const query = Object.entries(option.query ?? {})
          .map(([name, value]) => `${encodeURIComponent(name)}=${EncodeKey(value).replaceAll("/", "%2F")}`)
          .sort()
          .join("&")
        const signed = {
          host: url.host,
          "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
          "x-amz-date": date,
          ...(sessionToken === undefined ? {} : { "x-amz-security-token": sessionToken }),
          // Garage refuses any x-amz header that is not signed.
          ...Object.fromEntries(Object.entries(option.header ?? {}).filter(([key]) => key.startsWith("x-amz-")))
        }
        const entry = Object.entries(signed).sort(([left], [right]) => (left < right ? -1 : 1))
        const name = entry.map(([key]) => key).join(";")
        const head = entry.map(([key, value]) => `${key}:${value}\n`)
        const canonical = [method, `/${wire}`, query, head.join(""), name, "UNSIGNED-PAYLOAD"].join("\n")
        const key = scope.split("/").reduce<string | Uint8Array>(mac, `AWS4${secretAccessKey}`)
        const sign = mac(key, ["AWS4-HMAC-SHA256", date, scope, hex(canonical)].join("\n")).toString("hex")
        return await fetch(`${endpoint}/${wire}${query && `?${query}`}`, {
          method,
          signal,
          timeout: false,
          redirect: "manual",
          decompress: false,
          headers: {
            ...option.header,
            ...signed,
            authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${name}, Signature=${sign}`
          },
          ...(option.body === undefined ? {} : { body: option.body })
        })
      },
      catch: (cause) => new OriginError({ message: `${method} ${endpoint}/${wire}: ${String(cause)}` })
    })
  const send = (...argument: Parameters<typeof open>) =>
    Effect.flatMap(open(...argument), (response) =>
      Effect.tryPromise({
        try: async () => ({ status: response.status, header: response.headers, body: await response.bytes() }),
        catch: (cause) => new OriginError({ message: `${argument[0]} ${endpoint}/${argument[1]}: ${String(cause)}` })
      })
    )
  const demand = (...argument: Parameters<typeof send>) =>
    Effect.flatMap(send(...argument), (answer) => {
      if (answer.status < 300) return Effect.succeed(answer)
      const text = new TextDecoder().decode(answer.body)
      const code = codeOf(text)
      return Effect.fail(
        new OriginError({
          status: answer.status,
          ...(code === undefined ? {} : { code }),
          message: `${argument[0]} ${endpoint}/${argument[1]}: ${answer.status} ${text.slice(0, 300)}`
        })
      )
    })
  /** Every multipart upload below a prefix that is neither finished nor aborted. */
  const openUpload = (bucket: string, prefix: string) =>
    Stream.paginate({ key: "", uploadId: "" }, (marker) =>
      demand("GET", bucket, {
        query: {
          uploads: "",
          "encoding-type": "url",
          prefix,
          ...(marker.key === "" ? {} : { "key-marker": marker.key, "upload-id-marker": marker.uploadId })
        }
      }).pipe(
        Effect.flatMap(({ body }) => ReadOpenUpload(new TextDecoder().decode(body))),
        Effect.map(({ next, upload }) => [upload, Option.fromUndefinedOr(next)] as const)
      )
    ).pipe(Stream.runCollect)
  return {
    /** Waits until the server answers at all. */
    ready: send("GET", "").pipe(
      Effect.filterOrFail(
        ({ status }) => status < 500,
        () => new OriginError({ message: `${endpoint} is not ready` })
      ),
      Effect.retry(Schedule.max([Schedule.spaced("200 millis"), Schedule.recurs(150)]))
    ),
    /** Keeps a bucket that is already there. */
    createBucket: (bucket: string) =>
      Effect.catchIf(
        Effect.asVoid(demand("PUT", bucket)),
        ({ status }) => status === 409,
        () => Effect.void
      ),
    /** `key` is in wire form, so any bytes can be written. */
    put: (bucket: string, key: string, body: Uint8Array<ArrayBuffer> | string, header: Record<string, string> = {}) =>
      demand("PUT", `${bucket}/${key}`, { body, header }),
    get: (bucket: string, key: string) => send("GET", `${bucket}/${key}`),
    remove: (bucket: string, key: string) => demand("DELETE", `${bucket}/${key}`),
    removeVersion: (bucket: string, key: string, versionId: string) =>
      demand("DELETE", `${bucket}/${key}`, { query: { versionId } }),
    /** The provider's answer about old versions, whatever it is. */
    versioned: (bucket: string) =>
      Effect.map(send("GET", bucket, { query: { versioning: "" } }), ({ body, status }) => {
        const text = new TextDecoder().decode(body)
        return { status, code: codeOf(text), body: text }
      }),
    /** The SHA-256 of an object of any size, read as a stream. */
    digest: (bucket: string, key: string) =>
      Effect.flatMap(open("GET", `${bucket}/${key}`), (response) =>
        Effect.tryPromise({
          try: async () => {
            const hash = new Bun.CryptoHasher("sha256")
            if (response.status !== 200) throw new Error(`status ${response.status}`)
            for await (const chunk of response.body ?? []) hash.update(chunk)
            return hash.digest("hex")
          },
          catch: (cause) => new OriginError({ message: `GET ${endpoint}/${bucket}/${key}: ${String(cause)}` })
        })
      ),
    head: (bucket: string, key: string) => send("HEAD", `${bucket}/${key}`),
    /** Sends a condition that is false, to learn whether the provider looks at it at all. */
    putIfAbsent: (bucket: string, key: string, body: string) =>
      send("PUT", `${bucket}/${key}`, { body, header: { "if-none-match": "*" } }),
    /** Up to 1,000 readable keys below a prefix. */
    list: (bucket: string, prefix: string) =>
      Effect.map(demand("GET", bucket, { query: { "list-type": "2", "encoding-type": "url", prefix } }), ({ body }) =>
        Array.from(new TextDecoder().decode(body).matchAll(/<Key>([^<]*)<\/Key>/g), ([, key = ""]) =>
          decodeURIComponent(key.replaceAll("+", "%20"))
        ).sort()
      ),
    openUpload,
    /** Keys of multipart uploads nobody finished. */
    unfinished: (bucket: string, prefix: string) =>
      Effect.map(openUpload(bucket, prefix), (found) => found.map(({ key }) => key))
  }
}
export type Origin = ReturnType<typeof MakeOrigin>
