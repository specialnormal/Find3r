import { expect, it } from "@effect/vitest"
import { Effect, Redacted } from "effect"

import { PreviewBound } from "@/shared/config/preview.config"
import { ContentMode } from "@/shared/config/transfer.config"
import { BucketName, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"
import { UploadId } from "@/shared/dto/upload.dto"

import { Content } from "./content.adapter"
import { ContentMemory, ContentMemoryFrom, ContentMemoryLayer } from "./content.memory.adapter"

const uploadId = UploadId.make("3b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")

it.effect("needs the right password before it takes bytes", () =>
  Effect.gen(function* () {
    const content = yield* Content
    const body = new Blob(["a"])
    expect(yield* content.session).toEqual({ passwordRequired: true, authenticated: false })
    expect((yield* Effect.flip(content.uploadPart(uploadId, 1, body)))._tag).toBe("SessionExpired")
    expect((yield* Effect.flip(content.login({ password: Redacted.make("no") })))._tag).toBe("LoginRefused")
    yield* content.login({ password: Redacted.make("yes") })
    yield* content.uploadPart(uploadId, 1, body)
    yield* content.logout
    expect((yield* content.session).authenticated).toBe(false)
  }).pipe(Effect.provide(ContentMemoryFrom("yes")))
)

it.effect("keeps parts, drops connections on request and escapes a key once more for the query", () =>
  Effect.gen(function* () {
    const [content, memory] = [yield* Content, yield* ContentMemory]
    yield* memory.dropPart(1)
    const send = content.uploadPart(uploadId, 2, new Blob([new Uint8Array([1, 2])]))
    expect((yield* Effect.flip(send))._tag).toBe("ContentError")
    yield* send
    expect((yield* memory.part).get(`${uploadId}/2`)).toEqual(new Uint8Array([1, 2]))
    const url = content.objectUrl({
      remote: RemoteId.make(uploadId),
      bucket: BucketName.make("photo"),
      key: ObjectKey.make("a%20b/%FF"),
      mode: ContentMode.INLINE,
      bound: PreviewBound.NONE
    })
    expect(new URL(url, "http://a.test").searchParams.get("key")).toBe("a%20b/%FF")
  }).pipe(Effect.provide(ContentMemoryLayer))
)
