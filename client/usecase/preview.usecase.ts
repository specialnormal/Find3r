import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component } from "effect/ui"

import { RestMillis } from "@/client/config/finder.config"
import { ReportQuery } from "@/client/repository/job.repository"
import {
  DetailQuery,
  PreviewBodyQuery,
  PreviewQuery,
  TextSize,
  type PreviewBody
} from "@/client/repository/object.repository"
import { PreviewBound, PreviewKind } from "@/shared/config/preview.config"
import { JobId } from "@/shared/dto/job.dto"
import { type Row, ObjectRef } from "@/shared/dto/object.dto"
import type { Preview } from "@/shared/dto/preview.dto"

import { SizeText } from "./format.usecase"

/** The text of a file, or the address the page loads it from. */
export type PreviewContent = PreviewBody

/** A text longer than the preview is cut, and the panel says so. */
export const CutText = (preview: Preview, bound: PreviewBound): string | null => {
  const shown = TextSize(preview, bound)
  return preview.kind === PreviewKind.TEXT && shown < preview.size
    ? `Showing the first ${SizeText(shown)} of ${SizeText(preview.size)}.`
    : null
}

/** Quick Look. It first asks what the object is, then fetches only what that kind needs. */
export const LookLogic = Component.define({
  name: "Look",
  props: Schema.Struct({ ref: ObjectRef }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    preview: { query: PreviewQuery, args: ({ props }) => props.ref },
    body: {
      query: PreviewBodyQuery,
      args: ({ queries }) =>
        AsyncResult.isSuccess(queries.preview) && queries.preview.value.kind !== PreviewKind.NONE
          ? { preview: queries.preview.value, bound: PreviewBound.LOOK }
          : undefined
    }
  },
  restore: false
}).logic({ init: () => null, update: ($) => $.model })

const Rested = Schema.TaggedStruct("Rested", {})
/** Ends with the component, so passing by a file asks nothing about it. */
const Rest = Command.make("Rest", {}, () => Effect.as(Effect.sleep(RestMillis.FACT), Rested.make({})))
/** False until the selection has stayed for a moment. Whoever draws one of these gives it the key of its file. */
const patient = { init: () => false, update: () => true } as const

/** The large part of the gallery. Nobody asked for it, so it loads only what the server calls automatic. */
export const GalleryLogic = Component.define({
  name: "Gallery",
  props: Schema.Struct({ ref: ObjectRef }),
  model: Schema.Boolean,
  message: Rested,
  queries: {
    preview: { query: PreviewQuery, args: ({ model, props }) => (model ? props.ref : undefined) },
    body: {
      query: PreviewBodyQuery,
      args: ({ queries }) =>
        AsyncResult.isSuccess(queries.preview) && queries.preview.value.automatic
          ? { preview: queries.preview.value, bound: PreviewBound.GALLERY }
          : undefined
    }
  },
  restore: false
}).logic({ init: ($) => $.set(patient.init()).run(Rest.make()), update: patient.update })

/** Why the gallery shows no preview, and what may be done instead. Null when it shows one. */
export const ReasonOf = ({
  automatic,
  kind,
  size
}: Preview): { readonly text: string; readonly look: boolean } | null => {
  if (automatic) return null
  switch (kind) {
    case PreviewKind.NONE:
      return { text: "No preview for this kind of file.", look: false }
    case PreviewKind.IMAGE:
      return { text: `This image is ${SizeText(size)}, so it loads only when you ask.`, look: true }
    case PreviewKind.TEXT:
      return { text: "This text is compressed, so it loads only when you ask.", look: true }
    case PreviewKind.PDF:
    case PreviewKind.AUDIO:
    case PreviewKind.VIDEO:
      return { text: "Quick Look opens this file.", look: true }
  }
}

/** Get Info. It follows the selection, so it too waits for a rest before it asks. */
export const InfoLogic = Component.define({
  name: "Info",
  props: Schema.Struct({ ref: ObjectRef }),
  model: Schema.Boolean,
  message: Rested,
  queries: { detail: { query: DetailQuery, args: ({ model, props }) => (model ? props.ref : undefined) } },
  restore: false
}).logic({ init: ($) => $.set(patient.init()).run(Rest.make()), update: patient.update })

/** The items of a job that did not simply succeed. */
export const ReportLogic = Component.define({
  name: "Report",
  props: Schema.Struct({ jobId: JobId }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { report: { query: ReportQuery, args: ({ props }) => ({ jobId: props.jobId, offset: 0 }) } },
  restore: false
}).logic({ init: () => null, update: ($) => $.model })

/** Pictures for rows, by name alone. What Quick Look opens is decided by the server, never by this. */
export const IconKind = {
  FOLDER: "folder",
  IMAGE: "image",
  VIDEO: "video",
  AUDIO: "audio",
  PDF: "pdf",
  TEXT: "text",
  CODE: "code",
  ARCHIVE: "archive",
  FILE: "file"
} as const
export type IconKind = (typeof IconKind)[keyof typeof IconKind]

const extension: ReadonlyArray<readonly [IconKind, RegExp]> = [
  [IconKind.IMAGE, /^(jpe?g|png|gif|webp|avif|bmp|tiff?|heic|svg|ico)$/],
  [IconKind.VIDEO, /^(mp4|mov|m4v|webm|mkv|avi)$/],
  [IconKind.AUDIO, /^(mp3|m4a|aac|wav|ogg|opus|flac|aiff?)$/],
  [IconKind.PDF, /^pdf$/],
  [IconKind.ARCHIVE, /^(zip|t?gz|tar|xz|bz2|zst|7z|rar|dmg|iso)$/],
  [IconKind.CODE, /^(m?[jt]sx?|json|ya?ml|toml|xml|html?|css|rs|go|py|rb|sh|sql|c|h|cpp|java|swift|kt)$/],
  [IconKind.TEXT, /^(txt|md|log|csv|tsv|rtf|docx?|pages)$/]
]

export const IconOf = ({ kind, name }: Pick<Row, "kind" | "name">): IconKind => {
  if (kind === "folder") return IconKind.FOLDER
  const end = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? ""
  return extension.find(([, pattern]) => pattern.test(end))?.[0] ?? IconKind.FILE
}
