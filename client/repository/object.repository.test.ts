import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Query } from "effect/ui"
import { afterEach, beforeEach, vi } from "vitest"

import { ContentMemoryLayer } from "@/client/adapter/content.memory.adapter"
import { SampleBucket, SampleRemoteId } from "@/client/adapter/finder.memory.adapter"
import { PreviewBound, PreviewKind, PreviewLimit } from "@/shared/config/preview.config"
import { ObjectKey } from "@/shared/dto/key.dto"
import type { Preview } from "@/shared/dto/preview.dto"

import { PreviewBodyQuery, TextSize } from "./object.repository"

const text = "hello"
let content: string | Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> = text
const seen: Array<{ url: string }> = []
const http = (status: number) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        seen.push({ url: request.url })
        return HttpClientResponse.fromWeb(request, new Response(content, { status }))
      })
    )
  )
const layer = (status = 200) =>
  PreviewBodyQuery.layer.pipe(Layer.provide(Layer.merge(http(status), ContentMemoryLayer)), Layer.merge(Query.layer()))
const preview = (kind: PreviewKind, previewSize = 5, size = 5): Preview => ({
  ref: { remoteId: SampleRemoteId, bucket: SampleBucket, key: ObjectKey.make("a%20b.txt") },
  name: "a b.txt",
  kind,
  contentType: "text/plain",
  size,
  previewSize,
  automatic: false,
  version: '"v1" 5'
})
const first = (one: Preview, bound: PreviewBound = PreviewBound.LOOK, status?: number) =>
  Effect.gen(function* () {
    const query = yield* PreviewBodyQuery
    return yield* query({ preview: one, bound })
  }).pipe(Effect.provide(layer(status)))

// Addresses are relative to the page, which Node does not have.
beforeEach(() => vi.stubGlobal("location", new URL("http://find3r.test/")))
afterEach(() => {
  seen.length = 0
  content = text
  vi.unstubAllGlobals()
})

it.effect("asks for no more of a text than the bound allows", () =>
  Effect.gen(function* () {
    expect(yield* first(preview(PreviewKind.TEXT))).toMatchObject({ _tag: "Text", text })
    yield* first(preview(PreviewKind.TEXT), PreviewBound.GALLERY)
    expect(seen.map(({ url }) => new URL(url, "http://x").searchParams.get("bound"))).toEqual(["look", "gallery"])
    // The server refuses to answer about another object than the one described.
    expect(seen.map(({ url }) => new URL(url, "http://x").searchParams.get("version"))).toEqual(['"v1" 5', '"v1" 5'])
    // There is nothing to read of an empty object.
    expect(yield* first(preview(PreviewKind.TEXT, 0, 0))).toMatchObject({ text: "" })
    expect(seen).toHaveLength(2)
    const long = preview(PreviewKind.TEXT, PreviewLimit.TEXT_BYTE, 9_000_000)
    expect([TextSize(long, PreviewBound.LOOK), TextSize(long, PreviewBound.GALLERY)]).toEqual([524_288, 65_536])
  })
)

it.effect("drops a character that the bound cut in two, but shows a broken one", () =>
  Effect.gen(function* () {
    const cut = new TextEncoder().encode("ก ข").slice(0, 5)
    content = cut
    expect(yield* first(preview(PreviewKind.TEXT, 5, 900))).toMatchObject({ text: "ก " })
    expect(yield* first(preview(PreviewKind.TEXT, 5, 5))).toMatchObject({ text: "ก \ufffd" })
  })
)

it.effect.each([PreviewKind.IMAGE, PreviewKind.VIDEO, PreviewKind.AUDIO, PreviewKind.PDF])(
  "lets the browser load %s itself",
  (kind) =>
    Effect.gen(function* () {
      const found = yield* first(preview(kind))
      expect(found).toMatchObject({ _tag: "Address", url: expect.stringContaining("mode=inline") })
      expect(seen).toEqual([])
    })
)

it.effect("stops reading at its limit, whatever is sent", () =>
  Effect.gen(function* () {
    let sent = 0
    let ended = false
    content = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        sent++
        controller.enqueue(new TextEncoder().encode("abc"))
      },
      cancel: () => {
        ended = true
      }
    })
    expect(yield* first(preview(PreviewKind.TEXT, 5, 900))).toMatchObject({ text: "abcab" })
    expect(sent).toBeLessThan(6)
    expect(ended).toBe(true)
  })
)

it.effect("reads a character that arrives in two parts", () =>
  Effect.gen(function* () {
    const byte = new TextEncoder().encode("ก")
    content = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(byte.slice(0, 1))
        controller.enqueue(byte.slice(1))
        controller.close()
      }
    })
    expect(yield* first(preview(PreviewKind.TEXT, 3, 3))).toMatchObject({ text: "ก" })
  })
)

it.effect("tells a file that changed from one that cannot be read", () =>
  Effect.gen(function* () {
    expect(yield* Effect.flip(first(preview(PreviewKind.TEXT), PreviewBound.LOOK, 409))).toMatchObject({
      _tag: "PreviewChanged"
    })
  })
)

it.effect("reports a refused read instead of showing the error page", () =>
  Effect.gen(function* () {
    expect(yield* Effect.flip(first(preview(PreviewKind.TEXT), PreviewBound.LOOK, 404))).toMatchObject({
      _tag: "PreviewUnreadable"
    })
  })
)
