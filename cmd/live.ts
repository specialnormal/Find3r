import { Data, Effect, Predicate, Redacted, Result, Schema } from "effect"

import { ProviderReason } from "@/shared/config/error.config"
import type { GuardState } from "@/shared/config/remote.config"
import type { ValueOf } from "@/shared/config/value.config"
import { BucketName } from "@/shared/dto/key.dto"
import { Endpoint } from "@/shared/dto/remote.dto"

/** The message is safe to print. */
export class LiveError extends Data.TaggedError("LiveError")<{ readonly message: string }> {}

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

/** Reads `name=value` lines. A failure names the line or the field and never what stands there. */
export const ReadSetting = Effect.fnUntraced(function* (text: string) {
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
  return yield* Effect.mapError(
    Schema.decodeUnknownEffect(Setting)(found),
    () => new LiveError({ message: "The file is not usable." })
  )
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
  if (error instanceof LiveError) return error.message
  if (error instanceof Error && !Predicate.hasProperty(error, "_tag")) return error.name
  const fact = ["_tag", "reason", "status", "code", "detail"].flatMap((name) =>
    Predicate.hasProperty(error, name) && (Predicate.isString(error[name]) || Predicate.isNumber(error[name]))
      ? [`${error[name]}`]
      : []
  )
  return fact.join(" ") || "something unexpected"
}
