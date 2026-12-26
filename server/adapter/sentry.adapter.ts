import { Context, Effect, Layer, Option, Schema } from "effect"
import { Headers, HttpClient, HttpClientRequest } from "effect/http"

import { ReportLimit } from "@/shared/config/report.config"

/** Nobody answered in time. */
export class SentryError extends Schema.TaggedError<SentryError>()("SentryError", { detail: Schema.String }) {}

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
            Effect.mapError(({ _tag }) => new SentryError({ detail: _tag }))
          )
    })
  )
)
