import { Data, Effect, Option, Predicate, Redacted, Result, Schema } from "effect"

import type { S3Error } from "@/server/adapter/s3.adapter"
import { ReadXml } from "@/server/adapter/xml.adapter"
import { ProviderReason } from "@/shared/config/error.config"
import { Provider, type GuardState } from "@/shared/config/remote.config"
import type { ValueOf } from "@/shared/config/value.config"
import { BucketName } from "@/shared/dto/key.dto"
import { Endpoint } from "@/shared/dto/remote.dto"

import { FenceError } from "./fence"
import { RunError } from "./run"

/** The message is safe to print. */
export class LiveError extends Data.TaggedError("LiveError")<{
  readonly message: string
  /** The provider never answered, see `IsSilent`. */
  readonly silent?: true
}> {}

const Secret = Schema.RedactedFromValue(Schema.String.check(Schema.isPattern(/^[\x21-\x7e]+$/)))
const field = {
  endpoint: Endpoint,
  region: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/)),
  bucket: BucketName,
  access_key_id: Secret,
  secret_access_key: Secret,
  session_token: Schema.optionalKey(Secret)
} as const
const Setting = Schema.Struct(field)
/** One provider, as its file names it. */
export interface LiveSetting extends Schema.Schema.Type<typeof Setting> {}

/** An account at Cloudflare R2, where a jurisdiction such as `eu` may follow the account. */
const CloudflareOrigin = /^https:\/\/[0-9a-f]{32}(?:\.[a-z]+)?\.r2\.cloudflarestorage\.com$/

/**
 * Reads `name=value` lines. What is excused for R2 may not be excused elsewhere, so its file leads to R2 only. A failure
 * names the line or the field and never what stands there.
 */
export const ReadSetting = Effect.fnUntraced(function* (provider: Provider, text: string) {
  const found: Record<string, string> = {}
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim()
    if (line === "" || line.startsWith("#")) continue
    const at = line.indexOf("=")
    if (at < 0) return yield* new LiveError({ message: `Line ${index + 1} is not name=value.` })
    const name = line.slice(0, at).trim()
    if (!Object.hasOwn(field, name)) {
      return yield* new LiveError({ message: `Line ${index + 1} has a name that is not known.` })
    }
    found[name] = line.slice(at + 1).trim()
  }
  for (const [name, schema] of Object.entries(field)) {
    if (name === "session_token" && found[name] === undefined) continue
    if (Result.isFailure(Schema.decodeUnknownResult(schema)(found[name]))) {
      return yield* new LiveError({ message: `${name} is missing or not usable.` })
    }
  }
  const setting = yield* Effect.mapError(
    Schema.decodeUnknownEffect(Setting)(found),
    () => new LiveError({ message: "The file is not usable." })
  )
  const { origin, pathname } = new URL(setting.endpoint)
  if (/[^/]/.test(pathname)) {
    return yield* new LiveError({
      message: "endpoint has a path. Remove everything after the host name. The bucket has a line of its own."
    })
  }
  if (provider === Provider.CLOUDFLARE_R2 && !CloudflareOrigin.test(origin)) {
    return yield* new LiveError({
      message:
        "endpoint must be https://<account>.r2.cloudflarestorage.com, or with a jurisdiction such as <account>.eu.r2.cloudflarestorage.com."
    })
  }
  return { ...setting, endpoint: origin }
})

/** Everything in the file except the region. A host and a bucket name tell whose account it is. */
export const SecretOf = (setting: LiveSetting): ReadonlyArray<string> => [
  new URL(setting.endpoint).host,
  setting.bucket,
  Redacted.value(setting.access_key_id),
  Redacted.value(setting.secret_access_key),
  ...(setting.session_token ? [Redacted.value(setting.session_token)] : [])
]

/** Replaces the values in anything that is about to be printed, also in their percent-encoded form. */
export const Scrub = (secret: ReadonlyArray<string>) => {
  // The longest first, because one value may be part of another.
  const form = secret.flatMap((one) => [one, encodeURIComponent(one)]).sort((left, right) => right.length - left.length)
  return (text: string) => form.reduce((rest, one) => rest.replaceAll(one, "***"), text)
}

/** What a provider said about the versions of a bucket. */
export interface VersionAnswer {
  readonly status: number
  readonly code: string | undefined
  readonly body: string
}

/**
 * Stops before the first write unless the bucket certainly never kept versions. A suspended bucket counts as one that
 * does, because a delete leaves a marker there.
 */
export const RequireNoVersion = Effect.fnUntraced(function* (
  provider: Provider,
  { body, code, status }: VersionAnswer
) {
  // R2 has no versions: it implements neither GetBucketVersioning nor PutBucketVersioning. A key for objects may not
  // read the settings of a bucket, so R2 answers it with 403. `ReadSetting` made sure that this is R2.
  const unknown = status === 501 || code === "NotImplemented" || (status === 403 && code === "AccessDenied")
  if (provider === Provider.CLOUDFLARE_R2 && unknown) return
  const root = status === 200 ? Option.getOrUndefined(yield* Effect.option(ReadXml(body))) : undefined
  const kept = root?.child.some(({ name }) => name === "Status")
  // Only an empty configuration says "never". Anything else in it may mean something that is not known here.
  const never = root?.child.length === 0 && root.text.trim() === ""
  if (root?.name !== "VersioningConfiguration" || !(kept || never)) {
    return yield* new LiveError({
      message: `The provider does not say whether the bucket keeps old versions (${[status, ...(code ? [code] : [])].join(" ")}). Nothing was written. ${provider === Provider.CLOUDFLARE_R2 ? "Check the key and the bucket." : "Allow the key s3:GetBucketVersioning on this bucket."}`
    })
  }
  if (kept) {
    return yield* new LiveError({
      message:
        "The bucket keeps old versions, or once did, so nothing could be removed for good. Nothing was written. Use a bucket that never had versioning."
    })
  }
})

const Answer = { ENFORCED: "enforced", IGNORED: "ignored", REFUSED: "refused" } as const
/** What a provider does with a condition that is false. */
export const ConditionAnswer = {
  ...Answer,
  /** From the failure of the request, or from its success. Undefined when the answer says nothing about it. */
  of: (reason: ProviderReason | undefined): ConditionAnswer | undefined => {
    if (reason === undefined) return Answer.IGNORED
    if (reason === ProviderReason.PRECONDITION_FAILED) return Answer.ENFORCED
    return reason === ProviderReason.CONDITION_UNSUPPORTED ? Answer.REFUSED : undefined
  }
} as const
export type ConditionAnswer = ValueOf<typeof Answer>

export interface GuardLine {
  readonly request: string
  readonly header: string
  readonly status: number
  readonly code: string | undefined
  readonly answer: ConditionAnswer
}

/** One guard of the app covers several requests, and is proven only when the provider enforces all of them. */
export const GuardProblem = (line: ReadonlyArray<GuardLine>, guard: GuardState): string | undefined => {
  const expected = line.every(({ answer }) => answer === Answer.ENFORCED) ? "proven" : "unsupported"
  const name = line.map(({ request }) => request).join(" and ")
  return guard === expected ? undefined : `The app says ${guard} for ${name}, but it is ${expected}.`
}

export const GuardTable = (line: ReadonlyArray<GuardLine & { readonly guard: GuardState }>): string => {
  const row = [
    ["request", "condition", "answer", "effect", "app"],
    ...line.map(({ answer, code, guard, header, request, status }) => [
      request,
      header,
      [status, ...(code ? [code] : [])].join(" "),
      answer,
      guard
    ])
  ]
  const width = [0, 1, 2, 3].map((column) => Math.max(...row.map((cell) => cell[column]?.length ?? 0)))
  return row.map((cell) => cell.map((text, column) => text.padEnd(width[column] ?? 0)).join("  ")).join("\n")
}

/** A host of AWS that does not serve this bucket, to see the redirect. Other providers have one host. */
export const OtherRegion = (endpoint: string, region: string): string | undefined =>
  endpoint === `https://s3.${region}.amazonaws.com`
    ? `https://s3.${region === "us-east-1" ? "eu-west-1" : "us-east-1"}.amazonaws.com`
    : undefined

/** A failure in words that are safe to print. A provider's message may quote the request or an account, so it is left out. */
export const Describe = (error: unknown): string => {
  if (error instanceof LiveError || error instanceof FenceError || error instanceof RunError) return error.message
  if (error instanceof Error && !Predicate.hasProperty(error, "_tag")) return error.name
  const fact = ["_tag", "reason", "status", "code", "detail"].flatMap((name) =>
    Predicate.hasProperty(error, name) && (Predicate.isString(error[name]) || Predicate.isNumber(error[name]))
      ? [`${error[name]}`]
      : []
  )
  return fact.join(" ") || "something unexpected"
}

/** What is wrong with a list, without what is right. Undefined when nothing is. */
export const Difference = (actual: ReadonlyArray<string>, expected: ReadonlyArray<string>): string | undefined => {
  const name = (list: ReadonlyArray<string>) => {
    const shown = list.slice(0, 10).map((one) => JSON.stringify(one))
    return `${shown.join(", ")}${list.length > shown.length ? ` and ${list.length - shown.length} more` : ""}`
  }
  /** Counts, because a key listed twice is wrong too. */
  const without = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) => {
    const count = new Map<string, number>()
    for (const one of right) count.set(one, (count.get(one) ?? 0) + 1)
    return left.filter((one) => {
      const rest = count.get(one) ?? 0
      count.set(one, rest - 1)
      return rest <= 0
    })
  }
  const [missing, unexpected] = [without(expected, actual), without(actual, expected)]
  if (missing.length + unexpected.length > 0) {
    return [
      ...(missing.length > 0 ? [`missing ${name(missing)}`] : []),
      ...(unexpected.length > 0 ? [`unexpected ${name(unexpected)}`] : [])
    ].join("; ")
  }
  const at = actual.findIndex((one, index) => one !== expected[index])
  if (at < 0) return
  return `the order differs from place ${at + 1} on: ${name(actual.slice(at, at + 1))} instead of ${name(expected.slice(at, at + 1))}`
}

/** Names a copy that got no answer. Nothing here can speed it up, so the message must not look like a fault of ours. */
export const Unanswered =
  (size: number) =>
  (error: S3Error): S3Error | LiveError =>
    error.reason === ProviderReason.TIMEOUT
      ? new LiveError({
          silent: true,
          message: `The provider did not answer a copy of ${size / 1024 ** 2} MB. Smaller copies may still work. Look at its status page and try again later.`
        })
      : error

/**
 * Whether a request got no answer, which may be the provider's trouble and no defect. The time limit of a whole check
 * does not count, because the app itself may hang.
 */
export const IsSilent = (error: unknown): boolean =>
  error instanceof LiveError
    ? error.silent === true
    : Predicate.hasProperty(error, "reason") && error.reason === ProviderReason.TIMEOUT

export interface LiveFailure {
  readonly name: string
  readonly silent: boolean
}

/** Every check that did not pass, those without an answer apart. Undefined when all passed. */
export const Summary = (failure: ReadonlyArray<LiveFailure>): string | undefined => {
  if (failure.length === 0) return
  const row = (title: string, silent: boolean) => {
    const name = failure.flatMap((one) => (one.silent === silent ? [one.name] : []))
    return name.length > 0 ? [`  ${title}: ${name.join(", ")}`] : []
  }
  return [
    `${failure.length} ${failure.length === 1 ? "check" : "checks"} did not pass.`,
    ...row("failed", false),
    ...row("provider did not answer", true)
  ].join("\n")
}
