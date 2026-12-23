import { Context, Effect, Layer, Schema } from "effect"
import { HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

import { HttpHeader, HttpRoute } from "@/shared/config/transfer.config"
import { LoginLimited, LoginRefused, SessionExpired, UploadNotFound, UploadRejected } from "@/shared/dto/error.dto"
import type { ObjectQuery } from "@/shared/dto/object.dto"
import { LoginRequest, SessionState } from "@/shared/dto/session.dto"
import type { UploadId } from "@/shared/dto/upload.dto"

export const ContentReason = {
  /** No response. The part may have arrived; sending it again is safe. */
  NETWORK: "network",
  /** The server refused it. Sending the same part again will not help. */
  REJECTED: "rejected",
  /** The server or provider failed for now. */
  UNAVAILABLE: "unavailable"
} as const

export class ContentError extends Schema.TaggedError<ContentError>()("ContentError", {
  reason: Schema.Enum(ContentReason),
  detail: Schema.String
}) {}

/** The HTTP side of the server: session cookies and file bytes. */
export interface ContentInterface {
  readonly session: Effect.Effect<SessionState, ContentError>
  /** Sets the session cookie, which script cannot read. Open the RPC socket afterwards. */
  readonly login: (request: LoginRequest) => Effect.Effect<void, LoginRefused | LoginLimited | ContentError>
  readonly logout: Effect.Effect<void, ContentError>
  /** Sends one slice. `number` starts at 1. Interrupting it aborts the request. */
  readonly uploadPart: (
    uploadId: UploadId,
    number: number,
    body: Blob
  ) => Effect.Effect<void, SessionExpired | UploadNotFound | ContentError>
  /** A same-origin URL for a link, `img`, `video` or `fetch`. Building it sends nothing. */
  readonly objectUrl: (query: ObjectQuery) => string
}

export class Content extends Context.Service<Content, ContentInterface>()("find3r/Content") {}

/** Every part of an `ObjectQuery` is a text already. */
export const ObjectUrl = (query: ObjectQuery) => `${HttpRoute.OBJECT}?${new URLSearchParams({ ...query })}`

const lost = () => new ContentError({ reason: ContentReason.NETWORK, detail: "The server did not answer." })
const refusal = Schema.Union([LoginRefused, LoginLimited, SessionExpired, UploadNotFound])
const answered = Schema.Union([...refusal.members, UploadRejected])

/** `Content` over the browser's own fetch, so the session cookie goes along by itself. */
export const ContentLayer = Layer.effect(
  Content,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const send = (request: HttpClientRequest.HttpClientRequest) =>
      http.execute(HttpClientRequest.setHeader(request, HttpHeader.CLIENT, HttpHeader.CLIENT_VALUE)).pipe(
        Effect.mapError(lost),
        Effect.filterOrElse(
          ({ status }) => status < 400,
          (response) =>
            // The body names the failure when Find3r itself answered. A proxy's error page has only a status.
            HttpClientResponse.schemaBodyJson(answered)(response).pipe(
              Effect.orElseSucceed(
                () =>
                  new ContentError({
                    reason: response.status < 500 ? ContentReason.REJECTED : ContentReason.UNAVAILABLE,
                    detail: `The server answered with status ${response.status}.`
                  })
              ),
              Effect.flatMap((error) =>
                Effect.fail(
                  error._tag === "UploadRejected"
                    ? new ContentError({ reason: ContentReason.REJECTED, detail: error.detail })
                    : error
                )
              )
            )
        )
      )
    const other = (error: typeof refusal.Type) =>
      Effect.fail(new ContentError({ reason: ContentReason.REJECTED, detail: error._tag }))

    return Content.of({
      session: send(HttpClientRequest.get(HttpRoute.SESSION)).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(SessionState)),
        Effect.catchTag(["LoginRefused", "LoginLimited", "SessionExpired", "UploadNotFound"], other),
        Effect.catchTag(["HttpClientError", "SchemaError"], () => Effect.fail(lost()))
      ),
      login: (request) =>
        HttpClientRequest.post(HttpRoute.LOGIN).pipe(
          HttpClientRequest.schemaBodyJson(LoginRequest)(request),
          Effect.mapError(lost),
          Effect.flatMap(send),
          Effect.catchTag(["SessionExpired", "UploadNotFound"], other),
          Effect.asVoid
        ),
      logout: send(HttpClientRequest.post(HttpRoute.LOGOUT)).pipe(
        Effect.catchTag(["LoginRefused", "LoginLimited", "SessionExpired", "UploadNotFound"], other),
        Effect.asVoid
      ),
      uploadPart: (uploadId, number, body) =>
        send(
          HttpClientRequest.put(`${HttpRoute.UPLOAD}/${uploadId}/${number}`).pipe(
            HttpClientRequest.setBody(HttpBody.raw(body, { contentType: "application/octet-stream" }))
          )
        ).pipe(Effect.catchTag(["LoginRefused", "LoginLimited"], other), Effect.asVoid),
      objectUrl: ObjectUrl
    })
  })
)
