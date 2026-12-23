import { Effect, Layer, Schema, Stream } from "effect"
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http"
import { Command, Query, UiRpc } from "effect/ui"

import { Content } from "@/client/adapter/content.adapter"
import { FinderClient } from "@/client/adapter/finder.adapter"
import { PreviewBound, PreviewKind, PreviewLimit } from "@/shared/config/preview.config"
import { ContentMode } from "@/shared/config/transfer.config"
import { WebRpc } from "@/shared/dto/finder.dto"
import { ObjectRef } from "@/shared/dto/object.dto"
import { Preview } from "@/shared/dto/preview.dto"

const target = { group: WebRpc, client: FinderClient } as const

/** Get Info. Asked fresh each time, because another program may have changed the object. */
export class DetailQuery extends UiRpc.QueryService<DetailQuery>()("find3r/DetailQuery", {
  ...target,
  tag: "ObjectStat",
  staleTime: 0
}) {}

export class PreviewQuery extends UiRpc.QueryService<PreviewQuery>()("find3r/PreviewQuery", {
  ...target,
  tag: "PreviewDescribe",
  staleTime: "10 seconds"
}) {}

/**
 * Whether an object is no longer the one that was described. It asks the server itself, never the answer kept above, and
 * renews that one when it is out of date. Whoever shows the object then gets the new description by itself.
 */
export class CheckPreview extends Command.Service<CheckPreview>()("find3r/CheckPreview", {
  args: { ref: ObjectRef, version: Schema.String },
  success: Schema.Boolean,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      FinderClient,
      (client) =>
        ({ ref, version }) =>
          client.PreviewDescribe(ref).pipe(
            Effect.map((now) => now.version !== version),
            // An object that is gone is no longer the one described. The renewed description says so.
            Effect.catchTag("ObjectNotFound", () => Effect.succeed(true)),
            Effect.orElseSucceed(() => false),
            Effect.tap((changed) => (changed ? PreviewQuery.invalidate(ref) : Effect.void))
          )
    )
  )
}

export class CreateFolder extends UiRpc.CommandService<CreateFolder>()("find3r/CreateFolder", {
  ...target,
  tag: "FolderCreate"
}) {}

export const PreviewBody = Schema.TaggedUnion({
  /** An address for `img`, `video`, `audio` or `iframe`. */
  Address: { url: Schema.String },
  Text: { text: Schema.String }
})
export type PreviewBody = typeof PreviewBody.Type

export class PreviewUnreadable extends Schema.TaggedError<PreviewUnreadable>()("PreviewUnreadable", {}) {}

/** The object is no longer the one that was described. */
export class PreviewChanged extends Schema.TaggedError<PreviewChanged>()("PreviewChanged", {
  version: Schema.String
}) {}

/** The status for `ObjectChanged`. */
const changedStatus = 409

/** Bytes a text answers with inside a bound. The server keeps to the same number. */
export const TextSize = ({ previewSize }: Pick<Preview, "previewSize">, bound: PreviewBound) =>
  bound === PreviewBound.GALLERY ? Math.min(previewSize, PreviewLimit.AUTOMATIC_TEXT_BYTE) : previewSize

/**
 * Reads no further than `limit`, whatever the server sends. A cut text may end inside a character. What is left of that
 * one is dropped instead of drawn as a question mark.
 */
const readText = ({ stream }: HttpClientResponse.HttpClientResponse, limit: number, cut: boolean) =>
  Effect.suspend(() => {
    const decoder = new TextDecoder()
    let left = limit
    return stream.pipe(
      Stream.map((byte) => {
        const part = byte.subarray(0, left)
        left -= part.length
        return decoder.decode(part, { stream: true })
      }),
      Stream.takeUntil(() => left === 0),
      Stream.mkString,
      Effect.map((text) => (cut ? text : text + decoder.decode()))
    )
  })

/** The bytes behind a preview, in the form its element needs. */
export class PreviewBodyQuery extends Query.Service<PreviewBodyQuery>()("find3r/PreviewBodyQuery", {
  args: { preview: Preview, bound: Schema.Enum(PreviewBound) },
  success: PreviewBody,
  error: Schema.Union([PreviewUnreadable, PreviewChanged]),
  staleTime: "10 seconds"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const content = yield* Content
      const http = yield* HttpClient.HttpClient
      return ({ bound, preview }) => {
        const { kind, ref, size, version } = preview
        const url = content.objectUrl({
          remote: ref.remoteId,
          bucket: ref.bucket,
          key: ref.key,
          mode: ContentMode.INLINE,
          bound,
          version
        })
        if (kind === PreviewKind.TEXT) {
          if (preview.previewSize === 0) return Effect.succeed(PreviewBody.cases.Text.make({ text: "" }))
          const limit = TextSize(preview, bound)
          return http.execute(HttpClientRequest.get(url)).pipe(
            Effect.filterOrFail(
              ({ status }) => status !== changedStatus,
              () => new PreviewChanged({ version })
            ),
            Effect.filterOrFail(
              ({ status }) => status < 300,
              () => new PreviewUnreadable()
            ),
            Effect.flatMap((response) => readText(response, limit, limit < size)),
            Effect.map((text) => PreviewBody.cases.Text.make({ text })),
            Effect.catchTag("HttpClientError", () => Effect.fail(new PreviewUnreadable()))
          )
        }
        return Effect.succeed(PreviewBody.cases.Address.make({ url }))
      }
    })
  )
}

export const ObjectRepositoryLayer = Layer.mergeAll(
  DetailQuery.layer,
  PreviewQuery.layer,
  CheckPreview.layer,
  CreateFolder.layer,
  PreviewBodyQuery.layer
)
