import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component } from "effect/ui"

import { RestMillis } from "@/client/config/finder.config"
import { ReportQuery } from "@/client/repository/job.repository"
import {
  CheckPreview,
  DetailQuery,
  PreviewBodyQuery,
  PreviewQuery,
  TextSize,
  type PreviewBody,
  type PreviewChanged,
  type PreviewUnreadable
} from "@/client/repository/object.repository"
import { PreviewBound, PreviewKind } from "@/shared/config/preview.config"
import type { ValueOf } from "@/shared/config/value.config"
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

/** Why a preview is given up. */
export const PreviewEnd = { CHANGED: "changed", UNREADABLE: "unreadable" } as const
export type PreviewEnd = ValueOf<typeof PreviewEnd>

export const EndText = {
  [PreviewEnd.CHANGED]: "This file changed while it was opened. Open it again to see it as it is now.",
  [PreviewEnd.UNREADABLE]: "The preview could not be loaded."
} as const satisfies Record<PreviewEnd, string>

/** How far one file is in being shown. It is described, loaded, and after a change both once more, but no third time. */
const Trial = Schema.Struct({
  /** False until the selection has stayed for a moment. */
  rested: Schema.Boolean,
  /** The description that is compared with the object now. `loaded` says that it can be seen meanwhile. */
  asked: Schema.NullOr(Schema.Struct({ version: Schema.String, loaded: Schema.Boolean })),
  /** The description that a change made worthless. */
  failed: Schema.NullOr(Schema.String),
  end: Schema.NullOr(Schema.Enum(PreviewEnd))
})
export type Trial = typeof Trial.Type
export const FirstTrial: Trial = { rested: false, asked: null, failed: null, end: null }

export const PreviewMessage = Schema.TaggedUnion({
  Rested: {},
  /** What was described could not be read or drawn. Only a new description tells why. */
  Missed: { version: Schema.String },
  /** Something was loaded into a frame, which does not tell whether it is the file or a refusal. */
  Loaded: { version: Schema.String },
  Judged: { changed: Schema.Boolean }
})
export type PreviewMessage = typeof PreviewMessage.Type
export const IsPreviewMessage = Schema.is(PreviewMessage)

export const TrialAfter = (trial: Trial, message: PreviewMessage): Trial => {
  switch (message._tag) {
    case "Rested":
      return { ...trial, rested: true }
    case "Missed":
    case "Loaded": {
      const { version } = message
      if (trial.end !== null || trial.asked !== null || trial.failed === version) return trial
      return { ...trial, asked: { version, loaded: message._tag === "Loaded" } }
    }
    case "Judged": {
      const { asked, failed } = trial
      if (asked === null) return trial
      const next = { ...trial, asked: null }
      if (!message.changed) return asked.loaded ? next : { ...next, end: PreviewEnd.UNREADABLE }
      return failed === null ? { ...next, failed: asked.version } : { ...next, end: PreviewEnd.CHANGED }
    }
  }
}

/** The comparison that a message made necessary. */
export const Asks = (before: Trial, after: Trial) => (after.asked === before.asked ? null : after.asked)

/** Nothing is loaded while it is unsettled what the file is, or after the last try. */
const isOpen = ({ asked, end }: Trial) => end === null && (asked === null || asked.loaded)

/** What may be loaded now. A description that a change made worthless stays in sight until the new one is here. */
const loadable = (trial: Trial, preview: AsyncResult.AsyncResult<Preview, unknown>): Preview | undefined =>
  isOpen(trial) && AsyncResult.isSuccess(preview) && preview.value.version !== trial.failed ? preview.value : undefined

const check = (ref: ObjectRef, version: string) =>
  Command.map(CheckPreview.make({ ref, version }), (changed) => PreviewMessage.cases.Judged.make({ changed }))

/** A refused read. Every other failure is final. */
const missedOf = (body: AsyncResult.AsyncResult<PreviewBody, PreviewUnreadable | PreviewChanged>) =>
  AsyncResult.isFailure(body)
    ? Option.match(AsyncResult.error(body), {
        onNone: () => undefined,
        onSome: (failure) =>
          failure._tag === "PreviewChanged" ? PreviewMessage.cases.Missed.make({ version: failure.version }) : undefined
      })
    : undefined

/** True while a refused read is looked into. The panel then waits instead of naming a failure. */
export const IsUnsettled = (
  trial: Trial,
  body: AsyncResult.AsyncResult<PreviewBody, PreviewUnreadable | PreviewChanged>
) => !isOpen(trial) || missedOf(body) !== undefined

/** Quick Look. It first asks what the object is, then fetches only what that kind needs. */
export const LookLogic = Component.define({
  name: "Look",
  props: Schema.Struct({ ref: ObjectRef }),
  model: Trial,
  message: PreviewMessage,
  queries: {
    preview: { query: PreviewQuery, args: ({ props }) => props.ref },
    body: {
      query: PreviewBodyQuery,
      // The content of an older version must not stand under the new description.
      dropPrevious: true,
      onChange: missedOf,
      args: ({ model, queries }) => {
        const preview = loadable(model, queries.preview)
        return preview && preview.kind !== PreviewKind.NONE ? { preview, bound: PreviewBound.LOOK } : undefined
      }
    }
  },
  restore: false
}).logic({
  init: () => FirstTrial,
  update: ($, message) => {
    const next = TrialAfter($.model, message)
    const asked = Asks($.model, next)
    return asked ? $.set(next).run(check($.props.ref, asked.version)) : $.set(next)
  }
})

const Rested = PreviewMessage.cases.Rested
/** Ends with the component, so passing by a file asks nothing about it. */
const Rest = Command.make("Rest", {}, () => Effect.as(Effect.sleep(RestMillis.FACT), Rested.make({})))
/** False until the selection has stayed for a moment. Whoever draws one of these gives it the key of its file. */
const patient = { init: () => false, update: () => true } as const

/** The large part of the gallery. Nobody asked for it, so it loads only what the server calls automatic. */
export const GalleryLogic = Component.define({
  name: "Gallery",
  props: Schema.Struct({ ref: ObjectRef }),
  model: Trial,
  message: PreviewMessage,
  queries: {
    preview: { query: PreviewQuery, args: ({ model, props }) => (model.rested ? props.ref : undefined) },
    body: {
      query: PreviewBodyQuery,
      dropPrevious: true,
      onChange: missedOf,
      args: ({ model, queries }) => {
        const preview = loadable(model, queries.preview)
        return preview?.automatic ? { preview, bound: PreviewBound.GALLERY } : undefined
      }
    }
  },
  restore: false
}).logic({
  init: ($) => $.set(FirstTrial).run(Rest.make()),
  update: ($, message) => {
    const next = TrialAfter($.model, message)
    const asked = Asks($.model, next)
    return asked ? $.set(next).run(check($.props.ref, asked.version)) : $.set(next)
  }
})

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
