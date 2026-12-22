import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component } from "effect/ui"

import { ReportQuery } from "@/client/repository/job.repository"
import { DetailQuery, PreviewBodyQuery, PreviewQuery } from "@/client/repository/object.repository"
import { PreviewKind } from "@/shared/config/preview.config"
import { JobId } from "@/shared/dto/job.dto"
import { type Row, ObjectRef } from "@/shared/dto/object.dto"
import type { Preview } from "@/shared/dto/preview.dto"

import { SizeText } from "./format.usecase"

/** A text longer than the preview is cut, and the panel says so. */
export const CutText = ({ kind, previewSize, size }: Preview): string | null =>
  kind === PreviewKind.TEXT && previewSize < size
    ? `Showing the first ${SizeText(previewSize)} of ${SizeText(size)}.`
    : null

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
          ? { preview: queries.preview.value }
          : undefined
    }
  },
  restore: false
}).logic({ init: () => null, update: ($) => $.model })

export const InfoLogic = Component.define({
  name: "Info",
  props: Schema.Struct({ ref: ObjectRef }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { detail: { query: DetailQuery, args: ({ props }) => props.ref } },
  restore: false
}).logic({ init: () => null, update: ($) => $.model })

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
