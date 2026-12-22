import { Effect, Layer, Option } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

import { TransferUsecase, type Content } from "@/server/usecase/transfer.usecase"
import { ProviderReason } from "@/shared/config/error.config"
import { InlineType } from "@/shared/config/preview.config"
import { HttpRoute, TransferLimit } from "@/shared/config/transfer.config"
import { ObjectQuery } from "@/shared/dto/object.dto"
import { UploadPart } from "@/shared/dto/upload.dto"

import { MakeGuard, Refuse, RefusedReason, ToFailure } from "./guard.controller"

/** The largest part S3's object limit can need. The usecase demands the exact size on top. */
const partLimit = Math.max(TransferLimit.PART, Math.ceil(TransferLimit.OBJECT / TransferLimit.PART_COUNT))

// Bucket content is untrusted: no script, no forms, no requests, and a unique origin.
const policy = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'"

const fixed = {
  "accept-ranges": "bytes",
  // A copy left in the browser would outlive the session, and a proxy must not recompress it.
  "cache-control": "private, no-store, no-transform"
} as const

const answer = (content: Content) => {
  const inline = Object.hasOwn(InlineType, content.contentType)
  return HttpServerResponse.stream(content.body, {
    status: Option.isSome(content.range) ? 206 : 200,
    contentType: !inline
      ? "application/octet-stream"
      : content.contentType === "text/plain"
        ? "text/plain; charset=utf-8"
        : content.contentType,
    contentLength: content.length,
    headers: {
      ...fixed,
      // WebKit shows a sandboxed PDF as a blank page. The type is one we allow, never the object's own header.
      "content-security-policy": content.contentType === "application/pdf" ? policy : `${policy}; sandbox`,
      etag: content.etag,
      "content-disposition": inline ? content.disposition : content.disposition.replace(/^\s*inline/i, "attachment"),
      ...(Option.isSome(content.contentEncoding) ? { "content-encoding": content.contentEncoding.value } : {}),
      ...(Option.isSome(content.range)
        ? { "content-range": `bytes ${content.range.value.start}-${content.range.value.end}/${content.size}` }
        : {})
    }
  })
}

/** File bytes in both directions. They never travel in RPC. */
export const ContentControllerLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter
    const transfer = yield* TransferUsecase
    const guard = yield* MakeGuard

    yield* router.add(
      "GET",
      HttpRoute.OBJECT,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        yield* guard.visit(request)
        yield* guard.signedIn(request)
        const query = yield* HttpServerRequest.schemaSearchParams(ObjectQuery).pipe(
          Effect.mapError(() => Refuse(RefusedReason.INVALID))
        )
        const range = Option.fromUndefinedOr(request.headers["range"])
        const version = request.headers["if-range"]
        if (version === undefined || Option.isNone(range)) return answer(yield* transfer.open(query, range))
        // A browser resuming a download would otherwise join the halves of two different versions.
        const whole = transfer.open(query, Option.none())
        const content = yield* transfer.open(query, range).pipe(
          Effect.catchIf(
            (error) => error._tag === "ProviderError" && error.reason === ProviderReason.INVALID_RANGE,
            () => whole
          )
        )
        return answer(content.etag === version || Option.isNone(content.range) ? content : yield* whole)
      }).pipe(Effect.catch(ToFailure))
    )

    yield* router.add(
      "PUT",
      `${HttpRoute.UPLOAD}/:id/:part`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        yield* guard.mutation(request)
        yield* guard.signedIn(request)
        const part = yield* HttpRouter.schemaPathParams(UploadPart).pipe(
          Effect.mapError(() => Refuse(RefusedReason.INVALID))
        )
        const length = request.headers["content-length"] ?? ""
        if (!/^\d+$/.test(length)) return yield* Refuse(RefusedReason.LENGTH_REQUIRED)
        const declared = Number(length)
        if (declared > partLimit) return yield* Refuse(RefusedReason.TOO_LARGE)
        yield* transfer.receivePart(part, declared, request.stream)
        return HttpServerResponse.empty()
      }).pipe(
        Effect.catchTag("HttpServerError", () => Effect.fail(Refuse(RefusedReason.INVALID))),
        Effect.catch(ToFailure)
      )
    )
  })
)
