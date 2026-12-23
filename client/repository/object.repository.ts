import { Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Query, UiRpc } from "effect/ui"

import { Content } from "@/client/adapter/content.adapter"
import { FinderClient } from "@/client/adapter/finder.adapter"
import { PreviewBound, PreviewKind } from "@/shared/config/preview.config"
import { ContentMode } from "@/shared/config/transfer.config"
import { WebRpc } from "@/shared/dto/finder.dto"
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

/** The bytes behind Quick Look, in the form its element needs. */
export class PreviewBodyQuery extends Query.Service<PreviewBodyQuery>()("find3r/PreviewBodyQuery", {
  args: { preview: Preview },
  success: PreviewBody,
  error: PreviewUnreadable,
  staleTime: "10 seconds"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const content = yield* Content
      const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
      return ({ preview: { kind, previewSize, ref, size } }) => {
        const url = content.objectUrl({
          remote: ref.remoteId,
          bucket: ref.bucket,
          key: ref.key,
          mode: ContentMode.INLINE,
          bound: PreviewBound.NONE
        })
        const unreadable = Effect.mapError(() => new PreviewUnreadable())
        if (kind === PreviewKind.TEXT) {
          if (previewSize === 0) return Effect.succeed(PreviewBody.cases.Text.make({ text: "" }))
          const request = HttpClientRequest.get(url).pipe(
            previewSize < size ? HttpClientRequest.setHeader("range", `bytes=0-${previewSize - 1}`) : (self) => self
          )
          return http.execute(request).pipe(
            Effect.flatMap((response) => response.text),
            unreadable,
            Effect.map((text) => PreviewBody.cases.Text.make({ text }))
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
  CreateFolder.layer,
  PreviewBodyQuery.layer
)
