import { Context, Effect, Layer, Stream, SubscriptionRef } from "effect"
import { RpcTest } from "effect/rpc"

import { AppHost, AppWarning, KeySourceName } from "@/shared/config/app.config"
import { JobReason, ProviderReason } from "@/shared/config/error.config"
import { ItemOutcome, JobAction, JobKind, JobLimit, JobPhase, JobState } from "@/shared/config/job.config"
import { FinishedPhase, GroupField, ListingPhase, RowKind, SortField, SortOrder } from "@/shared/config/listing.config"
import { DefaultOrder } from "@/shared/config/look.config"
import { PreviewKind, PreviewLimit } from "@/shared/config/preview.config"
import { Addressing, GuardState, Provider, RemoteState } from "@/shared/config/remote.config"
import { ReportState } from "@/shared/config/report.config"
import { ConflictPolicy, TransferLimit } from "@/shared/config/transfer.config"
import { UpdateState } from "@/shared/config/update.config"
import {
  JobNotFound,
  JobRejected,
  ListingExpired,
  ManifestExpired,
  ObjectConflict,
  ObjectNotFound,
  ProviderError,
  RemoteNotFound,
  RevisionStale,
  UploadNotFound
} from "@/shared/dto/error.dto"
import { FinderRpc, PageRpc, SessionGuard, WebRpc } from "@/shared/dto/finder.dto"
import { PlanEvent, type Job, type JobId, type JobPlan, type JobRequest } from "@/shared/dto/job.dto"
import { BucketName, DisplayName, EncodeKey, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import {
  ListingId,
  ManifestId,
  Revision,
  ListingTarget,
  SameArrangement,
  type Arrangement,
  type Listing
} from "@/shared/dto/listing.dto"
import { ObjectDetail, type Location, type Row, type Selection } from "@/shared/dto/object.dto"
import type { Preview } from "@/shared/dto/preview.dto"
import { QuestionId } from "@/shared/dto/question.dto"
import { RemoteId, type Remote, type RemoteDraft } from "@/shared/dto/remote.dto"
import type { PageFault, Report } from "@/shared/dto/report.dto"
import type { Update } from "@/shared/dto/update.dto"
import type { UploadRequest } from "@/shared/dto/upload.dto"

import { FinderClient } from "./finder.adapter"

export const SampleRemoteId = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
export const SampleBucket = BucketName.make("photo")

// The Unix epoch in UTC keeps golden frames identical on every machine.
const moment = { epoch: 0, label: "1 Jan 1970, 00:00" }
const identifier = (kind: number, serial: number) =>
  `${String(kind).padStart(8, "0")}-0000-4000-8000-${String(serial).padStart(12, "0")}`

/** The Kind column and its group for the endings that tests use. The server's table knows many more. */
export const SampleKind = {
  jpg: ["JPEG image", "Images"],
  png: ["PNG image", "Images"],
  mov: ["QuickTime movie", "Movies"],
  mp4: ["MPEG-4 movie", "Movies"],
  mp3: ["MP3 audio", "Audio"],
  pdf: ["PDF document", "PDF Documents"],
  txt: ["Plain text", "Documents"],
  json: ["JSON document", "Code and Data"],
  gz: ["Gzip archive", "Archives"],
  bin: ["BIN file", "Other"]
} as const satisfies Record<string, readonly [string, string]>
const known: ReadonlyMap<string, readonly [string, string]> = new Map(Object.entries(SampleKind))
const kindOf = (key: string) => known.get(key.slice(key.lastIndexOf(".") + 1)) ?? (["Document", "Documents"] as const)

export const FolderRow = (key: string): Row => ({
  kind: RowKind.FOLDER,
  key: ObjectKey.make(key),
  name: DisplayName(key),
  addressable: true
})
export const ObjectRow = (key: string, size: number): Row => ({
  kind: RowKind.OBJECT,
  key: ObjectKey.make(key),
  name: DisplayName(key),
  addressable: true,
  size,
  modified: moment,
  label: kindOf(key)[0]
})

const longThai = "รายงานสรุปผลการดำเนินงานประจำปีงบประมาณฉบับสมบูรณ์พร้อมภาคผนวก".repeat(3)
const longLatin = "a-very-long-file-name-without-any-space-".repeat(5)

/** One bucket with folders, an empty folder, and names that tend to break layouts. */
const sample: ReadonlyArray<Row> = [
  FolderRow("trip/"),
  FolderRow("trip/empty/"),
  ObjectRow("trip/beach.jpg", 2_400_000),
  ObjectRow("trip/%FF.bin", 3),
  ObjectRow("a.txt", 12),
  ObjectRow(EncodeKey(`${longThai}.pdf`), 48_000_000),
  ObjectRow(EncodeKey(`${longLatin}.tar.gz`), 7_516_192_768)
]

interface RecordedStage {
  readonly phase: ListingPhase
  /** In the provider's order. */
  readonly row: ReadonlyArray<Row>
  readonly arrangement: ReadonlyArray<
    Omit<Arrangement, "filter"> & {
      /** Positions in `row`. */
      readonly offset: ReadonlyArray<number>
      readonly span: Listing["group"]
    }
  >
}

/** Answers of the real server, which `cmd/parity-world.ts` recorded. */
export interface Recorded {
  readonly remote: ReadonlyArray<{ readonly remote: Remote; readonly bucket: ReadonlyArray<BucketName> }>
  readonly listing: ReadonlyArray<{ readonly target: ListingTarget; readonly stage: ReadonlyArray<RecordedStage> }>
  readonly object: ReadonlyArray<{ readonly preview: Preview }>
  /** Items that a job's details list, by the label of the job. */
  readonly report: ReadonlyArray<{ readonly job: string; readonly item: ReadonlyArray<string> }>
}

export interface FinderMemoryInterface {
  /** Tags called so far, in order. */
  readonly call: Effect.Effect<ReadonlyArray<string>>
  /** Replaces the bucket's content. Open listings show it after a refresh. */
  readonly fill: (row: ReadonlyArray<Row>) => Effect.Effect<void>
  /** Drops every listing and selection, as a server restart would. */
  readonly expire: Effect.Effect<void>
  /** Makes the next listing refresh or open fail as if the provider were down. */
  readonly breakProvider: Effect.Effect<void>
  /** Puts a job in the panel, in whatever state a view needs to show. */
  readonly plantJob: (job: Job) => Effect.Effect<void>
  /** From now on answers what was recorded: remotes, buckets, every order and group, previews and job details. */
  readonly follow: (recorded: Recorded) => Effect.Effect<void>
  /** What the server answers about newer versions once it has asked. */
  readonly release: (update: Update) => Effect.Effect<void>
  /** Whether anything is reported, and whether the user has to be told so. */
  readonly announce: (report: Report) => Effect.Effect<void>
  /** The defects that the page told of. */
  readonly fault: Effect.Effect<ReadonlyArray<PageFault>>
  /** How much the server keeps of folders and previews. Null when it has no cache. */
  readonly keep: (size: number | null) => Effect.Effect<void>
  /** The provider sends the rest of every recorded listing that still loads. */
  readonly arrive: Effect.Effect<void>
}

export class FinderMemory extends Context.Service<FinderMemory, FinderMemoryInterface>()("find3r/FinderMemory") {}

const jobOf = (plan: JobPlan, state: JobState, target: string | null): Job => ({
  jobId: plan.jobId,
  kind: plan.kind,
  state,
  phase: JobPhase.TRANSFER,
  label: plan.label,
  target,
  count: plan.count,
  doneCount: state === JobState.SUCCEEDED ? plan.count : 0,
  skippedCount: 0,
  failedCount: 0,
  keptCount: 0,
  size: plan.size,
  doneSize: state === JobState.SUCCEEDED ? plan.size : 0,
  current: null,
  conflict: null,
  action: state === JobState.RUNNING ? [JobAction.CANCEL] : [JobAction.DISMISS],
  detail: null,
  created: moment,
  updated: moment
})

type ObjectRow = Extract<Row, { readonly kind: typeof RowKind.OBJECT }>
const latin = Array.from({ length: 26 }, (_, index) => String.fromCharCode(65 + index))
const size = [
  [1_000_000_000, "1 GB or more"],
  [100_000_000, "100 MB to 1 GB"],
  [10_000_000, "10 to 100 MB"],
  [1_000_000, "1 to 10 MB"],
  [100_000, "100 KB to 1 MB"],
  [1, "Under 100 KB"],
  [0, "Zero bytes"]
] as const
const groupOrder: Readonly<Record<GroupField, ReadonlyArray<string>>> = {
  [GroupField.NONE]: [],
  [GroupField.NAME]: ["0-9", ...latin, "Other"],
  [GroupField.KIND]: ["Images", "Movies", "Audio", "PDF Documents", "Documents", "Code and Data", "Archives", "Other"],
  [GroupField.MODIFIED]: ["Earlier"],
  [GroupField.SIZE]: size.map(([, label]) => label)
}
/** Enough of the server's groups for the sample rows. Every sample is from 1970, which is "Earlier" on any day. */
const labelOf = (group: GroupField): ((item: ObjectRow) => string) | undefined =>
  ({
    [GroupField.NONE]: undefined,
    [GroupField.NAME]: ({ name }: ObjectRow) => {
      const first = name.charAt(0).toUpperCase()
      if (/\d/.test(first)) return "0-9"
      return latin.includes(first) ? first : "Other"
    },
    [GroupField.KIND]: ({ key }: ObjectRow) => kindOf(key)[1],
    [GroupField.MODIFIED]: () => "Earlier",
    [GroupField.SIZE]: (item: ObjectRow) => size.find(([least]) => item.size >= least)?.[1] ?? ""
  })[group]

const arrange = (all: ReadonlyArray<Row>, { field, filter, group, order }: Arrangement) => {
  const sign = order === SortOrder.ASCENDING ? 1 : -1
  const collator = new Intl.Collator("en", { numeric: true })
  const compare = (left: Row, right: Row) => {
    if (left.kind !== right.kind) return left.kind === RowKind.FOLDER ? -1 : 1
    const byName = collator.compare(left.name, right.name)
    if (field === SortField.NAME) return sign * byName
    // Folders have no size, date or kind, so they keep their names in order. So do equal files.
    if (left.kind === RowKind.FOLDER || right.kind === RowKind.FOLDER) return byName
    const by = {
      [SortField.SIZE]: left.size - right.size,
      [SortField.MODIFIED]: left.modified.epoch - right.modified.epoch,
      [SortField.KIND]: left.label < right.label ? -1 : left.label > right.label ? 1 : 0
    }[field]
    return sign * by || byName
  }
  const sorted = all.filter(({ name }) => name.toLowerCase().includes(filter.toLowerCase())).sort(compare)
  const label = labelOf(group)
  if (label === undefined) return { row: sorted, group: [] }
  const listed = group === field && order !== DefaultOrder[field] ? groupOrder[group].toReversed() : groupOrder[group]
  const part = ["Folders", ...listed].map((name) => {
    const inside = sorted.filter((item) => (item.kind === RowKind.FOLDER ? "Folders" : label(item)) === name)
    return { row: inside, label: name, count: inside.length }
  })
  return {
    row: part.flatMap((one) => one.row),
    group: part.filter(({ count }) => count > 0).map(({ count, label }) => ({ label, count }))
  }
}

/** The rows and groups of a recorded stage. A filter leaves rows out and moves none. */
const replay = ({ arrangement, phase, row }: RecordedStage, wanted: Arrangement) => {
  const matches = (item: Row | undefined): item is Row =>
    item !== undefined && item.name.toLowerCase().includes(wanted.filter.toLowerCase())
  if (phase === ListingPhase.LOADING) return { row: row.filter(matches), group: [] }
  const { field, group, order } = wanted
  const found = arrangement.find((one) => one.field === field && one.order === order && one.group === group)
  // Something was added since the recording.
  if (!found) return arrange(row, wanted)
  let start = 0
  const part = found.span.map(({ count, label }) => {
    const end = start + count
    const inside = found.offset.slice(start, end).map((at) => row[at])
    start = end
    return { label, count: inside.filter(matches).length }
  })
  return { row: found.offset.map((at) => row[at]).filter(matches), group: part.filter(({ count }) => count > 0) }
}

const kind = {
  Copy: JobKind.COPY,
  Move: JobKind.MOVE,
  Rename: JobKind.RENAME,
  Delete: JobKind.DELETE
} as const satisfies Record<JobRequest["_tag"], JobKind>

/** Plain in-memory answers for every call in `FinderRpc`. It imitates replies, not the rules behind them. */
const makeHandler = Effect.gen(function* () {
  interface Opened {
    readonly state: SubscriptionRef.SubscriptionRef<Listing>
    row: ReadonlyArray<Row>
  }
  const call: string[] = []
  const remote = new Map<RemoteId, Remote>()
  const opened = new Map<ListingId, Opened>()
  const manifest = new Map<string, ReadonlyArray<Row>>()
  const plan = new Map<JobId, { readonly plan: JobPlan; readonly target: string | null }>()
  const upload = new Map<JobId, UploadRequest>()
  /** The open question about each taken key. */
  const asked = new Map<string, QuestionId>()
  const job = yield* SubscriptionRef.make<ReadonlyArray<Job>>([])
  /** What is left of each recorded listing, its present stage first. Empty when nothing was recorded. */
  const stage = new Map<string, ReadonlyArray<RecordedStage>>()
  const bucket = new Map<RemoteId, ReadonlyArray<BucketName>>()
  const preview = new Map<ObjectKey, Preview>()
  const report = new Map<string, ReadonlyArray<string>>()
  let object = sample
  let broken = false
  let serial = 0
  // The user has already said no, so that nothing asks in the pictures of everything else.
  let update: Update = { enabled: true, automatic: false, state: null, latest: null, checked: null }
  let usage: Report = { state: ReportState.ON, notice: false }
  let latest: Update = { ...update, state: UpdateState.NEWEST, checked: moment }
  let kept: number | null = 48_000_000

  const setting = {
    id: SampleRemoteId,
    name: "NAS",
    provider: Provider.MINIO,
    endpoint: "http://nas.local:9000",
    region: "us-east-1",
    addressing: Addressing.PATH,
    bucket: []
  }
  remote.set(SampleRemoteId, { state: RemoteState.READY, id: SampleRemoteId, setting, hasSecret: true, warning: [] })

  const note = (tag: string) => Effect.sync(() => void call.push(tag))
  const down = Effect.suspend(() => {
    if (!broken) return Effect.void
    broken = false
    return new ProviderError({
      reason: ProviderReason.UNREACHABLE,
      detail: "The provider did not answer.",
      status: null
    })
  })
  const known = (remoteId: RemoteId) =>
    Effect.suspend(() => (remote.has(remoteId) ? Effect.void : new RemoteNotFound({ remoteId })))
  const placeOf = ({ location, ...target }: ListingTarget) =>
    [target._tag, location.remoteId, location.bucket, "start" in target ? target.start : location.prefix].join(" ")
  const read = (target: ListingTarget) => {
    if (target._tag === "Search") {
      return object.filter((row) => row.kind === RowKind.OBJECT && row.key.startsWith(target.start))
    }
    const { prefix } = target.location
    return object.filter(({ key }) => key.startsWith(prefix) && /^[^/]+\/?$/.test(key.slice(prefix.length)))
  }
  /** Everything a listing says of its rows, and the rows. */
  const lay = (target: ListingTarget, arrangement: Arrangement) => {
    const now = stage.get(placeOf(target))?.[0]
    // In a recorded world, a folder that was not recorded is empty.
    const all = now?.row ?? (stage.size > 0 ? [] : read(target))
    const { group, row } = now ? replay(now, arrangement) : arrange(all, arrangement)
    const phase = now?.phase ?? ListingPhase.COMPLETE
    const told = {
      arrangement,
      phase,
      rowCount: row.length,
      loadedCount: all.length,
      complete: phase === ListingPhase.COMPLETE,
      sorted: phase !== ListingPhase.LOADING,
      group
    }
    return { row, told }
  }
  const find = (listingId: ListingId) =>
    Effect.suspend(() => {
      const found = opened.get(listingId)
      return found ? Effect.succeed(found) : new ListingExpired({ listingId })
    })
  const fresh = Effect.fnUntraced(function* (listingId: ListingId, revision: number) {
    const found = yield* find(listingId)
    const { revision: current } = yield* SubscriptionRef.get(found.state)
    if (current !== revision) return yield* new RevisionStale({ listingId, current })
    return found
  })
  const show = (found: Opened, arrangement: Arrangement) =>
    SubscriptionRef.updateAndGet(found.state, (listing) => {
      const { row, told } = lay(listing.target, arrangement)
      found.row = row
      return { ...listing, ...told, revision: Revision.make(listing.revision + 1) }
    })
  /** Takes the recorded listings in this phase to their next stage. */
  const advance = Effect.fnUntraced(function* (phase: ListingPhase, only?: ListingTarget) {
    for (const [place, [now, ...later]] of stage) {
      if (now?.phase !== phase || later.length === 0 || (only && placeOf(only) !== place)) continue
      stage.set(place, later)
      for (const found of opened.values()) {
        const { arrangement, target } = yield* SubscriptionRef.get(found.state)
        if (placeOf(target) === place) yield* show(found, arrangement)
      }
    }
  })
  const pick = (selection: Selection) =>
    Effect.suspend(() => {
      if (selection._tag === "Pick") return Effect.succeed(object.filter(({ key }) => selection.key.includes(key)))
      const row = manifest.get(selection.manifestId)
      return row
        ? Effect.succeed(row.filter(({ key }) => !selection.except.includes(key)))
        : new ManifestExpired({ manifestId: selection.manifestId })
    })
  const locate = (key: ObjectKey) =>
    Effect.suspend(() => {
      const row = object.find((item) => item.key === key)
      return row ? Effect.succeed(row) : new ObjectNotFound({ key })
    })
  const add = Effect.fnUntraced(function* (location: Location, name: string, row: (key: string) => Row) {
    const next = row(`${location.prefix}${EncodeKey(name)}`)
    if (object.some(({ key }) => key === next.key)) return yield* new ObjectConflict({ key: next.key })
    object = [...object, next]
    const place = placeOf(ListingTarget.cases.Folder.make({ location }))
    const now = stage.get(place)?.[0]
    if (now) stage.set(place, [{ phase: now.phase, row: [...now.row, next], arrangement: [] }])
    return { key: next.key, name: next.name }
  })
  const findJob = Effect.fnUntraced(function* (jobId: JobId) {
    const found = (yield* SubscriptionRef.get(job)).find((item) => item.jobId === jobId)
    return found ?? (yield* new JobNotFound({ jobId }))
  })
  const put = (next: Job) =>
    SubscriptionRef.update(job, (all) => [next, ...all.filter(({ jobId }) => jobId !== next.jobId)]).pipe(
      Effect.as(next)
    )
  const move = (jobId: JobId, state: JobState, action: ReadonlyArray<JobAction>) =>
    Effect.flatMap(findJob(jobId), (found) => put({ ...found, state, action }))

  const store = ({ credential, setting }: RemoteDraft) =>
    Effect.sync(() => {
      const old = remote.get(setting.id)
      const hasSecret = credential !== undefined || (old?.state === RemoteState.READY && old.hasSecret)
      const saved: Remote = { state: RemoteState.READY, id: setting.id, setting, hasSecret, warning: [] }
      remote.set(setting.id, saved)
      return saved
    })

  const handler = FinderRpc.of({
    AppStatus: () =>
      Effect.as(note("AppStatus"), {
        version: "0.0.0",
        host: AppHost.WEB,
        keySource: KeySourceName.DATA_FILE,
        warning: [AppWarning.KEY_BESIDE_DATA],
        timeZone: "UTC"
      }),
    UpdateRecall: () => Effect.map(note("UpdateRecall"), () => update),
    UpdateCheck: () =>
      Effect.map(note("UpdateCheck"), () => {
        update = { ...latest, automatic: update.automatic }
        return update
      }),
    UpdateChoose: ({ automatic }) =>
      Effect.map(note("UpdateChoose"), () => {
        update = { ...update, automatic }
        return update
      }),
    ReportRecall: () => Effect.map(note("ReportRecall"), () => usage),
    ReportShow: () => Effect.map(note("ReportShow"), () => usage),
    ReportChoose: ({ enabled }) =>
      Effect.map(note("ReportChoose"), () => {
        usage = { state: enabled ? ReportState.ON : ReportState.OFF, notice: false }
        return usage
      }),
    CacheStat: () => Effect.map(note("CacheStat"), () => ({ size: kept })),
    CacheClear: () =>
      Effect.map(note("CacheClear"), () => {
        if (kept !== null) kept = 0
        return { size: kept }
      }),
    RemoteList: () => Effect.map(note("RemoteList"), () => Array.from(remote.values())),
    RemoteSave: (draft) => Effect.andThen(note("RemoteSave"), store(draft)),
    RemoteConnect: (draft) => Effect.andThen(note("RemoteConnect"), Effect.andThen(down, store(draft))),
    RemoteRemove: ({ remoteId }) =>
      Effect.andThen(
        note("RemoteRemove"),
        Effect.map(known(remoteId), () => void remote.delete(remoteId))
      ),
    RemoteProbe: ({ remoteId }) =>
      Effect.andThen(
        note("RemoteProbe"),
        Effect.as(known(remoteId), {
          copySourceIfMatch: GuardState.PROVEN,
          putIfNoneMatch: GuardState.PROVEN,
          deleteIfMatch: GuardState.UNSUPPORTED
        })
      ),
    BucketRecall: ({ remoteId }) => Effect.as(Effect.andThen(note("BucketRecall"), known(remoteId)), null),
    BucketList: ({ remoteId }) =>
      Effect.andThen(
        note("BucketList"),
        Effect.map(known(remoteId), () => ({
          bucket: (bucket.get(remoteId) ?? [SampleBucket]).map((name) => ({ name, created: moment })),
          pinned: false
        }))
      ),

    ListingOpen: ({ arrangement, target }) =>
      Effect.gen(function* () {
        yield* note("ListingOpen")
        yield* known(target.location.remoteId)
        yield* down
        const { row, told } = lay(target, arrangement)
        const listing: Listing = {
          listingId: ListingId.make(identifier(1, ++serial)),
          revision: Revision.make(1),
          target,
          ...told,
          failure: null
        }
        opened.set(listing.listingId, { state: yield* SubscriptionRef.make(listing), row })
        return listing
      }),
    ListingWatch: ({ listingId }) =>
      Stream.unwrap(
        Effect.andThen(
          note("ListingWatch"),
          Effect.map(find(listingId), ({ state }) => SubscriptionRef.changes(state))
        )
      ),
    ListingWindow: ({ limit, listingId, offset, revision }) =>
      Effect.andThen(
        note("ListingWindow"),
        Effect.map(fresh(listingId, revision), ({ row }) => ({
          listingId,
          revision,
          offset,
          row: row.slice(offset, offset + limit)
        }))
      ),
    ListingArrange: ({ arrangement, listingId }) =>
      Effect.andThen(
        note("ListingArrange"),
        Effect.gen(function* () {
          const found = yield* find(listingId)
          const now = yield* SubscriptionRef.get(found.state)
          return SameArrangement(now.arrangement, arrangement) ? now : yield* show(found, arrangement)
        })
      ),
    ListingLocate: ({ listingId, revision, seek }) =>
      Effect.andThen(
        note("ListingLocate"),
        Effect.map(fresh(listingId, revision), ({ row }) => {
          const index = row.findIndex((item) =>
            seek._tag === "Key" ? item.key === seek.key : item.name.toLowerCase().startsWith(seek.name.toLowerCase())
          )
          return { listingId, revision, offset: index < 0 ? null : index }
        })
      ),
    ListingCheck: ({ key, listingId, revision }) =>
      Effect.andThen(
        note("ListingCheck"),
        Effect.gen(function* () {
          const { row, state } = yield* fresh(listingId, revision)
          const { phase } = yield* SubscriptionRef.get(state)
          const at = new Map<string, number>(row.map((item, offset) => [item.key, offset]))
          const offset = key.map((one) => at.get(one) ?? null)
          return { listingId, revision, offset, finished: FinishedPhase.includes(phase) }
        })
      ),
    ListingMore: ({ listingId }) =>
      Effect.andThen(
        note("ListingMore"),
        Effect.gen(function* () {
          const { state } = yield* find(listingId)
          yield* advance(ListingPhase.PAUSED, (yield* SubscriptionRef.get(state)).target)
          return yield* SubscriptionRef.get(state)
        })
      ),
    ListingRefresh: ({ listingId }) =>
      Effect.gen(function* () {
        yield* note("ListingRefresh")
        const found = yield* find(listingId)
        yield* down
        const { revision, target } = yield* SubscriptionRef.get(found.state)
        yield* advance(ListingPhase.COMPLETE, target)
        const now = yield* SubscriptionRef.get(found.state)
        return now.revision === revision ? yield* show(found, now.arrangement) : now
      }),
    ListingClose: ({ listingId }) => Effect.map(note("ListingClose"), () => void opened.delete(listingId)),

    SelectionFreeze: ({ listingId, range, revision }) =>
      Effect.andThen(
        note("SelectionFreeze"),
        Effect.map(fresh(listingId, revision), ({ row }) => {
          const start = Math.min(range?.start ?? 0, row.length)
          const chosen = row.slice(start, Math.max(start, range?.end ?? row.length))
          const manifestId = ManifestId.make(identifier(2, ++serial))
          manifest.set(manifestId, chosen)
          return {
            manifestId,
            listingId,
            revision,
            start,
            end: start + chosen.length,
            count: chosen.length,
            folderCount: chosen.filter((item) => item.kind === RowKind.FOLDER).length,
            size: chosen.reduce((total, item) => total + (item.kind === RowKind.OBJECT ? item.size : 0), 0),
            moreExist: false
          }
        })
      ),
    SelectionRelease: ({ manifestId }) => Effect.map(note("SelectionRelease"), () => void manifest.delete(manifestId)),

    ObjectStat: (ref) =>
      Effect.andThen(
        note("ObjectStat"),
        Effect.map(locate(ref.key), (row) =>
          row.kind === RowKind.FOLDER
            ? ObjectDetail.cases.Folder.make({ ref, name: row.name, marker: true })
            : ObjectDetail.cases.Object.make({
                ref,
                name: row.name,
                size: row.size,
                modified: row.modified,
                etag: '"00000000"',
                contentType: "text/plain",
                storageClass: null,
                metadata: {},
                race: true
              })
        )
      ),
    PreviewDescribe: (ref) =>
      Effect.andThen(
        note("PreviewDescribe"),
        Effect.map(locate(ref.key), (row) => {
          const recorded = preview.get(ref.key)
          if (recorded) return recorded
          const size = row.kind === RowKind.OBJECT ? row.size : 0
          const text = row.name.endsWith(".txt")
          return {
            ref,
            name: row.name,
            kind: text ? PreviewKind.TEXT : PreviewKind.NONE,
            contentType: text ? "text/plain" : "application/octet-stream",
            size,
            previewSize: text ? size : 0,
            automatic: text && size <= PreviewLimit.AUTOMATIC_TEXT_BYTE,
            version: `"00000000" ${size}`
          }
        })
      ),
    FolderCreate: ({ location, name }) =>
      Effect.andThen(
        note("FolderCreate"),
        add(location, name, (key) => FolderRow(`${key}/`))
      ),

    JobPlan: ({ jobId, request }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* note("JobPlan")
          const row =
            request._tag === "Rename" ? [yield* locate(request.source.key)] : yield* pick(request.source.selection)
          const [first] = row
          if (!first) return yield* new JobRejected({ reason: JobReason.EMPTY, detail: "Nothing is selected." })
          const size = row.reduce((total, item) => total + (item.kind === RowKind.OBJECT ? item.size : 0), 0)
          const count = row.length
          const ready: JobPlan = {
            jobId,
            kind: kind[request._tag],
            count,
            size,
            label: count === 1 ? first.name : `${count} items`,
            rootCount: count,
            root: row.slice(0, JobLimit.ROOT).map(({ name }) => name),
            conflictCount: 0,
            conflict: [],
            notice: [],
            expires: moment
          }
          const target = "target" in request ? `${request.target.bucket}/${request.target.prefix}` : null
          plan.set(jobId, { plan: ready, target })
          return Stream.make(
            PlanEvent.cases.Counting.make({ count, size }),
            PlanEvent.cases.Ready.make({ plan: ready })
          )
        })
      ),
    JobStart: ({ count, jobId }) =>
      Effect.gen(function* () {
        yield* note("JobStart")
        const found = plan.get(jobId)
        if (!found) return yield* new JobNotFound({ jobId })
        if (found.plan.count !== count) {
          return yield* new JobRejected({ reason: JobReason.COUNT_MISMATCH, detail: "The item count has changed." })
        }
        return yield* put(jobOf(found.plan, JobState.RUNNING, found.target))
      }),
    JobList: () => Effect.andThen(note("JobList"), SubscriptionRef.get(job)),
    JobFeed: () => Stream.unwrap(Effect.as(note("JobFeed"), SubscriptionRef.changes(job))),
    JobWatch: ({ jobId }) =>
      Stream.unwrap(
        Effect.andThen(
          note("JobWatch"),
          Effect.as(
            findJob(jobId),
            SubscriptionRef.changes(job).pipe(
              Stream.map((all) => all.filter((item) => item.jobId === jobId)),
              Stream.flatMap(Stream.fromIterable)
            )
          )
        )
      ),
    JobResolve: ({ jobId, resolution }) =>
      Effect.gen(function* () {
        yield* note("JobResolve")
        const found = yield* findJob(jobId)
        if (found.conflict?.questionId !== resolution.questionId) {
          return yield* new JobRejected({ reason: JobReason.WRONG_STATE, detail: "This question is no longer open." })
        }
        return yield* put({ ...found, state: JobState.RUNNING, conflict: null })
      }),
    JobCancel: ({ jobId }) =>
      Effect.andThen(note("JobCancel"), move(jobId, JobState.CANCELED, [JobAction.RESUME, JobAction.DISMISS])),
    JobResume: ({ jobId }) => Effect.andThen(note("JobResume"), move(jobId, JobState.RUNNING, [JobAction.CANCEL])),
    JobDismiss: ({ jobId }) =>
      Effect.andThen(
        note("JobDismiss"),
        SubscriptionRef.update(job, (all) => all.filter((item) => item.jobId !== jobId))
      ),
    JobReport: ({ jobId }) =>
      Effect.andThen(
        note("JobReport"),
        Effect.map(findJob(jobId), ({ label }) => {
          const name = report.get(label) ?? []
          const detail = "It could not be copied."
          const item = name.map((one, index) => ({ item: index, name: one, outcome: ItemOutcome.FAILED, detail }))
          return { total: name.length, item }
        })
      ),

    UploadStart: (request) =>
      Effect.gen(function* () {
        yield* note("UploadStart")
        yield* known(request.location.remoteId)
        const key = `${request.location.prefix}${EncodeKey(request.name)}`
        const taken = object.find((row) => row.key === key)
        // Every version of the sample objects is the same one.
        const version = { etag: '"00000000"', size: taken?.kind === RowKind.OBJECT ? taken.size : 0, modified: moment }
        const agreed =
          request.conflict === ConflictPolicy.REPLACE &&
          request.replace !== undefined &&
          request.replace === asked.get(key)
        const asks = request.conflict === ConflictPolicy.ASK || request.conflict === ConflictPolicy.REPLACE
        if (taken && asks && !agreed) {
          const questionId = asked.get(key) ?? QuestionId.make(crypto.randomUUID())
          asked.set(key, questionId)
          return yield* new ObjectConflict({ key: taken.key, question: { questionId, version } })
        }
        asked.delete(key)
        if (taken && request.conflict === ConflictPolicy.SKIP) {
          return { _tag: "Skip" as const, uploadId: request.uploadId }
        }
        upload.set(request.uploadId, request)
        return {
          _tag: "Send" as const,
          uploadId: request.uploadId,
          partSize: TransferLimit.PART,
          partCount: Math.ceil(request.size / TransferLimit.PART),
          received: []
        }
      }),
    UploadDescribe: ({ uploadId }) =>
      Effect.andThen(
        note("UploadDescribe"),
        Effect.suspend(() => {
          const request = upload.get(uploadId)
          return request ? Effect.succeed(request) : Effect.fail(new UploadNotFound({ uploadId }))
        })
      ),
    UploadFinish: ({ uploadId }) =>
      Effect.gen(function* () {
        yield* note("UploadFinish")
        const request = upload.get(uploadId)
        if (!request) return yield* new UploadNotFound({ uploadId })
        const { conflict, location, name, size } = request
        const keyOf = (text: string) => `${location.prefix}${EncodeKey(text)}`
        if (conflict === ConflictPolicy.REPLACE) object = object.filter(({ key }) => key !== keyOf(name))
        let free: string = name
        if (conflict === ConflictPolicy.KEEP_BOTH) {
          const [, stem = name, extension = ""] = /^(.+?)(\.[^.]+)?$/s.exec(name) ?? []
          for (let serial = 2; object.some(({ key }) => key === keyOf(free)); serial++) {
            free = `${stem} (${serial})${extension}`
          }
        }
        return yield* add(location, free, (key) => ObjectRow(key, size))
      }),
    UploadAbort: ({ uploadId }) => Effect.map(note("UploadAbort"), () => void upload.delete(uploadId))
  })

  const fault: PageFault[] = []
  const memory = FinderMemory.of({
    fault: Effect.sync(() => [...fault]),
    call: Effect.sync(() => [...call]),
    fill: (row) =>
      Effect.sync(() => {
        object = row
      }),
    expire: Effect.sync(() => {
      opened.clear()
      manifest.clear()
    }),
    breakProvider: Effect.sync(() => {
      broken = true
    }),
    plantJob: (next) => Effect.asVoid(put(next)),
    release: (next) =>
      Effect.sync(() => {
        latest = next
        update = { ...next, state: null, latest: null, checked: null }
      }),
    announce: (next) =>
      Effect.sync(() => {
        usage = next
      }),
    keep: (size) =>
      Effect.sync(() => {
        kept = size
      }),
    follow: (recorded) =>
      Effect.sync(() => {
        remote.clear()
        for (const one of recorded.remote) {
          remote.set(one.remote.id, one.remote)
          bucket.set(one.remote.id, one.bucket)
        }
        for (const one of recorded.listing) stage.set(placeOf(one.target), one.stage)
        for (const one of recorded.object) preview.set(one.preview.ref.key, one.preview)
        for (const one of recorded.report) report.set(one.job, one.item)
        // No two recorded buckets hold the same key.
        const row = recorded.listing.flatMap((one) => one.stage.flatMap((part) => part.row))
        object = Array.from(new Map(row.map((one) => [one.key, one])).values())
      }),
    arrive: advance(ListingPhase.LOADING)
  })
  const page = PageRpc.of({ ReportPage: (one) => Effect.sync(() => void fault.push(one)) })
  return { handler, memory, page }
})

/** Handlers for every shared call plus the switches behind them. The golden frame script serves these too. */
export const FinderMemoryHandlerLayer = Layer.unwrap(
  Effect.map(makeHandler, ({ handler, memory, page }) =>
    Layer.mergeAll(FinderRpc.toLayer(handler), PageRpc.toLayer(page), Layer.succeed(FinderMemory, memory))
  )
)

/** `FinderClient` backed by memory, with a session that never ends. */
export const FinderMemoryLayer = Layer.effect(FinderClient, RpcTest.makeClient(WebRpc)).pipe(
  Layer.provide(Layer.succeed(SessionGuard, (effect) => effect)),
  Layer.provideMerge(FinderMemoryHandlerLayer)
)

/** The root folder of the sample bucket. */
export const SampleLocation: Location = {
  remoteId: SampleRemoteId,
  bucket: SampleBucket,
  prefix: FolderPrefix.make("")
}
