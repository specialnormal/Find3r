import { Clock, Context, DateTime, Effect, Layer, Option, Schema, Stream, type Scope } from "effect"
import { Digest, SecureRandom } from "effect/crypto"

import { ProviderReason, RemoteReason, UploadReason } from "@/shared/config/error.config"
import { ItemOutcome, JobKind, JobState, JournalStep } from "@/shared/config/job.config"
import { PreviewBound } from "@/shared/config/preview.config"
import { RetryConfig } from "@/shared/config/retry.config"
import { ConflictPolicy, ContentMode, TransferLimit } from "@/shared/config/transfer.config"
import {
  ObjectConflict,
  ObjectNotFound,
  ObjectUnaddressable,
  ProviderError,
  RemoteInvalid,
  UploadNotFound,
  UploadRejected,
  type ObjectChanged,
  type RemoteNotFound,
  type StateError
} from "@/shared/dto/error.dto"
import type { JobId } from "@/shared/dto/job.dto"
import { DisplayKey, DisplayName, EncodeKey, IsAddressable, ObjectKey, ParentPrefix } from "@/shared/dto/key.dto"
import type { ObjectQuery, ObjectRef } from "@/shared/dto/object.dto"
import { QuestionId, type ReplaceQuestion } from "@/shared/dto/question.dto"
import type { UploadPart, UploadRequest, UploadTicket } from "@/shared/dto/upload.dto"

import type { Call } from "../entity/call.entity"
import type { Connection } from "../entity/connection.entity"
import { JournalEntry, Place } from "../entity/job.entity"
import { ToMoment } from "../entity/moment.entity"
import {
  IsStrongEtag,
  IsVersion,
  type ByteRange,
  type ObjectHead,
  type ObjectHeader,
  type Version
} from "../entity/object.entity"
import { CountFile, FaultSource, TrafficDirection, Watched } from "../entity/report.entity"
import { Expectation, ObjectRepository, type Attempt, type Receipt } from "../repository/object.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { BoundSize, DescribePreview, SameMeaning } from "./bound.usecase"
import { ByteBudget, ByteBudgetLayer } from "./budget.usecase"
import { IsPlanned, type OpenUpload } from "./journal.usecase"
import { ListingUsecase } from "./listing.usecase"
import { AlternateName, CompressionOf, ContentTypeOf, Disposition, InlineTypeOf } from "./media.usecase"
import { SameRequest } from "./plan.usecase"
import { JobRegistry, JobRegistryLayer, type JobRecord } from "./registry.usecase"
import { MakeShown } from "./shown.usecase"
import { Ending, MakeMutex } from "./signal.usecase"
import { Carries, Cut, Gather, IsTransient, OnRecord, PartSize, Pause, RangeSize, StillWanted } from "./step.usecase"

/** Everything the HTTP controller needs for a safe response. It adds only fixed headers such as `nosniff`. */
export interface Content {
  /** An allow-listed type when inline, otherwise `application/octet-stream`. */
  readonly contentType: string
  /** Complete Content-Disposition value with an escaped file name. */
  readonly disposition: string
  readonly contentEncoding: Option.Option<string>
  readonly etag: string
  /** Size of the whole object, or of what the bound leaves of it. */
  readonly size: number
  /** Present for a 206 answer. */
  readonly range: Option.Option<ByteRange>
  readonly length: number
  readonly body: Stream.Stream<Uint8Array, ProviderError>
}

/**
 * Whether a client that has the start of an object with the ETag `known` may be sent the rest of this one. Only a strong
 * ETag proves that both are the same bytes (RFC 9110 13.1.5). It would otherwise join two versions into one file.
 */
export const MayResume = ({ etag }: Pick<Content, "etag">, known: string) => IsStrongEtag(etag) && etag === known

export interface TransferUsecaseInterface {
  readonly startUpload: Call<"UploadStart">
  readonly describeUpload: Call<"UploadDescribe">
  /**
   * Buffers one part within the process-wide budget, then forwards it. `declared` is the Content-Length and must
   * be the exact size of this part. Sending a part again replaces it.
   */
  readonly receivePart: <E>(
    part: UploadPart,
    declared: number,
    body: Stream.Stream<Uint8Array, E>
  ) => Effect.Effect<
    void,
    E | UploadNotFound | UploadRejected | RemoteNotFound | RemoteInvalid | ProviderError | StateError
  >
  readonly finishUpload: Call<"UploadFinish">
  readonly abortUpload: Call<"UploadAbort">
  /**
   * Opens an object for download. `range` is the raw Range header; a malformed one is ignored and one outside
   * the object fails with `invalid-range`. Types off the allow-list are always attachments.
   */
  readonly open: (
    query: ObjectQuery,
    range: Option.Option<string>
  ) => Effect.Effect<
    Content,
    RemoteNotFound | RemoteInvalid | ProviderError | StateError | ObjectNotFound | ObjectChanged | ObjectUnaddressable,
    Scope.Scope
  >
}

export class TransferUsecase extends Context.Service<TransferUsecase, TransferUsecaseInterface>()(
  "find3r/TransferUsecase"
) {}

const UploadConfig = {
  /** A browser that sends nothing for this long loses its place in the byte budget. */
  SILENT_MILLIS: 60_000,
  /** An upload that hears nothing for this long was abandoned. A laptop may sleep through a break. */
  IDLE_MILLIS: 30 * 60_000,
  SWEEP_MILLIS: 60_000,
  GONE: "The browser stopped sending. Choose the file again to continue.",
  /** Names tried for Keep Both. */
  ALTERNATE: 1_000,
  /** Open questions kept at once. The oldest is forgotten, and its answer then leads to a new question. */
  QUESTION: 10_000
} as const

const reject = (reason: UploadReason, detail: string) => new UploadRejected({ reason, detail })

/** A media type in printable ASCII. Anything else is guessed from the name. */
const headerOf = ({ contentType, name }: UploadRequest): ObjectHeader => ({
  contentType: /^[\w.+-]+\/[\w.+-]+(?:;[\x20-\x7e]*)?$/.test(contentType) ? contentType : ContentTypeOf(name),
  metadata: {}
})

/**
 * One range of an object of `size` bytes. None for a header that is absent, malformed or asks for several ranges,
 * which all mean the whole object. Undefined for a range outside the object.
 */
export const ParseRange = (header: Option.Option<string>, size: number): Option.Option<ByteRange> | undefined => {
  const match = /^bytes=(\d*)-(\d*)$/.exec(Option.getOrElse(header, () => "").trim())
  const [first = "", last = ""] = [match?.[1], match?.[2]]
  if (first === "" && last === "") return Option.none()
  if (first === "") {
    const count = Math.min(Number(last), size)
    return count === 0 ? undefined : Option.some({ start: size - count, end: size - 1 })
  }
  const start = Number(first)
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1)
  if (last !== "" && Number(last) < start) return Option.none()
  return start >= size ? undefined : Option.some({ start, end })
}

/** What a running upload is about, taken from its journal. */
interface Upload {
  readonly record: JobRecord
  readonly request: UploadRequest
  readonly ref: ObjectRef
  readonly expect: Expectation
  readonly partSize: number
  /** Fits in one part. It is stored by one request as soon as its bytes are here, so it has no multipart upload. */
  readonly single: boolean
}

const make = Effect.gen(function* () {
  const remote = yield* RemoteRepository
  const object = yield* ObjectRepository
  const listing = yield* ListingUsecase
  const registry = yield* JobRegistry
  const show = yield* MakeShown
  const budget = yield* ByteBudget
  const digest = yield* Digest.Digest
  const random = yield* SecureRandom.SecureRandom
  const zone = yield* DateTime.CurrentTimeZone
  const naming = MakeMutex<string>()
  const sending = MakeMutex<string>()
  /** The open question about each destination. A restart forgets them, so an older answer is asked for again. */
  const asked = new Map<string, { readonly questionId: QuestionId; readonly version: Version }>()

  const digestOf = (byte: Uint8Array) => Effect.orDie(digest.digestHex(Digest.sha256, byte))

  const partSizeOf = ({ size }: UploadRequest) => PartSize(size, TransferLimit.PART)
  /** An upload of this server. Undefined for an unknown id and for any other kind of job. */
  const find = Effect.fnUntraced(function* (uploadId: JobId) {
    const record = yield* registry.find(uploadId)
    const { header, item = [] } = record?.fold ?? {}
    const target = item[0]?.entry.target
    if (!record || header?.request._tag !== "Upload" || target?._tag !== "Remote") return undefined
    const existing = item[0]?.entry.existing
    const request = header.request.upload
    const partSize = partSizeOf(request)
    const upload: Upload = {
      record,
      request,
      ref: target.ref,
      expect: existing ? Expectation.Present({ version: existing }) : Expectation.Absent(),
      partSize,
      single: request.size <= partSize
    }
    return upload
  })
  const heldBy = ({ record }: Upload) => record.fold.item[0]?.upload

  /** Refuses an object that a request without an answer may still change. An upload does not stand in its own way. */
  const claim = Effect.fnUntraced(function* (ref: ObjectRef, own?: JobId) {
    const busy = yield* registry.reserved([ref], own)
    if (busy !== undefined) return yield* reject(UploadReason.RESERVED, busy)
  })
  /** The server that this upload began with. After an edit of the remote the same key is another object. */
  const connect = Effect.fnUntraced(function* ({ record, ref: { remoteId } }: Upload) {
    const connection = yield* remote.connect(remoteId)
    if (IsPlanned(record.fold, remoteId, connection)) return connection
    return yield* new RemoteInvalid({
      reason: RemoteReason.CHANGED,
      detail: "The remote leads to another server than when this upload began."
    })
  })

  /** Notes that the browser is still there. */
  const hear = (record: JobRecord) => Effect.map(Clock.currentTimeMillis, (now) => void (record.heard = now))

  /** Asks about what is there now. As long as that stays the same, so does the question. */
  const ask = Effect.fnUntraced(function* (connection: Connection, ref: ObjectRef, found: ObjectHead) {
    const { etag, modifiedEpoch, size } = found
    const modified = yield* Effect.provideService(ToMoment(modifiedEpoch), DateTime.CurrentTimeZone, zone)
    const created = QuestionId.make(yield* random.uuidV4())
    const at = object.locate(connection, ref)
    const open = asked.get(at)
    const questionId = open && IsVersion(open.version, found) ? open.questionId : created
    asked.delete(at)
    asked.set(at, { questionId, version: { etag, modifiedEpoch, size } })
    for (const [oldest] of asked) {
      if (asked.size <= UploadConfig.QUESTION) break
      asked.delete(oldest)
    }
    const question: ReplaceQuestion = { questionId, version: { etag, size, modified } }
    return question
  })
  /** Whether this answers the open question, and the question is about what is there now. */
  const isAgreed = (connection: Connection, ref: ObjectRef, answer: QuestionId | undefined, found: ObjectHead) => {
    const open = asked.get(object.locate(connection, ref))
    return open !== undefined && open.questionId === answer && IsVersion(open.version, found)
  }

  /** A conflict that says what is there now, so that the user agrees to replace that and nothing later. */
  const conflictWith = Effect.fnUntraced(function* (connection: Connection, ref: ObjectRef) {
    const found = yield* object.head(connection, ref)
    return yield* new ObjectConflict({
      key: ref.key,
      ...(Option.isSome(found) ? { question: yield* ask(connection, ref, found.value) } : {})
    })
  })

  const ticketOf = (upload: Upload): UploadTicket => {
    const { partSize, record, request } = upload
    const partCount = Math.ceil(request.size / partSize)
    const received =
      record.fold.state === JobState.SUCCEEDED
        ? Array.from({ length: partCount }, (_, index) => index + 1)
        : Array.from(heldBy(upload)?.part.keys() ?? []).sort((left, right) => left - right)
    return { _tag: "Send", uploadId: request.uploadId, partSize, partCount, received }
  }

  /** Opens the multipart upload and records its id in one step, so that its parts can always be found again. */
  const openParts = Effect.fnUntraced(function* (upload: Upload, connection: Connection) {
    const { partSize, record, ref, request, single } = upload
    if (single) return
    yield* StillWanted
    const { uploadId } = yield* object.createUpload(connection, { ...ref, header: headerOf(request) })
    const line = JournalEntry.cases.Multipart.make({ item: 0, uploadId, target: ref, partSize })
    yield* registry
      .write(record, [line])
      .pipe(Effect.tapError(() => Effect.ignore(object.abortUpload(connection, { ...ref, uploadId }))))
  }, Effect.uninterruptible)

  /** Undefined when the provider no longer knows the upload, because it was completed or aborted. */
  const partsAt = (connection: Connection, { ref }: Upload, { uploadId }: OpenUpload) =>
    object.listPart(connection, { ...ref, uploadId }).pipe(
      Effect.catchIf(
        (error) => error.reason === ProviderReason.NO_SUCH_UPLOAD,
        () => Effect.undefined
      )
    )

  /** Compares an object with what its parts were when they came in. A part without a digest proves nothing. */
  const hasPart = Effect.fnUntraced(function* (upload: Upload, connection: Connection, version: Version) {
    const { partSize, ref, request } = upload
    for (const [index, range] of Cut(request.size, partSize).entries()) {
      const known = heldBy(upload)?.part.get(index + 1)?.digest
      if (known === undefined) return false
      const size = RangeSize(range)
      const short = () =>
        new ProviderError({ reason: ProviderReason.BYTE_COUNT, detail: "The object was cut short.", status: null })
      const read = Effect.scoped(
        Effect.flatMap(object.read(connection, { ...ref, version, range }), ({ body }) => Gather(body, size, short))
      )
      if ((yield* budget.within(size, Effect.flatMap(read, digestOf))) !== known) return false
    }
    return true
  })

  /** The same for a file whose bytes are still here. It needs no second buffer, so it takes nothing from the budget. */
  const hasByte = (byte: Uint8Array, { ref }: Upload, connection: Connection, version: Version) =>
    Effect.scoped(
      Effect.gen(function* () {
        let [offset, same] = [0, true]
        const { body } = yield* object.read(connection, { ...ref, version })
        yield* Stream.runForEach(body, (chunk) =>
          Effect.sync(() => {
            const start = offset
            offset += chunk.length
            same &&= offset <= byte.length && chunk.every((value, index) => value === byte[start + index])
          })
        )
        return same && offset === byte.length
      })
    )

  type Same = typeof hasPart

  /**
   * Whether the destination already is this upload, after an answer that got lost. Undefined means that it is not
   * there and may be sent again. A size proves nothing, so the bytes and the type are compared.
   */
  const recover = Effect.fnUntraced(function* (upload: Upload, connection: Connection, same: Same) {
    const { expect, ref, request } = upload
    const held = heldBy(upload)
    if (held && (yield* partsAt(connection, upload, held))) return undefined
    const found = Option.getOrUndefined(yield* object.head(connection, ref))
    if (!found) return undefined
    if (found.size === request.size && Carries(headerOf(request), found.header)) {
      const equal = yield* same(upload, connection, found).pipe(
        Effect.catchTags({
          ObjectChanged: () => Effect.succeed(false),
          ObjectNotFound: () => Effect.succeed(false)
        })
      )
      if (equal) return found
    }
    // Without a multipart upload the bytes can be sent again, and the next look tells what is in the way.
    if (!held || (expect._tag === "Present" && IsVersion(expect.version, found))) return undefined
    return yield* reject(
      UploadReason.UNCERTAIN,
      "The provider's answer was lost, and something else is at the destination now. Look before you upload it again."
    )
  })

  /**
   * Sends the one request that makes the file visible, until its outcome is known. Returns the object's ETag. The
   * caller holds the object for itself, from before it asks for memory.
   */
  const place = Effect.fnUntraced(function* (
    upload: Upload,
    connection: Connection,
    send: (
      attempt: Attempt<StateError | UploadRejected>
    ) => Effect.Effect<Receipt, ProviderError | ObjectConflict | ObjectChanged | StateError | UploadRejected>,
    same: Same,
    stays = false
  ) {
    const { record, ref, request } = upload
    const [item] = record.fold.item
    if (!item) return yield* new UploadNotFound({ uploadId: request.uploadId })
    const sending = send((one) =>
      claim(ref, record.fold.jobId).pipe(
        Effect.andThen(
          listing.write(
            connection,
            ref,
            OnRecord(item, (line) => registry.write(record, [line]), one, { stays })
          )
        )
      )
    )
    const find = Effect.suspend(() => (item.attempted ? recover(upload, connection, same) : Effect.undefined))
    const before = yield* find
    if (before) return before.etag
    const started = yield* Clock.currentTimeMillis
    for (let attempt = 0; ; attempt++) {
      const sent = yield* Effect.result(sending)
      if (sent._tag === "Success") return sent.success.etag
      const found = yield* find
      if (found) return found.etag
      if (
        !IsTransient(sent.failure) ||
        attempt >= RetryConfig.ATTEMPTS - 1 ||
        (yield* Clock.currentTimeMillis) - started >= TransferLimit.WRITE_MILLIS
      ) {
        return yield* sent.failure
      }
      yield* Pause(attempt)
    }
  })

  /** Looks at the stored object once more and ends the job. */
  const settle = Effect.fnUntraced(function* (upload: Upload, connection: Connection, etag: string) {
    const { record, ref, request } = upload
    const found = Option.getOrUndefined(yield* object.head(connection, ref))
    if (found?.etag !== etag || found.size !== request.size) {
      return yield* reject(UploadReason.SIZE_MISMATCH, "The stored object is not the file that was sent.")
    }
    const { modifiedEpoch, size } = found
    const version = { etag, modifiedEpoch, size }
    const { DONE } = ItemOutcome
    yield* registry.write(record, [
      JournalEntry.cases.Done.make({ item: 0, step: JournalStep.TRANSFER, outcome: DONE, version, detail: "" })
    ])
    yield* registry.enter(record, JobState.SUCCEEDED)
    yield* listing.invalidate({ remoteId: ref.remoteId, bucket: ref.bucket, prefix: ParentPrefix(ref.key) })
  })

  /** Takes up an upload that an earlier run, a failed finish or a silent browser left behind. */
  const reopen = Effect.fnUntraced(function* (upload: Upload) {
    const { record, single } = upload
    const held = heldBy(upload)
    const connection = yield* connect(upload)
    const listed = held ? yield* partsAt(connection, upload, held) : undefined
    if (held && listed) {
      const known = new Map(listed.map((part) => [part.number, part]))
      for (const { etag, number } of Array.from(held.part.values())) {
        if (known.get(number)?.etag !== etag) held.part.delete(number)
      }
    } else {
      // The provider may have completed it although its answer never came.
      const attempted = !single && (record.fold.item[0]?.attempted ?? false)
      const found = attempted ? yield* recover(upload, connection, hasPart) : undefined
      if (found) return yield* settle(upload, connection, found.etag)
      yield* openParts(upload, connection)
    }
    yield* registry.enter(record, JobState.RUNNING)
  })

  /** The key to write and what may be there. Undefined when the user wants to skip an existing object. */
  const settleTarget = Effect.fnUntraced(function* (
    connection: Connection,
    wanted: ObjectRef,
    { conflict, replace }: UploadRequest
  ) {
    const found = Option.getOrUndefined(yield* object.head(connection, wanted))
    if (conflict === ConflictPolicy.KEEP_BOTH) {
      const busy = new Set<string>()
      for (const { fold } of yield* registry.all) {
        const target = fold.item[0]?.entry.target
        const uploads = fold.header?.kind === JobKind.UPLOAD && fold.state === JobState.RUNNING
        if (!uploads || target?._tag !== "Remote") continue
        // Each at the address it began with: the same key on another server is another object, but two remotes may be
        // one server, and a remote may have moved since.
        const its = fold.header?.address?.find(({ remoteId }) => remoteId === target.ref.remoteId)
        if (its) busy.add(object.locate(its, target.ref))
      }
      const isFree = (ref: ObjectRef) => !busy.has(object.locate(connection, ref))
      const late = yield* registry.reserved([wanted])
      if (!found && late === undefined && isFree(wanted)) return { ref: wanted, existing: null }
      for (let serial = 2; serial < UploadConfig.ALTERNATE; serial++) {
        const key = Schema.decodeOption(ObjectKey)(AlternateName(wanted.key, serial))
        if (Option.isNone(key)) break
        const ref = { ...wanted, key: key.value }
        if ((yield* registry.reserved([ref])) !== undefined) continue
        if (isFree(ref) && Option.isNone(yield* object.head(connection, ref))) return { ref, existing: null }
      }
      return yield* reject(UploadReason.NAME, "No free name was found.")
    }
    if (!found) return { ref: wanted, existing: null }
    if (conflict === ConflictPolicy.SKIP) return undefined
    // Replace means the version that the user saw. Another one, or one nobody was shown, is a question.
    if (conflict === ConflictPolicy.ASK || !isAgreed(connection, wanted, replace, found)) {
      return yield* new ObjectConflict({ key: wanted.key, question: yield* ask(connection, wanted, found) })
    }
    const { etag, modifiedEpoch, size } = found
    return { ref: wanted, existing: { etag, modifiedEpoch, size } }
  })

  const create = Effect.fnUntraced(function* (request: UploadRequest) {
    const { conflict, folder, location, name, size, uploadId } = request
    if (partSizeOf(request) > budget.limit) {
      return yield* reject(UploadReason.TOO_LARGE, "The file is too large to pass through this server.")
    }
    const path = `${location.prefix}${[...folder, name].map((part) => EncodeKey(part)).join("/")}`
    const key = Schema.decodeOption(ObjectKey)(path)
    if (Option.isNone(key)) return yield* reject(UploadReason.NAME, "The name is too long.")
    if (!IsAddressable(key.value)) return yield* new ObjectUnaddressable({ key: key.value })
    const connection = yield* remote.connect(location.remoteId)
    const { addressing, endpoint, provider, region } = connection
    const wanted: ObjectRef = { remoteId: location.remoteId, bucket: location.bucket, key: key.value }

    // Two uploads of one name must not both find it free.
    const record = yield* naming.run(
      object.locate(connection, wanted),
      Effect.gen(function* () {
        // Asked before the user is, who could not have it anyway. Keep Both looks at each name by itself.
        if (conflict !== ConflictPolicy.KEEP_BOTH) yield* claim(wanted)
        const target = yield* settleTarget(connection, wanted, request)
        if (!target) return undefined
        const epoch = yield* Clock.currentTimeMillis
        // One answer is good for one upload.
        if (target.existing) asked.delete(object.locate(connection, wanted))
        return yield* registry.create(uploadId, [
          JournalEntry.cases.Header.make({
            jobId: uploadId,
            kind: JobKind.UPLOAD,
            request: { _tag: "Upload", upload: request },
            label: name,
            target: `${location.bucket}/${DisplayKey(ParentPrefix(key.value))}`,
            notice: [],
            address: [{ remoteId: location.remoteId, provider, endpoint, region, addressing }],
            epoch
          }),
          JournalEntry.cases.Item.make({
            item: 0,
            source: null,
            target: Place.cases.Remote.make({ ref: target.ref }),
            size,
            etag: null,
            modifiedEpoch: epoch,
            marker: false,
            existing: target.existing
          }),
          JournalEntry.cases.Sealed.make({ count: 1, size }),
          JournalEntry.cases.Started.make({ conflict, epoch }),
          JournalEntry.cases.State.make({ state: JobState.RUNNING, detail: null, epoch })
        ])
      })
    )
    if (!record) return undefined
    const upload = yield* find(uploadId)
    if (!upload) return yield* new UploadNotFound({ uploadId })
    yield* openParts(upload, connection).pipe(Effect.onError(() => Effect.ignore(registry.drop(record))))
    return upload
  }, Effect.uninterruptible)

  const startUpload: Call<"UploadStart"> = (request) => {
    const { uploadId } = request
    return registry.exclusive(
      uploadId,
      Effect.gen(function* () {
        const known = yield* registry.find(uploadId)
        const taken = reject(UploadReason.ID_REUSED, "This id already belongs to another upload.")
        if (!known) {
          // A dismissed upload may still reserve its name under this id.
          if (yield* registry.has(uploadId)) return yield* taken
          const upload = yield* create(request)
          return upload ? ticketOf(upload) : { _tag: "Skip" as const, uploadId }
        }
        const upload = yield* find(uploadId)
        const same =
          upload && SameRequest({ _tag: "Upload", upload: upload.request }, { _tag: "Upload", upload: request })
        const { state } = known.fold
        if (!upload || !same || known.fold.damaged || state === JobState.CANCELED) {
          return yield* taken
        }
        yield* hear(known)
        if (state !== JobState.RUNNING && state !== JobState.SUCCEEDED) yield* reopen(upload)
        return ticketOf(upload)
      })
    )
  }

  const describeUpload: Call<"UploadDescribe"> = Effect.fnUntraced(function* ({ uploadId }) {
    const upload = yield* find(uploadId)
    return upload ? upload.request : yield* new UploadNotFound({ uploadId })
  })

  const taken = "Something else is at the destination."

  /**
   * Stores a file of one part. A conflict is kept for `finishUpload`, which is the call that asks the user, so that a
   * browser that sends the part again hears the same.
   */
  const store = Effect.fnUntraced(function* (upload: Upload, connection: Connection, byte: Uint8Array) {
    const { expect, record, ref, request } = upload
    const { state } = record.fold
    if (state === JobState.SUCCEEDED || state === JobState.FAILED) return
    if (state !== JobState.RUNNING) return yield* new UploadNotFound({ uploadId: request.uploadId })
    const content = { byte, header: headerOf(request), expect }
    yield* place(
      upload,
      connection,
      (attempt) => object.write(connection, { ...ref, ...content, attempt }),
      (...input) => hasByte(byte, ...input)
    ).pipe(
      Effect.flatMap((etag) => settle(upload, connection, etag)),
      Effect.catchTags({
        ObjectConflict: () => registry.enter(record, JobState.FAILED, taken),
        ObjectChanged: () => registry.enter(record, JobState.FAILED, taken)
      })
    )
  })

  const receivePart: TransferUsecaseInterface["receivePart"] = Effect.fnUntraced(function* <E>(
    { id, part }: UploadPart,
    declared: number,
    body: Stream.Stream<Uint8Array, E>
  ) {
    const missing = new UploadNotFound({ uploadId: id })
    const upload = yield* find(id)
    if (!upload) return yield* missing
    const { partSize, record, ref, request, single } = upload
    // The answer to this very part may have been lost.
    const isSettled = () =>
      record.fold.state === JobState.SUCCEEDED || (single && record.fold.state === JobState.FAILED)
    if (record.fold.state !== JobState.RUNNING && !isSettled()) return yield* missing
    const range = Cut(request.size, partSize)[part - 1]
    if (!range) return yield* reject(UploadReason.PART_NUMBER, `Part ${part} is not a part of this upload.`)
    const size = RangeSize(range)
    const wrong = () => reject(UploadReason.PART_SIZE, `Part ${part} must have exactly ${size} bytes.`)
    // Refused before a byte is read, so a wrong length costs no memory.
    if (declared !== size) return yield* wrong()

    const keep = Effect.fnUntraced(function* (connection: Connection, byte: Uint8Array) {
      const held = heldBy(upload)
      // The upload may have ended while the bytes came in.
      if (record.fold.state !== JobState.RUNNING || !held) return yield* missing
      const address = { ...ref, uploadId: held.uploadId }
      const stored = yield* Effect.andThen(
        StillWanted,
        object.uploadPart(connection, { ...address, number: part, byte })
      )
      const line = JournalEntry.cases.Part.make({ item: 0, ...stored, digest: yield* digestOf(byte) })
      yield* registry.write(record, [line])
      // A copy of this part that waits behind it may be of no use any more.
      yield* record.flight.review
    })
    const steady = Stream.timeout(body, UploadConfig.SILENT_MILLIS).pipe(Stream.tap(() => hear(record)))
    const receive = Effect.gen(function* () {
      if (isSettled()) return
      // It may have waited for a command that ended the upload.
      if (record.fold.state !== JobState.RUNNING) return yield* missing
      const connection = yield* connect(upload)
      const take = budget.within(
        size,
        Effect.flatMap(Gather(steady, size, wrong), (byte) =>
          Effect.uninterruptible(single ? store(upload, connection, byte) : keep(connection, byte))
        )
      )
      yield* single ? registry.alone([ref], take) : take
    })
    // Always in this order: the upload, the part, the object, and only then memory. Whoever holds memory waits for
    // nothing but its browser and the provider, so it can never stand in the way of what frees it.
    const isStored = () => isSettled() || (heldBy(upload)?.part.has(part) ?? false)
    const done = yield* record.flight.join(isStored, sending.run(`${id}/${part}`, receive))
    if (Option.isNone(done) && !isStored()) return yield* missing
    yield* hear(record)
  })

  const complete = Effect.fnUntraced(function* (upload: Upload, connection: Connection) {
    const { expect, partSize, ref, request } = upload
    const held = heldBy(upload)
    const range = Cut(request.size, partSize)
    const part = range.flatMap((_, index) => held?.part.get(index + 1) ?? [])
    if (part.length !== range.length) {
      return yield* reject(UploadReason.PART_MISSING, `${range.length - part.length} parts are missing.`)
    }
    if (part.reduce((total, { size }) => total + size, 0) !== request.size) {
      return yield* reject(UploadReason.SIZE_MISMATCH, "The parts do not add up to the size of the file.")
    }
    const empty = { byte: new Uint8Array(), header: headerOf(request) }
    const send = (attempt: Attempt<StateError | UploadRejected>) =>
      held
        ? object.completeUpload(connection, { ...ref, uploadId: held.uploadId, part, expect, attempt })
        : object.write(connection, { ...ref, ...empty, expect, attempt })
    // A browser that leaves now still gets its file.
    return yield* registry.alone([ref], place(upload, connection, send, hasPart, true))
  })

  /** Announces a command on an upload before it waits its turn, so that no slow request can hold it up. */
  const ending = <A, E>(uploadId: JobId, kind: Ending, command: Effect.Effect<A, E>) =>
    Effect.flatMap(registry.find(uploadId), (record) => (record ? record.flight.end(kind, command) : command))

  const finishUpload: Call<"UploadFinish"> = ({ uploadId }) => {
    const finish = registry.exclusive(
      uploadId,
      Effect.gen(function* () {
        const upload = yield* find(uploadId)
        const missing = new UploadNotFound({ uploadId })
        if (!upload) return yield* missing
        const { record, ref, request, single } = upload
        const created = { key: ref.key, name: DisplayName(ref.key) }
        const { state } = record.fold
        if (state === JobState.SUCCEEDED) return created
        if (record.fold.damaged || (state !== JobState.RUNNING && state !== JobState.FAILED)) return yield* missing
        yield* hear(record)
        const connection = yield* connect(upload)
        // Its bytes met a conflict when they came in, and they are gone.
        if (single && request.size > 0 && state === JobState.FAILED) return yield* conflictWith(connection, ref)
        const conflict = () =>
          Effect.andThen(registry.enter(record, JobState.FAILED, taken), conflictWith(connection, ref))
        yield* complete(upload, connection).pipe(
          Effect.flatMap((etag) => settle(upload, connection, etag)),
          // The browser asks its user and starts again under a new id. This one stays, so its parts can be removed.
          Effect.catchTags({ ObjectConflict: conflict, ObjectChanged: conflict }),
          Effect.tapErrorTag("UploadRejected", ({ detail, reason }) =>
            reason === UploadReason.UNCERTAIN ? registry.enter(record, JobState.FAILED, detail) : Effect.void
          )
        )
        return created
      }).pipe(
        // Parts still on their way are stored first. A browser that leaves now still gets its file.
        (effect) =>
          Effect.flatMap(registry.find(uploadId), (record) => (record ? record.flight.alone(effect) : effect)),
        Effect.uninterruptible
      )
    )
    return ending(uploadId, Ending.FINISH, finish)
  }

  const abortUpload: Call<"UploadAbort"> = ({ uploadId }) => {
    const abort = registry.exclusive(
      uploadId,
      Effect.gen(function* () {
        const upload = yield* find(uploadId)
        // A finished upload is an object like any other now.
        if (!upload || upload.record.fold.state === JobState.SUCCEEDED) return
        const { record } = upload
        yield* record.flight.alone(
          Effect.suspend(() =>
            record.fold.state === JobState.SUCCEEDED
              ? Effect.void
              : Effect.andThen(dropParts(upload), registry.drop(record))
          )
        )
      }).pipe(Effect.uninterruptible)
    )
    return ending(uploadId, Ending.DROP, abort)
  }

  /** Removes the parts at the provider. The upload can still be started again from its first part. */
  const dropParts = Effect.fnUntraced(function* (upload: Upload) {
    const held = heldBy(upload)
    if (!held) return
    const connection = yield* connect(upload)
    yield* object.abortUpload(connection, { ...upload.ref, uploadId: held.uploadId })
    const [item] = upload.record.fold.item
    if (item) item.upload = undefined
  })

  const isRunning = ({ fold }: JobRecord) => fold.state === JobState.RUNNING

  /**
   * Ends an upload whose browser is gone and removes its parts, which cost storage that no listing shows. Its record
   * stays, so that the user can choose the file again. What cannot be removed now is tried again by the next sweep.
   */
  const expire = (record: JobRecord) =>
    registry.exclusive(
      record.fold.jobId,
      record.flight.alone(
        Effect.gen(function* () {
          const upload = yield* find(record.fold.jobId)
          const now = yield* Clock.currentTimeMillis
          if (upload?.record !== record || now - (record.heard ?? now) < UploadConfig.IDLE_MILLIS) return
          if (isRunning(record)) yield* registry.enter(record, JobState.INTERRUPTED, UploadConfig.GONE)
          yield* dropParts(upload)
        })
      )
    )
  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    for (const record of yield* registry.all) {
      const { fold } = record
      if (fold.header?.kind !== JobKind.UPLOAD || fold.damaged) continue
      record.heard ??= now
      // Looked at first without waiting, so that a busy upload is never held up.
      if (now - record.heard < UploadConfig.IDLE_MILLIS) continue
      if (isRunning(record) || fold.item[0]?.upload) yield* Effect.ignore(expire(record))
    }
  })
  yield* Effect.sleep(UploadConfig.SWEEP_MILLIS).pipe(
    Effect.andThen(Effect.ignore(sweep)),
    Effect.forever,
    Watched(FaultSource.UPLOAD),
    Effect.forkScoped({ startImmediately: true })
  )

  const open: TransferUsecaseInterface["open"] = Effect.fnUntraced(function* (query, range) {
    const { bucket, key, mode, remote: remoteId } = query
    if (!IsAddressable(key)) return yield* new ObjectUnaddressable({ key })
    const connection = yield* remote.connect(remoteId)
    const head = yield* object.head(connection, { bucket, key })
    if (Option.isNone(head)) return yield* new ObjectNotFound({ key })
    const { header } = head.value
    // With a bound the object is as if it ended there, and everything below counts up to that end.
    const size = yield* BoundSize(query, DescribePreview({ remoteId, bucket, key }, head.value))
    const cut = size < head.value.size
    const wanted = ParseRange(range, size)
    if (!wanted) {
      const detail = `The range is outside the ${size} bytes of this object.`
      return yield* new ProviderError({ reason: ProviderReason.INVALID_RANGE, detail, status: 416 })
    }
    const asked = Option.getOrUndefined(wanted)
    const part = asked ? { range: asked } : {}
    // Asked for by version, so a range can never come from another object than the size and type.
    const {
      body,
      head: sent,
      length
    } = yield* query.bound === PreviewBound.NONE
      ? object
          .read(connection, { bucket, key, version: head.value, show: true, ...part })
          .pipe(Effect.flatMap((found) => SameMeaning(head.value, found)))
      : show(connection, { bucket, key, head: head.value, size, ...part })
    // The headers announce what HEAD said, so an answer about anything else would be cut short or joined wrongly.
    if (sent.size !== head.value.size || length !== (asked ? RangeSize(asked) : size)) {
      const detail = "The provider sent another range than it was asked for."
      return yield* new ProviderError({ reason: ProviderReason.PROTOCOL, detail, status: null })
    }
    const name = DisplayName(key)
    const inline = mode === ContentMode.INLINE ? InlineTypeOf(name, header.contentType) : undefined
    // What is only looked at, and a piece of a file, is no download.
    const isWhole = query.bound === PreviewBound.NONE && inline === undefined && length === sent.size
    return {
      contentType: inline ?? "application/octet-stream",
      disposition: Disposition(name, inline !== undefined),
      contentEncoding: Option.fromUndefinedOr(CompressionOf(header.contentEncoding)),
      // The start of an object is not the object. A client that has one must not join it with a piece of the other.
      etag: cut ? head.value.etag.replace(/"?$/, `-${size}"`) : head.value.etag,
      size,
      range: wanted,
      length,
      body: isWhole ? Stream.onEnd(body, CountFile(TrafficDirection.DOWNLOAD, length)) : body
    }
  })

  return TransferUsecase.of({ startUpload, describeUpload, receivePart, finishUpload, abortUpload, open })
})

export const TransferUsecaseFrom = (budget: Layer.Layer<ByteBudget>) =>
  Layer.effect(TransferUsecase, make).pipe(Layer.provide([JobRegistryLayer, budget]))

/** Shares its jobs and its byte budget with `JobUsecaseLayer`, because both name the same two layers. */
export const TransferUsecaseLayer = TransferUsecaseFrom(ByteBudgetLayer)
