import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

import { Finder } from "@/client/usecase/finder.usecase"
import { SizeText } from "@/client/usecase/format.usecase"
import { IsActive, JobLine, JobProgress, JobTitle, PolicyText } from "@/client/usecase/job.usecase"
import { ReportLogic } from "@/client/usecase/preview.usecase"
import { FinderMessage, UploadPhase, type Upload } from "@/client/usecase/state.usecase"
import { ActivityOf, IsSending, UploadLine } from "@/client/usecase/status.usecase"
import { JobAction, JobState } from "@/shared/config/job.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import type { Job } from "@/shared/dto/job.dto"
import type { Moment } from "@/shared/dto/time.dto"

import { Glyph, GlyphIcon } from "./icon.controller"

const Local = UiSchema.TaggedEnum({
  ToggledEvery: { question: Schema.String, every: Schema.Boolean },
  ToggledReport: { jobId: Schema.NullOr(Schema.String) }
})
const Message = Schema.Union([Finder.receives, Local])
type H = Html.H<typeof Message.Type>

const Report = Html.component(ReportLogic).make({
  view: (h) => {
    const { report } = h.queries
    if (!AsyncResult.isSuccess(report)) {
      return h.p.class("dim").children(AsyncResult.isFailure(report) ? "The report cannot be read." : "Loading…")
    }
    const { item, total } = report.value
    return h.ul
      .class("report")
      .attrs({ tabindex: "0", "aria-label": "Items that need attention" })
      .children(
        item.map((one) =>
          h.li
            .key(String(one.item))
            .children(h.span.class("report-name").children(one.name), h.span.class("dim").children(one.detail))
        ),
        total > item.length && h.li.class("dim").children(`and ${total - item.length} more`)
      )
  }
})

const button = (h: H, label: string, message: typeof Message.Type) =>
  h.button.key(label).class("button", "small").attrs({ type: "button" }).on("click", message).children(label)

const meter = (h: H, label: string, done: number | null) => {
  const bar = h.div.class("bar", done === null && "endless").attrs({ role: "progressbar", "aria-label": label })
  return done === null
    ? bar.children(h.span)
    : bar
        .attrs({ "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(done * 100)) })
        .children(h.span.style({ width: `${done * 100}%` }))
}

/** What the user needs to tell the two apart. */
const versus = (h: H, size: number, taken: number, modified: Moment) =>
  h.p.class("dim").children(`New: ${SizeText(size)}. Existing: ${SizeText(taken)}, ${modified.label}.`)

const answer = [ConflictPolicy.KEEP_BOTH, ConflictPolicy.REPLACE, ConflictPolicy.SKIP] as const

const jobItem = (h: H, job: Job, ticked: ReadonlyArray<string>, report: string | null) => {
  const { action, conflict, jobId, state } = job
  // Agreeing to one question says nothing about any other, also when it is about the same file.
  const every = conflict !== null && ticked.includes(conflict.questionId)
  const act = (value: JobAction, label: string) =>
    action.includes(value) && button(h, label, FinderMessage.ActedOnJob({ jobId, action: value }))
  const trouble = job.failedCount + job.skippedCount + job.keptCount > 0
  return h.li
    .key(jobId)
    .class("task", state === JobState.FAILED && "failed")
    .children(
      h.p
        .class("task-title", "cut")
        .attrs({ title: JobTitle(job) })
        .children(JobTitle(job)),
      IsActive(job) && meter(h, JobTitle(job), JobProgress(job)),
      h.p.class("task-line").children(JobLine(job)),
      job.current !== null && state === JobState.RUNNING && h.p.class("task-line", "cut").children(job.current),
      conflict &&
        action.includes(JobAction.RESOLVE) &&
        h.div.class("ask").children(
          h.p.children(h.strong.class("any").children(conflict.name), " is already there."),
          versus(h, conflict.sourceSize, conflict.targetSize, conflict.targetModified),
          h.label.class("check").children(
            h.input
              .attrs({ type: "checkbox" })
              .checked(every)
              .on("change", ({ checked }) => Local.ToggledEvery({ question: conflict.questionId, every: checked })),
            "Do this for every conflict"
          ),
          h.div
            .class("task-foot")
            .children(
              answer.map((choice) =>
                button(
                  h,
                  PolicyText[choice],
                  FinderMessage.AnsweredJob({ jobId, questionId: conflict.questionId, choice, everyItem: every })
                )
              )
            )
        ),
      h.div
        .class("task-foot")
        .children(
          trouble &&
            button(
              h,
              report === jobId ? "Hide Details" : "Details",
              Local.ToggledReport({ jobId: report === jobId ? null : jobId })
            ),
          act(JobAction.RESUME, "Resume"),
          act(JobAction.RESELECT, "Choose File Again…"),
          act(JobAction.CANCEL, "Cancel"),
          act(JobAction.DISMISS, "Dismiss")
        ),
      report === jobId && Report(h, { key: jobId, props: { jobId } })
    )
}

const uploadItem = (h: H, upload: Upload) => {
  const { name, phase, sent, size, taken, uploadId } = upload
  return h.li
    .key(uploadId)
    .class("task", phase === UploadPhase.FAILED && "failed")
    .children(
      h.p.class("task-title", "cut").attrs({ title: name }).children(name),
      phase === UploadPhase.SENDING && meter(h, `Uploading ${name}`, size > 0 ? sent / size : null),
      h.p.class("task-line").children(UploadLine(upload)),
      phase === UploadPhase.TAKEN && taken && versus(h, size, taken.version.size, taken.version.modified),
      phase === UploadPhase.TAKEN &&
        h.div
          .class("task-foot")
          .children(
            answer.map((conflict) =>
              button(
                h,
                PolicyText[conflict],
                FinderMessage.AnsweredUpload({ uploadId, conflict, questionId: taken?.questionId ?? null })
              )
            )
          ),
      h.div
        .class("task-foot")
        .children(
          IsSending(phase)
            ? button(h, "Cancel", FinderMessage.CanceledUpload({ uploadId }))
            : button(h, "Dismiss", FinderMessage.DismissedUpload({ uploadId }))
        )
    )
}

/** Copies, moves, deletes and uploads, with the questions they need answered. */
export const JobPanel = Html.component({
  name: "JobPanel",
  /** `every` holds the questions whose answer also goes for the rest of their job. */
  model: Schema.Struct({ every: Schema.Array(Schema.String), report: Schema.NullOr(Schema.String) }),
  message: Message,
  reads: { finder: Finder }
}).make({
  init: () => ({ every: [], report: null }),
  update: ($, message) => {
    const without = (question: string) => $.model.every.filter((one) => one !== question)
    if (message._tag === "ToggledEvery") {
      const { every, question } = message
      return $.evolve({ every: every ? [...without(question), question] : without(question) })
    }
    if (message._tag === "ToggledReport") return $.evolve({ report: message.jobId })
    return message._tag === "AnsweredJob"
      ? $.evolve({ every: without(message.questionId) }).send(Finder, message)
      : $.send(Finder, message)
  },
  view: (h, { every, report }) => {
    const { finder } = h.reads
    const { job, upload } = ActivityOf(finder)
    if (!finder.panel) return h.div
    return h.aside
      .class("panel")
      .attrs({ "aria-label": "Activity" })
      .children(
        h.div.class("look-head").children(
          h.button
            .class("quiet")
            .attrs({ type: "button", "aria-label": "Close Activity" })
            .on("click", FinderMessage.ToggledPanel({ open: false }))
            .children(GlyphIcon(h, Glyph.CLOSE)),
          h.h2("Activity")
        ),
        job.length + upload.length === 0
          ? h.p.class("side-note").children("Copies, moves, deletes and uploads appear here.")
          : h.ul.class("task-list").children(
              upload.map((one) => uploadItem(h, one)),
              job.map((one) => jobItem(h, one, every, report))
            )
      )
  }
})
