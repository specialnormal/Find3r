import { Effect, Option, Schema } from "effect"
import { Command } from "effect/ui"
import { Toaster } from "effect/ui/kit"

import { CheckConfig, PickMillis, RestMillis, SearchMillis, TypeaheadMillis } from "@/client/config/finder.config"
import { LookRepository } from "@/client/repository/look.repository"
import { PlaceRepository } from "@/client/repository/place.repository"
import { ConnectionRepository, SessionRepository } from "@/client/repository/session.repository"
import { PreviewBound } from "@/shared/config/preview.config"
import { ConflictPolicy, ContentMode } from "@/shared/config/transfer.config"
import { Look } from "@/shared/dto/desk.dto"
import { JobId, JobRequest } from "@/shared/dto/job.dto"
import { Location, ObjectRef } from "@/shared/dto/object.dto"
import { QuestionId } from "@/shared/dto/question.dto"
import { UploadId } from "@/shared/dto/upload.dto"

import { Held } from "./selection.usecase"
import { FinderMessage } from "./state.usecase"

const newId = Effect.sync(() => JobId.make(crypto.randomUUID()))

/** Gives a request the id that makes every later call about it safe to repeat. */
export const PrepareJob = Command.make("PrepareJob", { args: { request: JobRequest, held: Held } }, (job) =>
  Effect.map(newId, (jobId) => FinderMessage.PreparedJob({ jobId, ...job }))
)

export const EnlistFile = Command.make(
  "EnlistFile",
  { args: { file: Schema.Array(Schema.instanceOf(File)), location: Location } },
  ({ file, location }) =>
    Effect.forEach(file, (one) => Effect.map(newId, (uploadId) => ({ uploadId, file: one }))).pipe(
      Effect.map((item) => FinderMessage.EnlistedFile({ location, item }))
    )
)

/** A second attempt needs a new id, because the first one already means "ask". */
export const RenewUpload = Command.make(
  "RenewUpload",
  { args: { uploadId: UploadId, conflict: Schema.Enum(ConflictPolicy), questionId: Schema.NullOr(QuestionId) } },
  ({ conflict, questionId, uploadId }) =>
    Effect.map(newId, (nextId) => FinderMessage.RetriedUpload({ uploadId, nextId, conflict, questionId }))
)

export const ForgetTyping = Command.make("ForgetTyping", { mode: "switch" }, () =>
  Effect.as(Effect.sleep(TypeaheadMillis), FinderMessage.ForgotTyping())
)

export const SettleSearch = Command.make("SettleSearch", { mode: "switch" }, () =>
  Effect.as(Effect.sleep(SearchMillis), FinderMessage.SettledSearch())
)

/** The keyboard passes many folders. Only the one it stops at opens as the next column. */
export const RestFolder = Command.make("RestFolder", { mode: "switch" }, () =>
  Effect.as(Effect.sleep(RestMillis.FOLDER), FinderMessage.RestedFolder())
)

const Question = { check: Schema.Int, turn: Schema.Int }
/** Ends the wait for an answer about the selected rows. */
export const LimitCheck = Command.make("LimitCheck", { args: Question, mode: "switch" }, (question) =>
  Effect.as(Effect.sleep(CheckConfig.WAIT_MILLIS), FinderMessage.MissedCheck(question))
)
export const RestCheck = Command.make(
  "RestCheck",
  { args: { ...Question, miss: Schema.Int }, mode: "switch" },
  ({ miss, ...question }) =>
    Effect.as(Effect.sleep(CheckConfig.REST_MILLIS * 2 ** (miss - 1)), FinderMessage.RestedCheck(question))
)
/** Ends the wait for another arrangement. Several columns may be waiting, each with its own clock. */
export const LimitArrange = Command.make("LimitArrange", { args: { turn: Schema.Int } }, (question) =>
  Effect.as(Effect.sleep(CheckConfig.WAIT_MILLIS), FinderMessage.SlowArrangement(question))
)
export const RestArrange = Command.make(
  "RestArrange",
  { args: { turn: Schema.Int, miss: Schema.Int } },
  ({ miss, turn }) =>
    Effect.as(Effect.sleep(CheckConfig.REST_MILLIS * 2 ** (miss - 1)), FinderMessage.RestedArrangement({ turn }))
)
/** Ends the wait for the rows that a key or Select All chooses. */
export const LimitPick = Command.make(
  "LimitPick",
  { args: { quest: Schema.NullOr(Schema.Int), awaited: Schema.NullOr(Schema.Int) }, mode: "switch" },
  (pick) => Effect.as(Effect.sleep(PickMillis), FinderMessage.LostPick(pick))
)

export class SaveObject extends Command.Service<SaveObject>()("find3r/SaveObject", {
  args: { ref: ObjectRef },
  success: FinderMessage
}) {
  static readonly layer = this.toLayer(
    Effect.map(SessionRepository, ({ objectUrl }) => ({ ref: { bucket, key, remoteId } }) => {
      const url = objectUrl({ remote: remoteId, bucket, key, mode: ContentMode.ATTACHMENT, bound: PreviewBound.NONE })
      return Effect.succeed(FinderMessage.Downloaded({ url }))
    })
  )
}

export class RecallDesk extends Command.Service<RecallDesk>()("find3r/RecallDesk", { success: FinderMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const look = yield* LookRepository
      const place = yield* PlaceRepository
      return () =>
        Effect.map(Effect.all([look.recall, place.recall]), ([one, last]) =>
          FinderMessage.Recalled({ look: one, place: Option.getOrNull(last) })
        )
    })
  )
}

/** Apart from the place, so that going somewhere never brings back a look that another window has changed. */
export class SaveLook extends Command.Service<SaveLook>()("find3r/SaveLook", { args: { look: Look }, mode: "switch" }) {
  static readonly layer = this.toLayer(
    Effect.map(
      LookRepository,
      ({ remember }) =>
        ({ look }) =>
          remember(look)
    )
  )
}

export class SavePlace extends Command.Service<SavePlace>()("find3r/SavePlace", {
  args: { place: Schema.NullOr(Location) },
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      PlaceRepository,
      ({ remember }) =>
        ({ place }) =>
          remember(place)
    )
  )
}

export class Reconnect extends Command.Service<Reconnect>()("find3r/Reconnect", {}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConnectionRepository,
      ({ retry }) =>
        () =>
          retry
    )
  )
}

/** A short notice in the corner, for things that failed without a dialog to say so. */
export class Notify extends Command.Service<Notify>()("find3r/Notify", {
  args: { title: Schema.String, detail: Schema.NullOr(Schema.String) }
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Toaster,
      (toaster) =>
        ({ detail, title }) =>
          toaster.add({
            id: crypto.randomUUID(),
            title,
            priority: "high",
            timeout: 8_000,
            ...(detail === null ? {} : { description: detail })
          })
    )
  )
}
