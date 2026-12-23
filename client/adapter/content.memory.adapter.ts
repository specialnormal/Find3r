import { Context, Effect, Layer, Redacted } from "effect"

import { HttpRoute } from "@/shared/config/transfer.config"
import { LoginRefused, SessionExpired } from "@/shared/dto/error.dto"
import type { UploadId } from "@/shared/dto/upload.dto"

import { Content, ContentError, ContentReason } from "./content.adapter"

export interface ContentMemoryInterface {
  /** Bytes received so far, keyed by `<upload id>/<part>`. */
  readonly part: Effect.Effect<ReadonlyMap<string, Uint8Array>>
  /** Fails the next part requests this many times as a lost connection. */
  readonly dropPart: (count: number) => Effect.Effect<void>
}

export class ContentMemory extends Context.Service<ContentMemory, ContentMemoryInterface>()("find3r/ContentMemory") {}

/** With a password the session starts closed. Without one it is always open, as on loopback. */
export const ContentMemoryFrom = (password?: string) =>
  Layer.effectContext(
    Effect.sync(() => {
      const part = new Map<string, Uint8Array>()
      let authenticated = password === undefined
      let drop = 0
      const name = (uploadId: UploadId, number: number) => `${uploadId}/${number}`

      const content = Content.of({
        session: Effect.sync(() => ({ passwordRequired: password !== undefined, authenticated })),
        login: (request) =>
          Effect.suspend(() => {
            if (password !== undefined && Redacted.value(request.password) !== password) return new LoginRefused()
            authenticated = true
            return Effect.void
          }),
        logout: Effect.sync(() => {
          authenticated = password === undefined
        }),
        uploadPart: (uploadId, number, body) =>
          Effect.gen(function* () {
            if (!authenticated) return yield* new SessionExpired()
            if (drop > 0) {
              drop--
              return yield* new ContentError({ reason: ContentReason.NETWORK, detail: "The connection was lost." })
            }
            const buffer = yield* Effect.promise(() => body.arrayBuffer())
            part.set(name(uploadId, number), new Uint8Array(buffer))
          }),
        objectUrl: ({ bound, bucket, key, mode, remote }) =>
          `${HttpRoute.OBJECT}?${new URLSearchParams({ remote, bucket, key, mode, bound })}`
      })
      const memory = ContentMemory.of({
        part: Effect.sync(() => new Map(part)),
        dropPart: (count) =>
          Effect.sync(() => {
            drop = count
          })
      })
      return Context.empty().pipe(Context.add(Content, content), Context.add(ContentMemory, memory))
    })
  )

export const ContentMemoryLayer = ContentMemoryFrom()
