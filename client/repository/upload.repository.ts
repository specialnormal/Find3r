import { Context, Effect, Layer } from "effect"
import { UiRpc } from "effect/ui"

import { Content, type ContentError } from "@/client/adapter/content.adapter"
import { FinderClient } from "@/client/adapter/finder.adapter"
import type {
  ObjectChanged,
  ObjectConflict,
  ObjectUnaddressable,
  ProviderError,
  RemoteInvalid,
  RemoteNotFound,
  SessionExpired,
  StateError,
  UploadNotFound,
  UploadRejected
} from "@/shared/dto/error.dto"
import { WebRpc } from "@/shared/dto/finder.dto"
import type { Created } from "@/shared/dto/job.dto"
import type { UploadId, UploadRequest, UploadTicket } from "@/shared/dto/upload.dto"

type RemoteFailure = RemoteNotFound | RemoteInvalid | ProviderError | StateError | SessionExpired | UiRpc.UiRpcError
export type UploadFailure =
  | RemoteFailure
  | UploadNotFound
  | UploadRejected
  | ObjectConflict
  | ObjectChanged
  | ObjectUnaddressable

export type SendFailure = SessionExpired | UploadNotFound | ContentError

/** What an interrupted upload was about, in any tab. */
export class DescribeUpload extends UiRpc.CommandService<DescribeUpload>()("find3r/DescribeUpload", {
  group: WebRpc,
  client: FinderClient,
  tag: "UploadDescribe"
}) {}

export interface UploadRepositoryInterface {
  /** Repeating it with the same id and request is safe. */
  readonly start: (request: UploadRequest) => Effect.Effect<UploadTicket, UploadFailure>
  /** Sends one slice, counted from 1. Repeating it replaces the part. */
  readonly send: (uploadId: UploadId, part: number, body: Blob) => Effect.Effect<void, SendFailure>
  readonly finish: (uploadId: UploadId) => Effect.Effect<Created, UploadFailure>
  readonly abort: (uploadId: UploadId) => Effect.Effect<void, RemoteFailure>
}

export class UploadRepository extends Context.Service<UploadRepository, UploadRepositoryInterface>()(
  "find3r/UploadRepository"
) {}

export const UploadRepositoryLayer = Layer.effect(
  UploadRepository,
  Effect.gen(function* () {
    const client = yield* FinderClient
    const content = yield* Content
    return {
      start: (request) => UiRpc.wrap(client.UploadStart(request)),
      send: content.uploadPart,
      finish: (uploadId) => UiRpc.wrap(client.UploadFinish({ uploadId })),
      abort: (uploadId) => UiRpc.wrap(client.UploadAbort({ uploadId }))
    }
  })
)
