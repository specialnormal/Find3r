import { Clock, DateTime, Effect, Option, Queue, Schema, Stream } from "effect"

import { JobReason, ProviderReason, StateReason } from "@/shared/config/error.config"
import { JobKind, JobLimit, JobNotice, JobState } from "@/shared/config/job.config"
import { GuardState } from "@/shared/config/remote.config"
import {
  JobRejected,
  ObjectNotFound,
  ObjectUnaddressable,
  ProviderError,
  StateError,
  RemoteNotFound,
  type ManifestExpired,
  type RemoteInvalid
} from "@/shared/dto/error.dto"
import { PlanEvent, type JobConflict, type JobId, type JobPlan, type JobSource } from "@/shared/dto/job.dto"
import {
  DisplayKey,
  DisplayName,
  EncodeKey,
  IsAddressable,
  KeyPrefix,
  NormalKey,
  ObjectKey,
  ParentPrefix,
  type BucketName
} from "@/shared/dto/key.dto"
import type { Location } from "@/shared/dto/object.dto"
import { BasePath } from "@/shared/dto/path.dto"
import type { Guard, RemoteId } from "@/shared/dto/remote.dto"

import type { Call } from "../entity/call.entity"
import { IsCloudflare, KeyIdentity, type Connection } from "../entity/connection.entity"
import { DiskReason, type DiskError, type DiskFile } from "../entity/disk.entity"
import { JournalEntry, Place } from "../entity/job.entity"
import { ToMoment } from "../entity/moment.entity"
import { IsVersion, type ObjectEntry, type Version } from "../entity/object.entity"
import { ObjectRepository } from "../repository/object.repository"
import { PathRepository } from "../repository/path.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { PlaceName, RemoteOf, type HeaderEntry, type ItemEntry, type JobFold } from "./journal.usecase"
import { ListingUsecase } from "./listing.usecase"
import { AlternateName } from "./media.usecase"
import { JobRegistry } from "./registry.usecase"
import { Steady } from "./step.usecase"

const PlanConfig = {
  /** Up to this many keys are asked for one by one. More are found by paging, which costs fewer requests. */
  HEAD: 100,
  HEAD_CONCURRENCY: 8,
  /** Items between two progress reports, and between two turns of the event loop. */
  STEP: 1_000,
  /** Rounds of renaming files whose names this disk cannot tell apart. */
  ALTERNATE: 100
} as const

type PlanFailure =
  | RemoteNotFound
  | RemoteInvalid
  | ProviderError
  | StateError
  | ObjectNotFound
  | ObjectUnaddressable
  | ManifestExpired
  | JobRejected

/** An item before it has a number. */
type Draft = Omit<ItemEntry, "_tag" | "item">

/** Something the user chose, with everything in it. */
interface Root {
  /** Ends in `/` for a folder. */
  readonly key: string
  readonly entry: ReadonlyArray<ObjectEntry>
}

interface Manifest {
  readonly kind: JobKind
  /** The names of what the user chose, without what is not there. */
  readonly root: ReadonlyArray<string>
  readonly target: string | null
  readonly notice: ReadonlySet<JobNotice>
  readonly draft: ReadonlyArray<Draft>
}

/**
 * The servers of one plan, looked up once before its first request. Everything planned was read through these very
 * connections, and their addresses are what the plan is bound to.
 */
type Server = (remoteId: RemoteId) => Effect.Effect<Connection, RemoteNotFound>

/** Told about every item found, so that a long enumeration shows progress and lets others run. */
type Progress = (size: number) => Effect.Effect<void>

/** Whether two requests ask for the same thing, so that a repeated call is recognized. */
export const SameRequest = Schema.toEquivalence(JournalEntry.cases.Header.fields.request)

const reject = (reason: JobReason, detail: string) => new JobRejected({ reason, detail })
const isMarker = ({ key, size }: Pick<ObjectEntry, "key" | "size">) => size === 0 && key.endsWith("/")
const labelOf = (name: ReadonlyArray<string>) => (name.length === 1 ? (name[0] ?? "") : `${name.length} items`)

const nameRoot = (root: ReadonlyArray<Root>) => root.map(({ key }) => DisplayName(key))

/** The longest start that all texts share. */
export const CommonPrefix = (text: ReadonlyArray<string>): string => {
  let common = text[0] ?? ""
  for (const one of text) while (!one.startsWith(common)) common = common.slice(0, -1)
  // Half of an escaped byte is not a key.
  return common.replace(/%[0-9A-F]?$/, "")
}

/** What stands after a folder in the key of something in it. Two spellings differ in length, but not in slashes. */
const restOf = (start: string, key: string) =>
  start.endsWith("/")
    ? key
        .split("/")
        .slice(start.split("/").length - 1)
        .join("/")
    : ""

const toPlanFailure = ({ detail, reason }: DiskError) =>
  reason === DiskReason.UNSAFE
    ? reject(JobReason.UNSAFE_PATH, detail)
    : new StateError({ reason: StateReason.READ, detail })

/** Turns a request into a frozen manifest. Nothing here changes an object or a file. */
export const MakePlanner = Effect.gen(function* () {
  const remote = yield* RemoteRepository
  const object = yield* ObjectRepository
  const path = yield* PathRepository
  const listing = yield* ListingUsecase
  const registry = yield* JobRegistry
  const zone = yield* DateTime.CurrentTimeZone

  /** The current versions of these keys, by `KeyIdentity`. Absent ones are left out. */
  const lookup = Effect.fnUntraced(function* (
    connection: Connection,
    bucket: BucketName,
    key: ReadonlyArray<ObjectKey>
  ) {
    const identity = KeyIdentity(connection)
    const found = new Map<string, ObjectEntry>()
    if (key.length <= PlanConfig.HEAD) {
      yield* Effect.forEach(
        key,
        Effect.fnUntraced(function* (one) {
          const head = yield* Steady(object.head(connection, { bucket, key: one }))
          if (Option.isSome(head)) found.set(identity(one), head.value)
        }),
        { concurrency: PlanConfig.HEAD_CONCURRENCY, discard: true }
      )
      return found
    }
    const wanted = new Set(key.map(identity))
    const parent = new Set(key.map((one) => identity(ParentPrefix(one))))
    const [only] = parent
    const together = parent.size === 1 && only !== undefined
    const common = CommonPrefix(Array.from(wanted))
    // Within a name, the start of one spelling need not be the start of another.
    const start = IsCloudflare(connection) ? common.slice(0, common.lastIndexOf("/") + 1) : common
    const prefix = KeyPrefix.make(together ? only : start)
    let cursor: string | undefined
    do {
      const page = yield* Steady(
        object.page(connection, { bucket, prefix, delimiter: together, ...(cursor === undefined ? {} : { cursor }) })
      )
      for (const one of page.object) {
        const name = identity(one.key)
        if (wanted.has(name)) found.set(name, one)
      }
      cursor = Option.getOrUndefined(page.cursor)
    } while (cursor !== undefined && found.size < wanted.size)
    return found
  })

  /** Reads the chosen items from the provider. A listing is never asked, because it may be cut short or stale. */
  const gather = Effect.fnUntraced(function* (
    connection: Connection,
    { bucket, selection }: Pick<JobSource, "bucket" | "selection">,
    notice: Set<JobNotice>,
    progress: Progress
  ) {
    const picked = selection._tag === "Pick"
    const identity = KeyIdentity(connection)
    const chosen = new Map((yield* listing.expand(selection)).map((key) => [identity(key), key])).values().toArray()
    const folder = new Set(chosen.filter((key) => key.endsWith("/")).map(identity))
    const covered = (key: string) => {
      for (let parent: string = ParentPrefix(identity(key)); parent !== ""; parent = ParentPrefix(parent)) {
        if (folder.has(parent)) return true
      }
      return false
    }
    const usable: ObjectKey[] = []
    for (const key of chosen) {
      if (!IsAddressable(key)) {
        if (picked) return yield* new ObjectUnaddressable({ key })
        notice.add(JobNotice.UNADDRESSABLE)
      } else if (!covered(key)) usable.push(key)
    }

    const single = usable.filter((key) => !key.endsWith("/"))
    const version = yield* lookup(connection, bucket, single)
    const root: Root[] = []
    for (const key of usable) {
      const entry: ObjectEntry[] = []
      if (!key.endsWith("/")) {
        const found = version.get(identity(key))
        if (found) {
          entry.push(found)
          yield* progress(found.size)
        } else if (picked) return yield* new ObjectNotFound({ key })
        // Select All may cover an object that has gone since. The confirmation shows the count without it.
        else continue
      } else {
        const own = identity(key)
        let seen = 0
        yield* Stream.runForEach(object.enumerate(connection, { bucket, prefix: KeyPrefix.make(key) }), (one) => {
          // A folder that is deleted or moved must never take along what lies elsewhere.
          if (!one.key.startsWith(key) && !identity(one.key).startsWith(own)) {
            const detail = `The provider listed ${DisplayKey(one.key)} inside ${DisplayKey(key)}.`
            return Effect.fail(new ProviderError({ reason: ProviderReason.PROTOCOL, detail, status: null }))
          }
          seen++
          if (IsAddressable(one.key)) entry.push(one)
          else notice.add(JobNotice.UNADDRESSABLE)
          return progress(one.size)
        })
        if (seen === 0 && picked) return yield* new ObjectNotFound({ key })
      }
      if (entry.length > 0) root.push({ key, entry })
    }
    if (root.length === 0) return yield* reject(JobReason.EMPTY, "There is nothing to do.")
    return root
  })

  const toKey = Effect.fnUntraced(function* (text: string) {
    const key = Schema.decodeOption(ObjectKey)(text)
    if (Option.isSome(key)) return key.value
    return yield* reject(JobReason.KEY_TOO_LONG, `The new name of ${DisplayName(text)} would be too long.`)
  })

  const occupied = (found: Version | undefined, marker: boolean): Draft["existing"] =>
    // Two folders of one name become one, so an existing marker is not a conflict.
    !found || (marker && found.size === 0)
      ? null
      : { etag: found.etag, size: found.size, modifiedEpoch: found.modifiedEpoch }

  const unproven = (guard: Guard, name: ReadonlyArray<keyof Guard>) =>
    name.some((one) => guard[one] !== GuardState.PROVEN)

  /** Says why, because two spellings of one name look the same on the screen. */
  const twice = (key: ObjectKey, other: ObjectKey | undefined) =>
    reject(
      JobReason.DUPLICATE_TARGET,
      `Two items would become ${DisplayKey(key)}.${other === undefined || other === key ? "" : " Their names differ only in how an accent is stored, which this provider takes for one name. Rename one of them first."}`
    )

  /** Whether both ends reach one bucket, so that equal keys would be one object. */
  const samePlace = Effect.fnUntraced(function* (
    from: Connection,
    source: BucketName,
    to: Connection,
    target: BucketName,
    root: ReadonlyArray<Root>
  ) {
    const entry = root.flatMap((one) => one.entry.slice(0, 2))
    const sample = entry.find((one) => !isMarker(one)) ?? entry[0]
    if (!sample) return false
    const { key } = sample
    if (object.locate(from, { bucket: source, key }) === object.locate(to, { bucket: target, key })) return true
    if (from.remoteId === to.remoteId) return false
    // Two names of one server show the same object at the same key.
    const twin = yield* Steady(object.head(to, { bucket: target, key }))
    return Option.isSome(twin) && IsVersion(sample, twin.value)
  })

  /** Copy, move and rename: `rename` maps what the user chose to its new key. */
  const relocate = Effect.fnUntraced(function* (
    source: JobSource,
    target: Pick<Location, "remoteId" | "bucket">,
    rename: (root: string) => string,
    moves: boolean,
    server: Server,
    notice: Set<JobNotice>,
    progress: Progress
  ) {
    const [from, to] = [yield* server(source.remoteId), yield* server(target.remoteId)]
    const root = yield* gather(from, source, notice, progress)
    /** What makes a destination one object. When both ends are one place, it is the same for the source. */
    const identity = KeyIdentity(to)
    const same = yield* samePlace(from, source.bucket, to, target.bucket, root)

    const inside = source.remoteId === target.remoteId
    if (!inside) notice.add(JobNotice.METADATA_LOSS)
    const removed: ReadonlyArray<keyof Guard> = moves ? ["deleteIfMatch"] : []
    if (
      // A copy inside one remote carries a condition for its source only. Its destination is just looked at.
      inside ||
      unproven(yield* object.guard(to, target.bucket), ["putIfNoneMatch"]) ||
      unproven(yield* object.guard(from, source.bucket), removed)
    ) {
      notice.add(JobNotice.RACE)
    }

    const own = new Set(root.flatMap(({ entry }) => entry.map(({ key }) => identity(key))))
    const taken = new Map<string, ObjectKey>()
    const pair: Array<{ readonly entry: ObjectEntry; readonly key: ObjectKey }> = []
    /** Destinations looked up together: all single objects, then each folder by itself. */
    const group = new Map<string, ObjectKey[]>()
    for (const { entry, key: start } of root) {
      const next = rename(start)
      const [before, after] = [identity(start), identity(next)]
      if (same && start.endsWith("/") && after !== before && after.startsWith(before)) {
        return yield* reject(JobReason.SELF_NESTING, `${DisplayName(start)} cannot go into itself.`)
      }
      for (const one of entry) {
        const key = yield* toKey(`${next}${restOf(start, one.key)}`)
        const name = identity(key)
        if (same && name === identity(one.key)) {
          return yield* reject(JobReason.SAME_OBJECT, `${DisplayName(start)} is already there.`)
        }
        if (taken.has(name) || (same && own.has(name))) return yield* twice(key, taken.get(name))
        taken.set(name, key)
        pair.push({ entry: one, key })
        const slot = start.endsWith("/") ? start : ""
        const list = group.get(slot)
        if (list) list.push(key)
        else group.set(slot, [key])
        if (pair.length % PlanConfig.STEP === 0) yield* Effect.yieldNow
      }
    }

    const existing = new Map<string, ObjectEntry>()
    for (const key of group.values()) {
      for (const [one, found] of yield* lookup(to, target.bucket, key)) existing.set(one, found)
    }
    // Replace has no condition a provider could check.
    if (existing.size > 0) notice.add(JobNotice.RACE)
    return {
      root,
      draft: yield* Effect.forEach(pair, ({ entry, key }) => {
        const found = existing.get(identity(key))
        if (
          !inside &&
          found &&
          NormalKey(key) === NormalKey(entry.key) &&
          IsVersion(entry, found) &&
          !isMarker(entry)
        ) {
          return reject(JobReason.SAME_OBJECT, `${DisplayKey(key)} looks like the same object on both remotes.`)
        }
        return Effect.succeed<Draft>({
          source: Place.cases.Remote.make({
            ref: { remoteId: source.remoteId, bucket: source.bucket, key: entry.key }
          }),
          target: Place.cases.Remote.make({ ref: { remoteId: target.remoteId, bucket: target.bucket, key } }),
          size: entry.size,
          etag: entry.etag,
          modifiedEpoch: entry.modifiedEpoch,
          marker: isMarker(entry),
          existing: occupied(found, isMarker(entry))
        })
      })
    }
  })

  const nameOf = (key: string) => key.slice(ParentPrefix(key).length)
  const readable = ({ bucket, prefix }: Location) => `${bucket}/${DisplayKey(prefix)}`

  const planJob = Effect.fnUntraced(function* (
    request: Parameters<Call<"JobPlan">>[0]["request"],
    server: Server,
    progress: Progress
  ): Effect.fn.Return<Manifest, PlanFailure> {
    const notice = new Set<JobNotice>()
    if (request._tag === "Delete") {
      const { source } = request
      const connection = yield* server(source.remoteId)
      const root = yield* gather(connection, source, notice, progress)
      notice.add(JobNotice.VERSION_KEPT)
      if (unproven(yield* object.guard(connection, source.bucket), ["deleteIfMatch"])) notice.add(JobNotice.RACE)
      const draft = root.flatMap(({ entry }) =>
        entry.map((one): Draft => ({
          source: Place.cases.Remote.make({ ref: { remoteId: source.remoteId, bucket: source.bucket, key: one.key } }),
          target: null,
          size: one.size,
          etag: one.etag,
          modifiedEpoch: one.modifiedEpoch,
          marker: isMarker(one),
          existing: null
        }))
      )
      return {
        kind: JobKind.DELETE,
        root: nameRoot(root),
        target: null,
        notice,
        draft
      }
    }
    if (request._tag === "Rename") {
      const {
        name,
        source: { bucket, key, remoteId }
      } = request
      const next = `${ParentPrefix(key)}${EncodeKey(name)}${key.endsWith("/") ? "/" : ""}`
      const source: JobSource = { remoteId, bucket, selection: { _tag: "Pick", key: [key] } }
      const { draft } = yield* relocate(source, { remoteId, bucket }, () => next, true, server, notice, progress)
      return { kind: JobKind.RENAME, root: [DisplayName(key)], target: name, notice, draft }
    }
    const { source, target } = request
    if (!IsAddressable(target.prefix)) return yield* new ObjectUnaddressable({ key: target.prefix })
    const moves = request._tag === "Move"
    const place = (key: string) => `${target.prefix}${nameOf(key)}`
    const { draft, root } = yield* relocate(source, target, place, moves, server, notice, progress)
    return {
      kind: moves ? JobKind.MOVE : JobKind.COPY,
      root: nameRoot(root),
      target: readable(target),
      notice,
      draft
    }
  })

  const planUpload = Effect.fnUntraced(function* (
    chosen: ReadonlyArray<string>,
    target: Location,
    server: Server,
    progress: Progress
  ): Effect.fn.Return<Manifest, PlanFailure> {
    if (!IsAddressable(target.prefix)) return yield* new ObjectUnaddressable({ key: target.prefix })
    const connection = yield* server(target.remoteId)
    const identity = KeyIdentity(connection)
    const notice = new Set<JobNotice>()
    const taken = new Map<string, ObjectKey>()
    const pair: Array<{ readonly file: DiskFile; readonly key: ObjectKey }> = []
    const group = new Map<string, ObjectKey[]>()
    const root: string[] = []
    for (const one of new Set(chosen)) {
      const file: DiskFile[] = []
      yield* Effect.mapError(
        Stream.runForEach(path.walk(one), (found) => {
          file.push(found)
          return progress(found.size)
        }),
        toPlanFailure
      )
      const [top] = file
      if (!top) continue
      // A drive has no name of its own, and what is on it lands in the target itself.
      root.push(top.name || top.path)
      // A folder with something in it exists through its content. Only an empty one needs a marker.
      const filled = new Set(file.map(({ name }) => name.slice(0, Math.max(name.lastIndexOf("/"), 0))))
      for (const found of file) {
        if (found.folder && filled.has(found.name)) continue
        const key = yield* toKey(`${target.prefix}${EncodeKey(found.name)}${found.folder ? "/" : ""}`)
        if (taken.has(identity(key))) return yield* twice(key, taken.get(identity(key)))
        taken.set(identity(key), key)
        pair.push({ file: found, key })
        const slot = top.folder ? one : ""
        const list = group.get(slot)
        if (list) list.push(key)
        else group.set(slot, [key])
        if (pair.length % PlanConfig.STEP === 0) yield* Effect.yieldNow
      }
    }
    if (pair.length === 0) return yield* reject(JobReason.EMPTY, "There is nothing to upload.")
    if (unproven(yield* object.guard(connection, target.bucket), ["putIfNoneMatch"])) notice.add(JobNotice.RACE)

    const existing = new Map<string, ObjectEntry>()
    for (const key of group.values()) {
      for (const [name, found] of yield* lookup(connection, target.bucket, key)) existing.set(name, found)
    }
    if (existing.size > 0) notice.add(JobNotice.RACE)
    return {
      kind: JobKind.UPLOAD_PATH,
      root,
      target: readable(target),
      notice,
      draft: pair.map(({ file, key }) => ({
        source: Place.cases.Disk.make({ directory: BasePath(file.path, file.name), name: file.name }),
        target: Place.cases.Remote.make({ ref: { remoteId: target.remoteId, bucket: target.bucket, key } }),
        size: file.folder ? 0 : file.size,
        etag: null,
        modifiedEpoch: file.modifiedEpoch,
        marker: file.folder,
        existing: occupied(existing.get(identity(key)), file.folder)
      }))
    }
  })

  /** Names below the chosen folder that this disk keeps apart. */
  const settleName = Effect.fnUntraced(function* (
    entry: ReadonlyArray<{ readonly name: string; readonly marker: boolean }>
  ) {
    const name = entry.map((one) => one.name)
    const folder = new Set<string>()
    for (const one of entry) {
      if (one.marker) folder.add(one.name)
      for (let end = one.name.lastIndexOf("/"); end > 0; end = one.name.lastIndexOf("/", end - 1)) {
        folder.add(one.name.slice(0, end))
      }
    }
    let renamed = false
    for (let serial = 2; serial < PlanConfig.ALTERNATE; serial++) {
      const file = new Map<string, number[]>()
      for (const [index, one] of name.entries()) {
        if (entry[index]?.marker) continue
        const same = file.get(one)
        if (same) same.push(index)
        else file.set(one, [index])
      }
      const clash = path.collide([...folder, ...name.filter((_, index) => !entry[index]?.marker)])
      let changed = false
      for (const group of clash) {
        const member = Array.from(new Set(group))
        const index = member.flatMap((one) => file.get(one) ?? []).sort((left, right) => left - right)
        // Folders that differ only in case become one folder, which loses nothing. Files may not share a name.
        const losing = member.some((one) => folder.has(one)) ? index : index.slice(1)
        for (const one of losing) {
          name[one] = AlternateName(entry[one]?.name ?? "", serial, (text) => text)
          changed = true
        }
      }
      if (!changed) return { name, renamed }
      renamed = true
      yield* Effect.yieldNow
    }
    return yield* reject(JobReason.UNSAFE_PATH, "Too many items would get the same name on this disk.")
  })

  const planDownload = Effect.fnUntraced(function* (
    source: JobSource,
    directory: string,
    server: Server,
    progress: Progress
  ): Effect.fn.Return<Manifest, PlanFailure> {
    const notice = new Set<JobNotice>()
    const connection = yield* server(source.remoteId)
    const root = yield* gather(connection, source, notice, progress)
    const pair = root.flatMap(({ entry, key: start }) =>
      entry.map((one) => ({
        entry: one,
        marker: isMarker(one),
        name: DisplayKey(`${nameOf(start)}${restOf(start, one.key)}`.replace(/\/$/, ""))
      }))
    )
    for (const { entry, name } of pair) {
      if (name.includes("\0") || name.split("/").some((part) => part === "" || part === "." || part === "..")) {
        return yield* reject(JobReason.UNSAFE_PATH, `${DisplayKey(entry.key)} cannot be a file on this disk.`)
      }
    }
    // Before names are told apart, since two may become one. What fits nowhere was refused above, or it would get a name.
    const fitted = pair.map(({ marker, name }) => ({ marker, name: path.fit(name) }))
    if (fitted.some(({ name }, index) => name !== pair[index]?.name)) notice.add(JobNotice.NAME_FITTED)
    const { name, renamed } = yield* settleName(fitted)
    if (renamed) notice.add(JobNotice.NAME_COLLISION)
    const found = yield* Effect.mapError(path.exist(directory, name), toPlanFailure)
    const existing = new Map(found.map((file) => [file.name, file]))
    return {
      kind: JobKind.DOWNLOAD_PATH,
      root: nameRoot(root),
      target: directory,
      notice,
      draft: pair.map(({ entry, marker }, index) => {
        const place = name[index] ?? ""
        const file = existing.get(place)
        return {
          source: Place.cases.Remote.make({
            ref: { remoteId: source.remoteId, bucket: source.bucket, key: entry.key }
          }),
          target: Place.cases.Disk.make({ directory, name: place }),
          size: entry.size,
          etag: entry.etag,
          modifiedEpoch: entry.modifiedEpoch,
          marker,
          existing:
            !file || (marker && file.folder) ? null : { etag: null, size: file.size, modifiedEpoch: file.modifiedEpoch }
        }
      })
    }
  })

  const toPlan = (fold: JobFold, header: HeaderEntry): Effect.Effect<JobPlan> =>
    Effect.gen(function* () {
      const taken = fold.item.filter(({ entry }) => entry.existing !== null)
      const conflict: JobConflict[] = []
      for (const { entry } of taken.slice(0, JobLimit.SAMPLE)) {
        const { existing, item, size, target } = entry
        if (!existing || !target) continue
        const targetModified = yield* ToMoment(existing.modifiedEpoch)
        conflict.push({ item, name: PlaceName(target), sourceSize: size, targetSize: existing.size, targetModified })
      }
      const count = fold.sealed?.count ?? 0
      return {
        jobId: fold.jobId,
        kind: header.kind,
        count,
        size: fold.sealed?.size ?? 0,
        label: header.label,
        rootCount: header.root?.count ?? count,
        root: header.root?.name ?? [],
        conflictCount: taken.length,
        conflict,
        notice: header.notice,
        expires: yield* ToMoment(header.epoch + JobLimit.PLAN_MILLIS)
      }
    }).pipe(Effect.provideService(DateTime.CurrentTimeZone, zone))

  /** Forgets plans nobody confirmed in time. */
  const sweep = Effect.gen(function* () {
    yield* Effect.ignore(registry.forget)
    const now = yield* Clock.currentTimeMillis
    for (const record of yield* registry.all) {
      if (!IsExpired(record.fold, now)) continue
      const drop = Effect.suspend(() => (IsExpired(record.fold, now) ? registry.drop(record) : Effect.void))
      yield* Effect.ignore(registry.exclusive(record.fold.jobId, drop))
    }
  })

  const freeze = (
    jobId: JobId,
    request: HeaderEntry["request"],
    make: (server: Server, progress: Progress) => Effect.Effect<Manifest, PlanFailure>
  ) =>
    Stream.callback<PlanEvent, PlanFailure>((queue) =>
      Effect.gen(function* () {
        // Before taking this id: a sweep waits for other ids, and two of them must not wait for each other.
        yield* sweep
        const plan = Effect.gen(function* () {
          const known = yield* registry.find(jobId)
          if (known) {
            const { header } = known.fold
            if (header && SameRequest(header.request, request)) return yield* toPlan(known.fold, header)
          }
          if (yield* registry.has(jobId)) {
            return yield* reject(JobReason.ID_REUSED, "This id already belongs to another job.")
          }
          let count = 0
          let size = 0
          const progress: Progress = (bytes) =>
            Effect.suspend(() => {
              count++
              size += bytes
              if (count % PlanConfig.STEP !== 0) return Effect.void
              return Effect.andThen(Queue.offer(queue, PlanEvent.cases.Counting.make({ count, size })), Effect.yieldNow)
            })
          const connection = yield* Effect.forEach(new Set(RemoteOf(request)), remote.connect)
          const address = connection.map(({ addressing, endpoint, provider, region, remoteId }) => ({
            remoteId,
            provider,
            endpoint,
            region,
            addressing
          }))
          const server: Server = (remoteId) => {
            const found = connection.find((one) => one.remoteId === remoteId)
            return found ? Effect.succeed(found) : new RemoteNotFound({ remoteId })
          }
          const { draft, kind, notice, root, target } = yield* make(server, progress)
          // What is written, and what is deleted: a late write must not be lost either, nor a late delete hit a new file.
          const deletes = kind === JobKind.DELETE || kind === JobKind.MOVE || kind === JobKind.RENAME
          const wanted = draft.flatMap(({ source, target }) =>
            [target, ...(deletes ? [source] : [])].flatMap((place) => (place?._tag === "Remote" ? [place.ref] : []))
          )
          const busy = yield* registry.reserved(wanted)
          if (busy !== undefined) return yield* reject(JobReason.RESERVED, busy)
          const plain = draft.filter(({ marker }) => !marker)
          // A folder's marker comes after everything in it, and inner folders before outer ones.
          const marker = draft.filter((one) => one.marker).reverse()
          const item = [...plain, ...marker].map((one, index) => JournalEntry.cases.Item.make({ item: index, ...one }))
          const header = JournalEntry.cases.Header.make({
            jobId,
            kind,
            request,
            label: labelOf(root),
            root: { count: root.length, name: root.slice(0, JobLimit.ROOT) },
            target,
            notice: Array.from(notice),
            address,
            epoch: yield* Clock.currentTimeMillis
          })
          const total = item.reduce((sum, one) => sum + one.size, 0)
          const sealed = JournalEntry.cases.Sealed.make({ count: item.length, size: total })
          const { fold } = yield* registry.create(jobId, [header, ...item, sealed])
          return yield* toPlan(fold, header)
        })
        yield* Queue.offer(queue, PlanEvent.cases.Ready.make({ plan: yield* registry.exclusive(jobId, plan) }))
        yield* Queue.end(queue)
      })
    )

  const plan: Call<"JobPlan"> = ({ jobId, request }) =>
    freeze(jobId, request, (server, progress) => planJob(request, server, progress))
  const planPath: Call<"PathPlan"> = ({ jobId, request }) =>
    freeze(jobId, request, (server, progress) =>
      request._tag === "UploadPath"
        ? planUpload(request.path, request.target, server, progress)
        : planDownload(request.source, request.directory, server, progress)
    )
  return { plan, planPath }
})

export const IsExpired = ({ header, state }: JobFold, now: number): boolean =>
  state === JobState.PLANNED && header !== undefined && now >= header.epoch + JobLimit.PLAN_MILLIS
