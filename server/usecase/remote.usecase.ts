import { Context, DateTime, Effect, Equal, Layer, Option, Redacted, Semaphore } from "effect"

import { ProviderReason, RemoteReason } from "@/shared/config/error.config"
import { IsLoopback } from "@/shared/config/host.config"
import { JobState } from "@/shared/config/job.config"
import { RemoteState, RemoteWarning } from "@/shared/config/remote.config"
import { RemoteInvalid, type ProviderError } from "@/shared/dto/error.dto"
import type { BucketName } from "@/shared/dto/key.dto"
import type { Credential, Remote, RemoteDraft, RemoteId, RemoteSetting } from "@/shared/dto/remote.dto"

import type { Call } from "../entity/call.entity"
import type { Connection } from "../entity/connection.entity"
import type { Journal } from "../entity/job.entity"
import { ToMoment } from "../entity/moment.entity"
import { Count, UsageName } from "../entity/report.entity"
import { CacheRepository } from "../repository/cache.repository"
import { JobRepository } from "../repository/job.repository"
import { ObjectRepository } from "../repository/object.repository"
import { RemoteRecord, RemoteRepository } from "../repository/remote.repository"
import { IsBlockedEndpoint, IsSameAddress } from "./address.usecase"
import { RemoteOf } from "./journal.usecase"

export interface RemoteUsecaseInterface {
  readonly list: Call<"RemoteList">
  readonly save: Call<"RemoteSave">
  readonly connect: Call<"RemoteConnect">
  readonly remove: Call<"RemoteRemove">
  readonly probe: Call<"RemoteProbe">
  readonly recall: Call<"BucketRecall">
  readonly bucket: Call<"BucketList">
}

export class RemoteUsecase extends Context.Service<RemoteUsecase, RemoteUsecaseInterface>()("find3r/RemoteUsecase") {}

const invalid = (reason: RemoteReason, detail: string) => new RemoteInvalid({ reason, detail })

/** Turns this answer of the provider into one about the names of buckets. */
const refuse =
  (reason: ProviderReason, detail: string) =>
  <A>(asked: Effect.Effect<A, ProviderError | RemoteInvalid>) =>
    Effect.mapError(asked, (error) =>
      error._tag === "ProviderError" && error.reason === reason ? invalid(RemoteReason.BUCKET, detail) : error
    )

const isExposed = ({ endpoint }: RemoteSetting) => {
  const { hostname, protocol } = new URL(endpoint)
  return protocol === "http:" && !IsLoopback(hostname)
}
const warningOf = (setting: RemoteSetting) => (isExposed(setting) ? [RemoteWarning.PLAIN_HTTP] : [])

const toRemote = RemoteRecord.$match({
  Ready: ({ hasSecret, setting }): Remote => ({
    state: RemoteState.READY,
    id: setting.id,
    setting,
    hasSecret,
    warning: warningOf(setting)
  }),
  Broken: ({ detail, remoteId }): Remote => ({ state: RemoteState.BROKEN, id: remoteId, detail })
})

const isSameBucket = (left: RemoteSetting, right: RemoteSetting) =>
  left.bucket.length === right.bucket.length && left.bucket.every((name, at) => name === right.bucket[at])

const printable = (value: Redacted.Redacted<string> | undefined) =>
  value === undefined || /^[\x21-\x7e]+$/.test(Redacted.value(value))

/** Two parts of a credential travel in headers, and white space from a paste makes any part wrong. */
const isUsable = ({ accessKeyId, secretAccessKey, sessionToken }: Credential) =>
  [accessKeyId, secretAccessKey, sessionToken].every(printable)

const checked = Effect.fnUntraced(function* ({ credential, setting }: RemoteDraft) {
  const name = setting.name.trim()
  if (name === "") return yield* invalid(RemoteReason.NAME, "Enter a name.")
  if (/[{}]/.test(setting.endpoint)) {
    return yield* invalid(RemoteReason.ENDPOINT, "Replace the part in braces with your own value.")
  }
  if (IsBlockedEndpoint(setting.endpoint)) {
    return yield* invalid(RemoteReason.ENDPOINT_BLOCKED, "Link-local and cloud metadata addresses are not allowed.")
  }
  if (credential && !isUsable(credential)) {
    return yield* invalid(RemoteReason.CREDENTIAL, "A credential has only printable ASCII characters and no spaces.")
  }
  return { ...setting, name }
})

const finished: ReadonlySet<JobState> = new Set([JobState.SUCCEEDED, JobState.FAILED, JobState.CANCELED])

/**
 * Started and not finished. Nothing else holds a remote, because every job is bound to the addresses it was planned
 * for: a plan or a failed job whose remote moved is refused.
 */
const isUsing = ({ damaged, entry }: Journal, remoteId: RemoteId) => {
  const [header] = entry
  if (damaged || header?._tag !== "Header" || !RemoteOf(header.request).includes(remoteId)) return false
  // Its user has let go of it, and what it still reserves goes by names alone.
  if (entry.some((item) => item._tag === "Dismissed")) return false
  const last = entry.findLast((item) => item._tag === "State")
  return entry.some((item) => item._tag === "Started") && !(last?._tag === "State" && finished.has(last.state))
}

export const RemoteUsecaseLayer = Layer.effect(
  RemoteUsecase,
  Effect.gen(function* () {
    const remote = yield* RemoteRepository
    const object = yield* ObjectRepository
    const job = yield* JobRepository
    const kept = yield* CacheRepository
    const zone = yield* DateTime.CurrentTimeZone
    /** Makes each check and the write it allows one step. */
    const gate = yield* Semaphore.make(1)

    const stored = (remoteId: RemoteId) =>
      remote.find(remoteId).pipe(
        Effect.asSome,
        Effect.catchTag("RemoteNotFound", () => Effect.succeedNone)
      )

    /** What is kept for a remote is kept for this. A remote that cannot be read has none in use. */
    const scopeOf = (remoteId: RemoteId) =>
      Effect.map(Effect.option(remote.connect(remoteId)), (found) => Option.getOrUndefined(found)?.scope)

    const refuseInUse = Effect.fnUntraced(function* (remoteId: RemoteId) {
      for (const jobId of yield* job.list) {
        const journal = yield* job.read(jobId).pipe(
          Effect.asSome,
          Effect.catchTag("JobNotFound", () => Effect.succeedNone)
        )
        if (Option.exists(journal, (found) => isUsing(found, remoteId))) {
          return yield* invalid(RemoteReason.IN_USE, "An unfinished job uses this remote. Finish or dismiss it first.")
        }
      }
    })

    const secretRequired = invalid(RemoteReason.SECRET_REQUIRED, "Enter the credential for this address.")

    /** The stored credential, for a draft that brings none and keeps the address. */
    const reuse = Effect.fnUntraced(function* (setting: RemoteSetting) {
      const old = yield* stored(setting.id)
      if (Option.isNone(old)) return yield* secretRequired
      if (old.value._tag === "Broken") return yield* invalid(RemoteReason.BROKEN, old.value.detail)
      if (!old.value.hasSecret) return yield* secretRequired
      const found = yield* Effect.catchTag(remote.connect(setting.id), "RemoteNotFound", () =>
        Effect.fail(secretRequired)
      )
      // Compared with the connection itself, because the remote may have been edited since the look above.
      return IsSameAddress(found, setting) ? found : yield* secretRequired
    })

    /**
     * Whether the user will see files with this. One named bucket is tried by listing it, and without a name the list of
     * buckets has to come. A key for certain buckets only is common, so its refusal asks for their names.
     */
    const reach = Effect.fnUntraced(function* (connection: Connection, pinned: BucketName | undefined) {
      if (pinned === undefined) {
        return yield* object
          .bucket(connection)
          .pipe(refuse(ProviderReason.ACCESS_DENIED, "This key may not list your buckets. Enter their names."))
      }
      return yield* object
        .browse(connection, pinned)
        .pipe(
          refuse(ProviderReason.NO_SUCH_BUCKET, `There is no bucket named “${pinned}”.`),
          refuse(
            ProviderReason.ACCESS_DENIED,
            `This key may not list the files in “${pinned}”. Check the name and what the key may do.`
          )
        )
    })

    const toCatalog = (bucket: ReadonlyArray<{ readonly name: BucketName; readonly epoch: number | null }>) =>
      Effect.forEach(
        bucket,
        Effect.fnUntraced(function* ({ epoch, name }) {
          return { name, created: epoch === null ? null : yield* ToMoment(epoch) }
        })
      ).pipe(
        Effect.provideService(DateTime.CurrentTimeZone, zone),
        Effect.map((all) => ({ bucket: all, pinned: false }))
      )

    /** Answers for the setting that the remote has when it answers. Another window may save it meanwhile. */
    const steady = <A, E>(
      name: string,
      read: (connection: Connection, pinned: ReadonlyArray<BucketName>) => Effect.Effect<A, E>
    ) => {
      type Answer = (remoteId: RemoteId) => Effect.Effect<A, E | Effect.Error<ReturnType<typeof remote.connect>>>
      const answer: Answer = Effect.fn(name)(function* (remoteId) {
        const connection = yield* remote.connect(remoteId)
        const record = yield* remote.find(remoteId)
        const found = yield* Effect.result(read(connection, record._tag === "Ready" ? record.setting.bucket : []))
        const { endpoint, scope } = yield* remote.connect(remoteId)
        const isSame = endpoint === connection.endpoint && scope === connection.scope
        // Pinned buckets may be saved without another scope.
        if (!isSame || !Equal.equals(record, yield* remote.find(remoteId))) return yield* answer(remoteId)
        return yield* Effect.fromResult(found)
      })
      return answer
    }

    const recall = steady("RemoteUsecase.recall", (connection, pinned) =>
      Effect.gen(function* () {
        // Pinned ones are known without the provider, and an older copy is not what the user asked to see.
        if (pinned.length > 0) return null
        const copy = yield* kept.bucket.read(connection, [])
        return Option.isSome(copy) ? yield* toCatalog(copy.value.bucket) : null
      })
    )

    const bucketOf = steady("RemoteUsecase.bucket", (connection, pinned) =>
      Effect.gen(function* () {
        if (pinned.length > 0) return { bucket: pinned.map((name) => ({ name, created: null })), pinned: true }
        const found = yield* object.bucket(connection)
        const bucket = found
          // Garage answers in another order each time. Bucket names are ASCII, so this is their natural order.
          .toSorted((left, right) => (left.name < right.name ? -1 : 1))
          .map(({ createdEpoch, name }) => ({ name, epoch: Option.getOrNull(createdEpoch) }))
        yield* kept.bucket.save(connection, [], { bucket })
        return yield* toCatalog(bucket)
      })
    )

    // A crash may have come between the end of a remote and that of its copies.
    yield* Effect.ignore(
      Effect.flatMap(remote.list, (record) =>
        kept.retain(record.map((one) => (one._tag === "Ready" ? one.setting.id : one.remoteId)))
      )
    )

    /** `tried` is the stored credential that the provider accepted. Nothing is saved when it is another one by now. */
    const store = Effect.fnUntraced(function* (draft: RemoteDraft, tried?: Connection) {
      const setting = yield* checked(draft)
      return yield* gate.withPermit(
        Effect.gen(function* () {
          const reused = draft.credential ? undefined : yield* reuse(setting)
          if (tried && reused && reused.scope !== tried.scope) return Option.none()
          const old = yield* stored(setting.id)
          const moved = Option.exists(
            old,
            (record) => record._tag === "Ready" && !IsSameAddress(record.setting, setting)
          )
          // A resumed move would otherwise delete from a server that never received the copies.
          if (moved) yield* refuseInUse(setting.id)
          const scope = yield* scopeOf(setting.id)
          const saved = toRemote(yield* remote.save(setting, draft.credential))
          // Another credential may not see what the old one saw.
          if (draft.credential) yield* kept.clear(setting.id, scope)
          return Option.some(saved)
        })
      )
    })

    /** `again` when the key was replaced after the provider had accepted the one before. */
    const attempt: (draft: RemoteDraft, again: boolean) => ReturnType<Call<"RemoteConnect">> = Effect.fn(
      "RemoteUsecase.connect"
    )(function* (draft, again) {
      const setting = yield* checked(draft)
      const { addressing, endpoint, id: remoteId, provider, region } = setting
      const connection: Connection = draft.credential
        ? { remoteId, provider, endpoint, region, addressing, credential: draft.credential }
        : yield* reuse(setting)
      // A new name needs no provider, so it can be given without a network.
      const old = draft.credential ? Option.none() : yield* stored(remoteId)
      const known = !again && Option.exists(old, (one) => one._tag === "Ready" && isSameBucket(one.setting, setting))
      // Outside the gate, because a slow provider must not hold up another remote.
      if (!known) {
        const count = (outcome: string) => Count(UsageName.REMOTE, { provider, outcome })
        yield* reach(connection, setting.bucket[0]).pipe(
          Effect.tap(() => count("ok")),
          Effect.tapError(({ reason }) => count(reason))
        )
      }
      const saved = yield* store(draft, known ? undefined : connection)
      // Another window replaced the key meanwhile, so the new one is tried.
      return Option.isSome(saved) ? saved.value : yield* attempt(draft, true)
    })

    return RemoteUsecase.of({
      list: () => Effect.map(remote.list, (record) => record.map((item) => toRemote(item))),
      save: Effect.fn("RemoteUsecase.save")((draft) =>
        Effect.flatMap(store(draft), (saved) => Effect.orDie(Effect.fromOption(saved)))
      ),
      connect: (draft) => attempt(draft, false),
      remove: Effect.fn("RemoteUsecase.remove")(function* ({ remoteId }) {
        yield* gate.withPermit(
          Effect.gen(function* () {
            yield* refuseInUse(remoteId)
            const scope = yield* scopeOf(remoteId)
            yield* remote.remove(remoteId)
            yield* kept.clear(remoteId, scope)
          })
        )
      }),
      probe: Effect.fn("RemoteUsecase.probe")(function* ({ bucket, remoteId }) {
        return yield* object.probe(yield* remote.connect(remoteId), bucket)
      }),
      recall: ({ remoteId }) => recall(remoteId),
      bucket: ({ remoteId }) => bucketOf(remoteId)
    })
  })
)
