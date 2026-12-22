import { Clock, Context, DateTime, Effect, Layer, Option, Schema } from "effect"
import { SecureRandom } from "effect/crypto"

import { JobReason } from "@/shared/config/error.config"
import { JobKind, JobState } from "@/shared/config/job.config"
import { GuardState } from "@/shared/config/remote.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import {
  JobRejected,
  ObjectConflict,
  ObjectNotFound,
  ObjectUnaddressable,
  type StateError
} from "@/shared/dto/error.dto"
import { JobId } from "@/shared/dto/job.dto"
import { DisplayName, EncodeKey, IsAddressable, KeyPrefix, ObjectKey } from "@/shared/dto/key.dto"
import type { ObjectRef } from "@/shared/dto/object.dto"

import type { Call } from "../entity/call.entity"
import { KeyIdentity } from "../entity/connection.entity"
import { JournalEntry, Place } from "../entity/job.entity"
import { ToMoment } from "../entity/moment.entity"
import { Expectation, ObjectRepository, type Attempt } from "../repository/object.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { ListingUsecase } from "./listing.usecase"
import { JobRegistry, JobRegistryLayer } from "./registry.usecase"
import { OnRecord, Steady } from "./step.usecase"

export interface ObjectUsecaseInterface {
  readonly stat: Call<"ObjectStat">
  readonly createFolder: Call<"FolderCreate">
}

export class ObjectUsecase extends Context.Service<ObjectUsecase, ObjectUsecaseInterface>()("find3r/ObjectUsecase") {}

/** The record of one new folder. It is dismissed from the start, because it is no job of the user. */
const folderEntry = (jobId: JobId, ref: ObjectRef) =>
  Effect.map(Clock.currentTimeMillis, (epoch) => [
    JournalEntry.cases.Header.make({
      jobId,
      kind: JobKind.COPY,
      request: { _tag: "Folder", ref },
      label: DisplayName(ref.key),
      target: null,
      notice: [],
      epoch
    }),
    JournalEntry.cases.Item.make({
      item: 0,
      source: null,
      target: Place.cases.Remote.make({ ref }),
      size: 0,
      etag: null,
      modifiedEpoch: epoch,
      marker: true,
      existing: null
    }),
    JournalEntry.cases.Sealed.make({ count: 1, size: 0 }),
    JournalEntry.cases.Started.make({ conflict: ConflictPolicy.ASK, epoch }),
    JournalEntry.cases.State.make({ state: JobState.RUNNING, detail: null, epoch }),
    JournalEntry.cases.Dismissed.make({})
  ])

const make = Effect.gen(function* () {
  const remote = yield* RemoteRepository
  const object = yield* ObjectRepository
  const listing = yield* ListingUsecase
  const registry = yield* JobRegistry
  const random = yield* SecureRandom.SecureRandom
  const zone = yield* DateTime.CurrentTimeZone

  const stat: Call<"ObjectStat"> = Effect.fnUntraced(function* (ref) {
    const { bucket, key, remoteId } = ref
    if (!IsAddressable(key)) return yield* new ObjectUnaddressable({ key })
    const connection = yield* remote.connect(remoteId)
    const name = DisplayName(key)
    if (key.endsWith("/")) {
      // A folder's own marker sorts before everything in it.
      const page = yield* object.page(connection, { bucket, prefix: KeyPrefix.make(key), delimiter: true })
      if (page.object.length + page.folder.length === 0) return yield* new ObjectNotFound({ key })
      const identity = KeyIdentity(connection)
      const [first] = page.object
      const marker = first !== undefined && identity(first.key) === identity(key)
      return { _tag: "Folder" as const, ref, name, marker }
    }
    const head = yield* object.head(connection, { bucket, key })
    if (Option.isNone(head)) return yield* new ObjectNotFound({ key })
    const { etag, header, modifiedEpoch, size, storageClass } = head.value
    const guard = yield* object.guard(connection, bucket)
    return {
      _tag: "Object" as const,
      ref,
      name,
      size,
      modified: yield* Effect.provideService(ToMoment(modifiedEpoch), DateTime.CurrentTimeZone, zone),
      etag,
      contentType: header.contentType ?? "application/octet-stream",
      storageClass: Option.getOrNull(storageClass),
      metadata: header.metadata,
      race: Object.values(guard).some((state) => state !== GuardState.PROVEN)
    }
  })

  const createFolder: Call<"FolderCreate"> = Effect.fnUntraced(function* ({ location, name }) {
    const { bucket, prefix, remoteId } = location
    const decoded = Schema.decodeOption(ObjectKey)(`${prefix}${EncodeKey(name)}/`)
    if (Option.isNone(decoded)) {
      return yield* new JobRejected({ reason: JobReason.KEY_TOO_LONG, detail: "The name is too long." })
    }
    const key = decoded.value
    if (!IsAddressable(key)) return yield* new ObjectUnaddressable({ key })
    const connection = yield* remote.connect(remoteId)
    const ref = { remoteId, bucket, key }
    const file = ObjectKey.make(key.slice(0, -1))
    const free = Effect.flatMap(registry.reserved([ref]), (busy) =>
      busy === undefined ? Effect.void : new JobRejected({ reason: JobReason.RESERVED, detail: busy })
    )
    const check = Effect.gen(function* () {
      yield* free
      if (Option.isSome(yield* object.head(connection, { bucket, key: file }))) {
        return yield* new ObjectConflict({ key: file })
      }
      // A folder may exist through its content alone.
      const page = yield* object.page(connection, { bucket, prefix: KeyPrefix.make(key), delimiter: true })
      if (page.object.length + page.folder.length > 0) return yield* new ObjectConflict({ key })
    })

    const write = Effect.gen(function* () {
      const jobId = JobId.make(yield* random.uuidV4())
      const record = yield* registry.create(jobId, yield* folderEntry(jobId, ref))
      yield* Effect.gen(function* () {
        const [item] = record.fold.item
        if (!item) return yield* Effect.die("The record of the folder is empty.")
        // Only a request that was sent can have made the marker. A failed look before it proves nothing.
        const attempt: Attempt<StateError> = (request) =>
          OnRecord(item, (line) => registry.write(record, [line]), request)
        const marker = { byte: new Uint8Array(), header: { metadata: {} }, expect: Expectation.Absent() }
        yield* object.write(connection, { bucket, key, ...marker, attempt }).pipe(
          Effect.catchTag("ObjectChanged", () => new ObjectConflict({ key })),
          Steady,
          Effect.catch((error) =>
            // After a lost answer the marker is ours, and an empty one is the same whoever wrote it.
            Effect.flatMap(
              item.attempted ? Steady(object.head(connection, { bucket, key })) : Effect.succeedNone,
              (found) =>
                Option.isSome(found) && found.value.size === 0
                  ? registry.write(record, [JournalEntry.cases.Answered.make({ item: 0, target: ref })])
                  : Effect.fail(error)
            )
          )
        )
        // It goes at once, unless a request without an answer still reserves the name.
      }).pipe(Effect.ensuring(Effect.ignore(registry.drop(record))))
    })
    // Refused at once here, since the request without an answer may hold the turn for minutes.
    yield* free
    yield* registry.alone(
      [ref],
      Effect.andThen(
        check,
        // The listing must hear of the folder even when the client has gone.
        Effect.uninterruptible(Effect.andThen(write, listing.invalidate(location)))
      )
    )
    return { key, name }
  })

  return ObjectUsecase.of({ stat, createFolder })
})

/** Shares its jobs with `JobUsecaseLayer`, so that a folder and a job never write one object at a time. */
export const ObjectUsecaseLayer = Layer.effect(ObjectUsecase, make).pipe(Layer.provide(JobRegistryLayer))
