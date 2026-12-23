import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { Query } from "effect/ui"
import { afterEach, beforeEach, vi } from "vitest"

import { ContentMemoryLayer } from "@/client/adapter/content.memory.adapter"
import { SampleBucket, SampleLocation, SampleRemoteId } from "@/client/adapter/finder.memory.adapter"
import { ViewMode } from "@/client/config/finder.config"
import { SortField, SortOrder } from "@/shared/config/listing.config"
import { PreviewKind } from "@/shared/config/preview.config"
import { ObjectKey } from "@/shared/dto/key.dto"
import type { Preview } from "@/shared/dto/preview.dto"

import { PreviewBodyQuery } from "./object.repository"
import { PlaceRepository, PlaceRepositoryLayer } from "./place.repository"

const text = "hello"
const seen: Array<{ url: string; range: string | undefined }> = []
const http = (status: number) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        seen.push({ url: request.url, range: request.headers["range"] })
        return HttpClientResponse.fromWeb(request, new Response(text, { status }))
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
  automatic: false
})
const first = (one: Preview, status?: number) =>
  Effect.gen(function* () {
    const query = yield* PreviewBodyQuery
    return yield* query({ preview: one })
  }).pipe(Effect.provide(layer(status)))

// Addresses are relative to the page, which Node does not have.
beforeEach(() => vi.stubGlobal("location", new URL("http://find3r.test/")))
afterEach(() => {
  seen.length = 0
  vi.unstubAllGlobals()
})

it.effect("fetches only the part of a long text that is shown", () =>
  Effect.gen(function* () {
    expect(yield* first(preview(PreviewKind.TEXT, 5, 900))).toMatchObject({ _tag: "Text", text })
    expect(seen[0]?.range).toBe("bytes=0-4")
    yield* first(preview(PreviewKind.TEXT))
    expect(seen[1]?.range).toBeUndefined()
    // An empty object has no range to ask for.
    expect(yield* first(preview(PreviewKind.TEXT, 0, 0))).toMatchObject({ text: "" })
    expect(seen).toHaveLength(2)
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

it.effect("reports a refused read instead of showing the error page", () =>
  Effect.gen(function* () {
    expect(yield* Effect.flip(first(preview(PreviewKind.TEXT), 404))).toMatchObject({ _tag: "PreviewUnreadable" })
  })
)

it.effect("brings the last folder back, and nothing when storage holds something else", () =>
  Effect.gen(function* () {
    const place = yield* PlaceRepository
    const store = yield* KeyValueStore.KeyValueStore
    expect((yield* place.recall)._tag).toBe("None")
    const desk = {
      place: SampleLocation,
      mode: ViewMode.ICON,
      field: SortField.NAME,
      order: SortOrder.ASCENDING
    }
    yield* place.remember(desk)
    expect(yield* place.recall).toMatchObject({ value: desk })
    yield* store.set("find3r.desk", "{}")
    expect((yield* place.recall)._tag).toBe("None")
  }).pipe(Effect.provide(PlaceRepositoryLayer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))))
)
