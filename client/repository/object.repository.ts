import { Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Query, UiRpc } from "effect/ui"

import { Content } from "@/client/adapter/content.adapter"
import { FinderClient } from "@/client/adapter/finder.adapter"
import { PreviewBound, PreviewKind, PreviewLimit } from "@/shared/config/preview.config"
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

/** Bytes a text answers with inside a bound. The server keeps to the same number. */
export const TextSize = ({ previewSize }: Pick<Preview, "previewSize">, bound: PreviewBound) =>
  bound === PreviewBound.GALLERY ? Math.min(previewSize, PreviewLimit.AUTOMATIC_TEXT_BYTE) : previewSize

/** A cut text may end inside a character. What is left of that one is dropped instead of drawn as a question mark. */
const readText = (byte: ArrayBuffer, cut: boolean) => new TextDecoder().decode(byte, { stream: cut })

/** The bytes behind a preview, in the form its element needs. */
export class PreviewBodyQuery extends Query.Service<PreviewBodyQuery>()("find3r/PreviewBodyQuery", {
  args: { preview: Preview, bound: Schema.Enum(PreviewBound) },
  success: PreviewBody,
  error: PreviewUnreadable,
  staleTime: "10 seconds"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const content = yield* Content
      const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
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
        const unreadable = Effect.mapError(() => new PreviewUnreadable())
        if (kind === PreviewKind.TEXT) {
          if (preview.previewSize === 0) return Effect.succeed(PreviewBody.cases.Text.make({ text: "" }))
          const cut = TextSize(preview, bound) < size
          return http.execute(HttpClientRequest.get(url)).pipe(
            Effect.flatMap((response) => response.arrayBuffer),
            unreadable,
            Effect.map((byte) => PreviewBody.cases.Text.make({ text: readText(byte, cut) }))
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
