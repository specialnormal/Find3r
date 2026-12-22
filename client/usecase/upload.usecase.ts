import { Effect, Schedule, Schema, Semaphore, Stream } from "effect"
import { Command } from "effect/ui"

import { UploadConfig } from "@/client/config/transfer.config"
import { UploadRepository, type SendFailure, type UploadFailure } from "@/client/repository/upload.repository"
import { UploadReason } from "@/shared/config/error.config"
import { ConflictPolicy, TransferLimit } from "@/shared/config/transfer.config"
import { DisplayName, EntryName } from "@/shared/dto/key.dto"
import { Location } from "@/shared/dto/object.dto"
import { QuestionId, ReplaceQuestion } from "@/shared/dto/question.dto"
import { UploadId, type UploadTicket } from "@/shared/dto/upload.dto"

import { FailureText } from "./failure.usecase"

export const UploadEvent = Schema.TaggedUnion({
  /** Its turn has come. */
  Started: {},
  Progress: { sent: Schema.Int },
  Done: { key: Schema.String, name: Schema.String },
  Skipped: {},
  /** Something already has this name. Nothing was written. Replacing it takes the user's yes to this question. */
  Taken: { name: Schema.String, question: Schema.NullOr(ReplaceQuestion) },
  /** The id belongs to an upload of another file. */
  Mismatched: {},
  Failed: { detail: Schema.String },
  /** The session ended while it ran. */
  Expired: {}
})
export type UploadEvent = typeof UploadEvent.Type

export interface Slice {
  readonly part: number
  readonly start: number
  readonly end: number
}

type Ticket = Extract<UploadTicket, { readonly _tag: "Send" }>

/** The parts still to send. The server decides their size and which ones it already holds. */
export const SliceOf = ({ partCount, partSize, received }: Ticket, size: number): ReadonlyArray<Slice> => {
  const held = new Set(received)
  return Array.from({ length: partCount }, (_, index) => ({
    part: index + 1,
    start: index * partSize,
    end: Math.min((index + 1) * partSize, size)
  })).filter(({ part }) => !held.has(part))
}

const heldSize = (ticket: Ticket, size: number) =>
  size - SliceOf(ticket, size).reduce((total, { end, start }) => total + end - start, 0)

/** Why a file cannot be sent, or undefined when it can. Checked before anything reaches the server. */
export const UploadProblem = ({ name, size }: Pick<File, "name" | "size">): string | undefined => {
  if (!Schema.is(EntryName)(name)) return "This name cannot be used."
  if (size > TransferLimit.OBJECT) return "The largest object S3 can hold is 5 TB."
}

/** Folders a dropped folder brings along, outermost first. A single file has none. */
export const FolderOf = ({
  webkitRelativePath = ""
}: Partial<Pick<File, "webkitRelativePath">>): ReadonlyArray<EntryName> =>
  webkitRelativePath.split("/").slice(0, -1).filter(Schema.is(EntryName))

const isMismatch = (error: UploadFailure | SendFailure) =>
  error._tag === "UploadRejected" && error.reason === UploadReason.ID_REUSED

const event = UploadEvent.cases
const patience = { schedule: Schedule.exponential(UploadConfig.RETRY_FIRST), times: UploadConfig.RETRY } as const

/**
 * Sends one file and reports each step. Interrupting it, or a failure, aborts the upload at the provider.
 * Only a lost or overloaded connection is tried again; every call here is safe to repeat.
 */
export class SendUpload extends Command.Service<SendUpload>()("find3r/SendUpload", {
  args: {
    uploadId: UploadId,
    /** The id of the first attempt. A new attempt after a conflict finds its file under this one. */
    source: UploadId,
    file: Schema.NullOr(Schema.instanceOf(File)),
    location: Location,
    folder: Schema.Array(EntryName),
    name: EntryName,
    conflict: Schema.Enum(ConflictPolicy),
    /** With Replace: the question the user said yes to. */
    replace: Schema.NullOr(QuestionId),
    /** The media type an interrupted upload began with. Null takes the file's own. */
    contentType: Schema.NullOr(Schema.String)
  },
  success: UploadEvent,
  stream: true,
  group: ["uploadId"]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const repository = yield* UploadRepository
      const turn = yield* Semaphore.make(UploadConfig.FILE)
      // Files live here rather than in the interface's state, which must stay plain data.
      const waiting = new Map<UploadId, File>()

      return ({ conflict, contentType, file, folder, location, name, replace, source, uploadId }) => {
        const body = file ?? waiting.get(source)
        if (!body) return Stream.succeed(event.Failed.make({ detail: "Choose the file again to upload it." }))
        waiting.set(source, body)

        const transfer = Stream.unwrap(
          Effect.gen(function* () {
            yield* Effect.acquireRelease(turn.take(1), () => turn.release(1))
            let settled = false
            yield* Effect.addFinalizer(() => (settled ? Effect.void : Effect.ignore(repository.abort(uploadId))))
            const start = repository
              .start({
                uploadId,
                location,
                folder,
                name,
                size: body.size,
                contentType: contentType ?? (body.type === "" ? UploadConfig.FALLBACK_TYPE : body.type),
                conflict,
                ...(replace ? { replace } : {}),
                modifiedEpoch: body.lastModified
              })
              .pipe(Effect.retry({ ...patience, while: ({ _tag }) => _tag === "UiRpcError" }))

            const send = (ticket: Ticket) => {
              let sent = heldSize(ticket, body.size)
              return Stream.fromIterable(SliceOf(ticket, body.size)).pipe(
                Stream.mapEffect(
                  ({ end, part, start: from }) =>
                    repository.send(uploadId, part, body.slice(from, end)).pipe(
                      Effect.retry({
                        ...patience,
                        while: (error) => error._tag === "ContentError" && error.reason !== "rejected"
                      }),
                      Effect.map(() => {
                        sent += end - from
                        return event.Progress.make({ sent })
                      })
                    ),
                  { concurrency: UploadConfig.PART, unordered: true }
                )
              )
            }
            const finish = repository.finish(uploadId).pipe(
              Effect.retry({ ...patience, while: ({ _tag }) => _tag === "UiRpcError" }),
              Effect.map(({ key, name: final }) => {
                settled = true
                waiting.delete(source)
                return event.Done.make({ key, name: final })
              })
            )
            const work = Stream.unwrap(
              Effect.map(start, (ticket): Stream.Stream<UploadEvent, UploadFailure | SendFailure> => {
                if (ticket._tag === "Send") return Stream.concat(send(ticket), Stream.fromEffect(finish))
                settled = true
                waiting.delete(source)
                return Stream.succeed(event.Skipped.make({}))
              })
            )
            return Stream.concat(Stream.succeed(event.Started.make({})), work).pipe(
              // The server let go of this upload by itself, or never took it for this file. An abort would throw away
              // the parts it keeps for choosing the file again.
              Stream.tapError((error) =>
                Effect.sync(() => {
                  settled ||= error._tag === "UploadNotFound" || isMismatch(error)
                })
              )
            )
          })
        )
        return transfer.pipe(
          Stream.catch((error): Stream.Stream<UploadEvent> => {
            if (error._tag === "ObjectConflict") {
              return Stream.succeed(
                event.Taken.make({ name: DisplayName(error.key), question: error.question ?? null })
              )
            }
            if (isMismatch(error)) return Stream.succeed(event.Mismatched.make({}))
            if (error._tag === "SessionExpired") return Stream.succeed(event.Expired.make({}))
            const detail = error._tag === "ContentError" ? error.detail : FailureText(error)
            return Stream.succeed(event.Failed.make({ detail }))
          })
        )
      }
    })
  )
}
