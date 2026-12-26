import { Cause, Context, Effect, ErrorReporter, Option, Redacted, Schema, UndefinedOr } from "effect"
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

import { RuntimeConfig } from "@/server/config/runtime.config"
import { SessionUsecase } from "@/server/usecase/session.usecase"
import { ProviderReason } from "@/shared/config/error.config"
import { IsLoopback } from "@/shared/config/host.config"
import { HttpHeader, SessionLimit } from "@/shared/config/transfer.config"
import {
  LoginLimited,
  LoginRefused,
  ObjectChanged,
  ObjectNotFound,
  ObjectUnaddressable,
  ProviderError,
  RemoteInvalid,
  RemoteNotFound,
  SessionExpired,
  StateError,
  UploadNotFound,
  UploadRejected
} from "@/shared/dto/error.dto"

/** The public origin from `FIND3R_ORIGIN`. Without one, a page may only call the host it was loaded from. */
export class HttpSetting extends Context.Service<HttpSetting, { readonly origin: Option.Option<string> }>()(
  "find3r/HttpSetting"
) {}

export const RefusedReason = {
  /** Another site sent this, or a name that does not belong to this machine reached it. */
  ORIGIN: "origin",
  INVALID: "invalid",
  LENGTH_REQUIRED: "length-required",
  TOO_LARGE: "too-large"
} as const

/** The request was turned away before any usecase ran. */
export class RequestRefused extends Schema.TaggedError<RequestRefused>()("RequestRefused", {
  reason: Schema.Enum(RefusedReason)
}) {}

const Failure = Schema.Union([
  RequestRefused,
  SessionExpired,
  LoginRefused,
  LoginLimited,
  RemoteNotFound,
  RemoteInvalid,
  ObjectNotFound,
  ObjectChanged,
  ObjectUnaddressable,
  UploadNotFound,
  UploadRejected,
  ProviderError,
  StateError
])
type Failure = typeof Failure.Type

const refusedStatus = {
  [RefusedReason.ORIGIN]: 403,
  [RefusedReason.INVALID]: 400,
  [RefusedReason.LENGTH_REQUIRED]: 411,
  [RefusedReason.TOO_LARGE]: 413
} as const

// 4xx tells the client that sending the same request again will not help; 5xx that it may.
const providerStatus = {
  [ProviderReason.ACCESS_DENIED]: 403,
  [ProviderReason.INVALID_CREDENTIAL]: 403,
  [ProviderReason.CLOCK_SKEW]: 502,
  [ProviderReason.NO_SUCH_BUCKET]: 404,
  [ProviderReason.NO_SUCH_KEY]: 404,
  [ProviderReason.NO_SUCH_UPLOAD]: 404,
  [ProviderReason.WRONG_REGION]: 409,
  [ProviderReason.PRECONDITION_FAILED]: 409,
  [ProviderReason.CONDITION_UNSUPPORTED]: 502,
  [ProviderReason.NOT_IMPLEMENTED]: 501,
  [ProviderReason.TOO_LARGE]: 413,
  [ProviderReason.INVALID_PART]: 422,
  [ProviderReason.INVALID_RANGE]: 416,
  [ProviderReason.THROTTLED]: 503,
  [ProviderReason.TIMEOUT]: 504,
  [ProviderReason.UNREACHABLE]: 502,
  [ProviderReason.BYTE_COUNT]: 502,
  [ProviderReason.PROTOCOL]: 502,
  [ProviderReason.INTERNAL]: 502
} as const satisfies Record<ProviderReason, number>

const statusOf = (error: Failure): number => {
  switch (error._tag) {
    case "RequestRefused":
      return refusedStatus[error.reason]
    case "ProviderError":
      return providerStatus[error.reason]
    case "SessionExpired":
    case "LoginRefused":
      return 401
    case "LoginLimited":
      return 429
    case "RemoteNotFound":
    case "ObjectNotFound":
    case "UploadNotFound":
      return 404
    case "RemoteInvalid":
    case "ObjectChanged":
      return 409
    case "ObjectUnaddressable":
    case "UploadRejected":
      return 422
    case "StateError":
      return 500
  }
}

const encode = HttpServerResponse.schemaJson(Failure)

/** Answers a failure as its own JSON, the same shape RPC uses. Every `detail` is already sanitized. */
export const ToFailure = (error: Failure) =>
  encode(error, {
    status: statusOf(error),
    headers: {
      "cache-control": "no-store",
      ...(error._tag === "LoginLimited" ? { "retry-after": String(Math.ceil(error.retryAfterMillis / 1_000)) } : {})
    }
  }).pipe(
    // It ends here, so nobody else would hear of it.
    Effect.tap(() => ErrorReporter.report(Cause.fail(error))),
    Effect.orDie
  )

export const Refuse = (reason: RequestRefused["reason"]) => new RequestRefused({ reason })

export const CookieOf = (request: HttpServerRequest.HttpServerRequest) =>
  UndefinedOr.map(request.cookies[SessionLimit.COOKIE], (text) => Redacted.make(text))

const hostName = (host: string) => (URL.canParse(`http://${host}`) ? new URL(`http://${host}`).hostname : "")

/** Session and origin checks every route shares. */
export const MakeGuard = Effect.gen(function* () {
  const { origin } = yield* HttpSetting
  const session = yield* SessionUsecase
  const refuseWhen = (refused: boolean) => (refused ? Effect.fail(Refuse(RefusedReason.ORIGIN)) : Effect.void)

  /** Browsers send Origin on every upgrade and mutation, so a missing one is refused as well. */
  const sameOrigin = (request: HttpServerRequest.HttpServerRequest) => {
    const from = request.headers["origin"] ?? ""
    const own = Option.match(origin, {
      onSome: (own) => from === own,
      // The scheme is left out: a proxy that ends TLS makes it differ.
      onNone: () => URL.canParse(from) && new URL(from).host === request.headers["host"]
    })
    return refuseWhen(!own)
  }
  return {
    sameOrigin,
    /** The extra header forces a CORS preflight, which this server never grants. */
    mutation: (request: HttpServerRequest.HttpServerRequest) =>
      Effect.andThen(refuseWhen(request.headers[HttpHeader.CLIENT] !== HttpHeader.CLIENT_VALUE), sameOrigin(request)),
    /** Keeps other sites, sibling subdomains included, from embedding objects. Old browsers send no hint. */
    visit: (request: HttpServerRequest.HttpServerRequest) => {
      const site = request.headers["sec-fetch-site"] ?? "none"
      return refuseWhen(site !== "none" && site !== "same-origin")
    },
    signedIn: (request: HttpServerRequest.HttpServerRequest) => session.check(CookieOf(request))
  }
})

const fixed = {
  "x-content-type-options": "nosniff",
  // Object URLs name buckets and keys.
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "x-dns-prefetch-control": "off"
} as const

/**
 * Puts the fixed security headers on every answer, errors included. Without a password it also refuses host names
 * that are not this machine's: a hostile name can be pointed at 127.0.0.1 and would then pass as the same origin.
 */
export const HeaderLayer = HttpRouter.middleware(
  Effect.gen(function* () {
    const { origin } = yield* HttpSetting
    const { password } = yield* RuntimeConfig
    const own = Option.map(origin, (text) => new URL(text).hostname)
    const allowed = (request: HttpServerRequest.HttpServerRequest) => {
      const host = hostName(request.headers["host"] ?? "")
      return Option.isSome(password) || IsLoopback(host) || Option.contains(own, host)
    }
    // A response hook also reaches the answers the router makes for unknown routes and defects.
    const harden = HttpEffect.appendPreResponseHandler((_, response) =>
      Effect.succeed(HttpServerResponse.setHeaders(response, fixed))
    )
    return (httpEffect) =>
      Effect.andThen(
        harden,
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
          allowed(request) ? httpEffect : ToFailure(Refuse(RefusedReason.ORIGIN))
        )
      )
  }),
  { global: true }
)
