import { Context, Effect, Layer, Option, Predicate, Schema, type Cause } from "effect"
import { Headers, HttpClient, HttpClientRequest, type HttpClientError } from "effect/http"

import { ReportLimit } from "@/shared/config/report.config"
import type { ValueOf } from "@/shared/config/value.config"

export const SentryReason = {
  /** Nobody was reached, so nothing can have arrived. */
  OFFLINE: "offline",
  /** No answer came. It may have arrived. */
  SILENT: "silent"
} as const
export type SentryReason = ValueOf<typeof SentryReason>

export class SentryError extends Schema.TaggedError<SentryError>()("SentryError", {
  reason: Schema.Enum(SentryReason),
  detail: Schema.String
}) {}

/** What the system says when there is no such name, or nobody at the address. Anything else may come after the letter left. */
const unreached: ReadonlySet<unknown> = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "ConnectionRefused",
  "FailedToOpenSocket"
])
const isUnreached = (error: HttpClientError.HttpClientError | Cause.TimeoutError) =>
  error._tag === "HttpClientError" &&
  error.reason._tag === "TransportError" &&
  Predicate.hasProperty(error.reason.cause, "code") &&
  unreached.has(error.reason.cause.code)

export interface SentryLetter {
  readonly address: string
  readonly key: string
  /** A whole envelope. */
  readonly body: string
}
export interface SentryAnswer {
  readonly status: number
  /** Both say how long to wait, and with what. */
  readonly limit: string | null
  readonly retry: string | null
}

/** One request to sentry.io. It never tries again. */
export interface SentryInterface {
  readonly post: (letter: SentryLetter) => Effect.Effect<SentryAnswer, SentryError>
}

export class Sentry extends Context.Service<Sentry, SentryInterface>()("find3r/Sentry") {}

/** Written here and not by Sentry's own package, which adds host names, addresses and what happened before by itself. */
export const SentryLayer = Layer.effect(
  Sentry,
  Effect.map(HttpClient.HttpClient, (client) =>
    Sentry.of({
      post: ({ address, body, key }) =>
        client
          .execute(
            HttpClientRequest.post(address, {
              headers: { "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${key}` }
            }).pipe(HttpClientRequest.bodyText(body, "application/x-sentry-envelope"))
          )
          .pipe(
            Effect.map(({ headers, status }) => ({
              status,
              limit: Option.getOrNull(Headers.get(headers, "x-sentry-rate-limits")),
              retry: Option.getOrNull(Headers.get(headers, "retry-after"))
            })),
            Effect.timeout(ReportLimit.ANSWER),
            Effect.provideService(HttpClient.TracerPropagationEnabled, false),
            Effect.mapError(
              (error) =>
                new SentryError({
                  reason: isUnreached(error) ? SentryReason.OFFLINE : SentryReason.SILENT,
                  detail: error._tag
                })
            )
          )
    })
  )
)
