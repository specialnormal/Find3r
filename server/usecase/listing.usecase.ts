import { Clock, Context, DateTime, Effect, Exit, Fiber, Latch, Layer, Option, Result, Semaphore, Stream } from "effect"
import { SecureRandom } from "effect/crypto"

import { ProviderReason } from "@/shared/config/error.config"
import { JobLimit } from "@/shared/config/job.config"
import {
  FinishedPhase,
  ListingLimit,
  ListingPhase,
  RowKind,
  SortField,
  SortOrder
} from "@/shared/config/listing.config"
import type { Provider } from "@/shared/config/remote.config"
import { ListingExpired, ManifestExpired, ProviderError, RevisionStale } from "@/shared/dto/error.dto"
import { DisplayName, IsAddressable, KeyPrefix, NormalKey, ParentPrefix, type ObjectKey } from "@/shared/dto/key.dto"
import {
  ListingId,
  ManifestId,
  Revision,
  SameArrangement,
  type Arrangement,
  type Listing,
  type ListingGroup,
  type ListingTarget
} from "@/shared/dto/listing.dto"
import type { Location, ObjectRef, Row, Selection } from "@/shared/dto/object.dto"
import type { RemoteId } from "@/shared/dto/remote.dto"
import type { Moment } from "@/shared/dto/time.dto"

import type { Call } from "../entity/call.entity"
import { ToMoment } from "../entity/moment.entity"
import { Elapsed, FaultSource, Time, TimeName, Watched } from "../entity/report.entity"
import { CacheRepository, type CacheOwner } from "../repository/cache.repository"
import { ObjectRepository, type ObjectPage } from "../repository/object.repository"
import { RemoteRepository } from "../repository/remote.repository"
import { GroupIndex } from "./group.usecase"
import { MakeManifest } from "./manifest.usecase"
import { KindLabel } from "./media.usecase"
import { NaturalKey, SortIndex } from "./order.usecase"
import { Follow, MakeSignal, type Signal } from "./signal.usecase"

export interface ListingUsecaseInterface {
  readonly open: Call<"ListingOpen">
  readonly watch: Call<"ListingWatch">
  readonly window: Call<"ListingWindow">
  readonly arrange: Call<"ListingArrange">
  readonly locate: Call<"ListingLocate">
  readonly check: Call<"ListingCheck">
  readonly more: Call<"ListingMore">
  readonly refresh: Call<"ListingRefresh">
  readonly close: Call<"ListingClose">
  readonly freeze: Call<"SelectionFreeze">
  readonly release: Call<"SelectionRelease">
  /** The chosen keys. Folder keys end in `/`; the caller enumerates them at the provider. */
  readonly expand: (selection: Selection) => Effect.Effect<ReadonlyArray<ObjectKey>, ManifestExpired>
  /**
   * Sends a request of ours that may put this object in place or delete it. No copy from before that is shown again, even
   * when Find3r ends first, and none is made of what is read before this ends.
   */
  readonly write: <A, E, R>(
    owner: CacheOwner,
    ref: Pick<ObjectRef, "bucket" | "key">,
    request: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R>
  /** Marks a location and its ancestors stale after our own change. Watched listings reload, coalescing rapid changes. */
  readonly invalidate: (location: Location) => Effect.Effect<void>
  /** As `invalidate`, but a watched listing reloads now rather than waiting for background coalescing. */
  readonly invalidateNow: (location: Location) => Effect.Effect<void>
}

export class ListingUsecase extends Context.Service<ListingUsecase, ListingUsecaseInterface>()(
  "find3r/ListingUsecase"
) {}

/** One loaded row, with its sort key made once when the page arrives. */
interface Entry {
  readonly key: ObjectKey
  readonly name: string
  readonly order: string
  readonly folder: boolean
  readonly size: number
  readonly epoch: number
  /** Empty for a folder. */
  readonly etag: string
}

/** One reading of a location, from its first page on. Rows are only ever appended. */
interface Load {
  readonly entry: Array<Entry>
  /** When the first page arrived. */
  readonly epoch: number
  /** Our own changes, up to the moment when the first page or the copy was asked for. */
  readonly turn: number
  /** Keys the provider sent, hidden markers included. The limits count these. */
  read: number
  cursor: Option.Option<string>
  /** Row numbers by natural name, made once per finished load. Every other order starts from it. */
  byName: Uint32Array | undefined
  /** These are the rows of a copy, from this moment. */
  readonly seen?: Moment
}

/** A location shared by every view of it. */
interface Source {
  /** Its place in `held`. */
  readonly name: string
  readonly target: ListingTarget
  /** The remote as it was when this was opened. Another credential may not see the same rows. */
  readonly owner: CacheOwner
  readonly signal: Signal
  /** One load step, reload or re-sort at a time. */
  readonly gate: Semaphore.Semaphore
  /** Opened whenever the loader may have something to do. */
  readonly wake: Latch.Latch
  readonly view: Set<View>
  load: Load
  /** A reload in progress. The old rows stay visible until it is done. */
  next: Load | undefined
  loaded: boolean
  limit: number
  watching: number
  loader: Fiber.Fiber<void> | undefined
  used: number
  failure: ProviderError | undefined
  crowded: boolean
  /** The last page is in and the rows are being sorted. */
  settling: boolean
  /** Counts our own changes to this location. */
  change: number
  /** Our own change is not in `load` yet, so `open` must not answer from it. */
  stale: boolean
  /** The loader should read again from the first page. */
  dirty: boolean
  /** When the latest change marked this source. */
  changedAt: number
  /** When a background reload last settled. */
  reloadedAt: number | undefined
  /** The reload in progress was started for a change rather than by an explicit request. */
  dirtyReload: boolean
  /** A reload was explicitly forced and waits for the loader. */
  forced: boolean
  /** Completed reloads, so that the first read of an empty folder is still kept. */
  settles: number
  /** The first page of a reload is on its way. */
  reading: boolean
  /** The remote has another credential now. Nobody may be shown this any more. */
  ended: boolean
}

/** What we did to one folder. */
interface Change {
  /** Requests of ours whose answer is still out. */
  pending: number
  /** When one of them last began or ended. */
  turn: number
  /** The owner whose copy is known to be gone. Replaced when one is kept, so that no late drop hides that. */
  gone: { scope?: CacheOwner["scope"] }
}
/** What it took to open a location. Rows that were in memory took neither, and nobody waited for them. */
interface Trip {
  provider: Provider | undefined
  /** Whether they came from their copy. */
  cache: boolean | undefined
}
const outcomeOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "ok"
  return Exit.hasInterrupts(exit) ? "canceled" : "failed"
}
/** One that was given up counts too, or the slowest would be missing. */
const tellTrip = (trip: Trip, start: number) =>
  Effect.fnUntraced(function* (exit: Exit.Exit<unknown, unknown>) {
    const { cache, provider } = trip
    if (provider === undefined || cache === undefined) return
    const attribute = { provider, cache: cache ? "yes" : "no", outcome: outcomeOf(exit) }
    yield* Time(TimeName.LIST, attribute, (yield* Elapsed) - start)
  })

/** Folders whose changes are remembered one by one. */
const remembered = 10_000

interface View {
  readonly listingId: ListingId
  readonly source: Source
  readonly gate: Semaphore.Semaphore
  arrangement: Arrangement
  /** Row numbers in view order. Undefined means every row as loaded. */
  order: Array<number> | Uint32Array | undefined
  /** Empty unless `sorted`. */
  group: ReadonlyArray<ListingGroup>
  /** When the labels in `group` stop being true, because another day begins. */
  until: number
  sorted: boolean
  revision: number
  watching: number
  used: number
  gone: boolean
  /** Somebody was told that a row may still come, and waits for a new revision to ask again. */
  doubted: boolean
}

/** Rows handled between two turns of the event loop. */
const slice = 8_192
/** How often to look whether another day began. A longer sleep would end late on a computer that slept too. */
const tick = 60_000

const emptyLoad = (): Load => ({
  entry: [],
  epoch: 0,
  turn: 0,
  read: 0,
  cursor: Option.none(),
  byName: undefined
})

const isComplete = (source: Source, load: Load) =>
  source.loaded && load.seen === undefined && Option.isNone(load.cursor)
const isFinal = (source: Source, load: Load) => isComplete(source, load) || load.read >= ListingLimit.MAXIMUM

/**
 * The one rule for when rows follow their arrangement: whenever no page is on its way. While pages arrive, and while
 * nobody watches a listing that has more, rows keep the provider's order and there are no groups. A copy is whole from the
 * start.
 */
const isSorted = (source: Source, load: Load) =>
  load.seen !== undefined ||
  isFinal(source, load) ||
  load.read >= source.limit ||
  source.crowded ||
  source.failure !== undefined

const phaseOf = (source: Source): ListingPhase => {
  const load = source.next ?? source.load
  if (source.failure) return ListingPhase.FAILED
  if (source.settling) return ListingPhase.LOADING
  if (load.seen) return source.watching > 0 ? ListingPhase.LOADING : ListingPhase.IDLE
  if (isComplete(source, load)) return ListingPhase.COMPLETE
  if (load.read >= ListingLimit.MAXIMUM) return ListingPhase.FULL
  if (load.read >= source.limit) return ListingPhase.PAUSED
  if (source.crowded) return ListingPhase.CROWDED
  return source.watching > 0 ? ListingPhase.LOADING : ListingPhase.IDLE
}

/** Whether a row that is not there is gone. Rows are also on their way while a reload is due or waits for its start. */
const isFinished = (source: Source) =>
  !source.dirty && !source.stale && !source.reading && FinishedPhase.includes(phaseOf(source))

/** The ETag counts as well, because a selection stands for the objects as they were seen. */
const isSameEntry = (left: Entry | undefined, right: Entry | undefined) =>
  left?.key === right?.key &&
  left?.folder === right?.folder &&
  left?.size === right?.size &&
  left?.epoch === right?.epoch &&
  left?.etag === right?.etag

const fold = (text: string) => text.normalize("NFC").toLowerCase()
const matcher = (filter: string) => {
  const text = fold(filter)
  return text === "" ? () => true : ({ name }: Entry) => fold(name).includes(text)
}

const prefixOf = (target: ListingTarget): string => (target._tag === "Folder" ? target.location.prefix : target.start)

const describe = (key: ObjectKey) => {
  const name = DisplayName(key)
  return { key, name, order: NaturalKey(name) }
}

const toEntry = (target: ListingTarget, page: ObjectPage): ReadonlyArray<Entry> => {
  const folder = page.folder.map((key) => ({ ...describe(key), folder: true, size: 0, epoch: 0, etag: "" }))
  const object = page.object
    // A marker is the folder itself. Offered as an object in a search, choosing it would mean the whole folder.
    .filter(({ key }) => !key.endsWith("/"))
    .map(({ etag, key, modifiedEpoch, size }) => ({
      ...describe(key),
      folder: false,
      size,
      epoch: modifiedEpoch,
      etag
    }))
  return target._tag === "Folder" ? [...folder, ...object] : object
}

/** Calls `visit` for every number below `size` and gives the event loop regular turns. */
const sweep = Effect.fnUntraced(function* (size: number, visit: (index: number) => boolean | void) {
  for (let index = 0; index < size; index++) {
    if (visit(index) === false) return
    if ((index + 1) % slice === 0) yield* Effect.yieldNow
  }
})

/** The numbers below `size` by a text of theirs. */
const byText = (size: number, read: (index: number) => string) =>
  SortIndex(
    Uint32Array.from({ length: size }, (_, index) => index),
    (left, right) => {
      const [first, second] = [read(left), read(right)]
      return first < second ? -1 : first > second ? 1 : 0
    }
  )

/** Row numbers of the first `size` entries that pass the filter, in the order asked for. */
const arranged = Effect.fnUntraced(function* (load: Load, size: number, { field, filter, order }: Arrangement) {
  const { entry } = load
  const by = <A>(read: (item: Entry) => A, missing: A) => {
    return (index: number) => {
      const item = entry[index]
      return item === undefined ? missing : read(item)
    }
  }
  const name = by((item) => item.order, "")
  const base = load.byName?.length === size ? load.byName : yield* byText(size, name)
  load.byName = base

  const matches = matcher(filter)
  const folder: number[] = []
  const object: number[] = []
  yield* sweep(size, (position) => {
    const index = base[position] ?? 0
    const item = entry[index]
    if (item && matches(item)) (item.folder ? folder : object).push(index)
  })
  const sign = order === SortOrder.ASCENDING ? 1 : -1
  if (field === SortField.NAME) {
    return Uint32Array.from(sign > 0 ? [...folder, ...object] : [...folder.reverse(), ...object.reverse()])
  }
  // Rows start in name order and the sort is stable, so equal rows stay by name.
  const value = new Float64Array(size)
  if (field === SortField.KIND) {
    // Almost always a few kinds, but every row may have one of its own.
    const label: string[] = []
    const numberOf = new Map<string, number>()
    yield* sweep(size, (index) => {
      const text = KindLabel(entry[index]?.name ?? "")
      const known = numberOf.get(text) ?? label.length
      if (known === label.length) {
        numberOf.set(text, known)
        label.push(text)
      }
      value[index] = known
    })
    const sorted = yield* byText(label.length, (index) => label[index] ?? "")
    const rank = new Uint32Array(label.length)
    yield* sweep(label.length, (at) => void (rank[sorted[at] ?? 0] = at))
    yield* sweep(size, (index) => void (value[index] = rank[value[index] ?? 0] ?? 0))
  } else {
    const read = by((item) => (field === SortField.SIZE ? item.size : item.epoch), 0)
    yield* sweep(size, (index) => void (value[index] = read(index)))
  }
  const sorted = yield* SortIndex(
    Uint32Array.from(object),
    (left, right) => sign * ((value[left] ?? 0) - (value[right] ?? 0))
  )
  const result = new Uint32Array(folder.length + sorted.length)
  result.set(folder)
  result.set(sorted, folder.length)
  return result
})

const unsorted = {
  order: undefined,
  group: [],
  until: Number.POSITIVE_INFINITY,
  sorted: false
} satisfies Pick<View, "order" | "group" | "until" | "sorted">

const renewed = ({ revision }: View) =>
  ({ revision: revision + 1, doubted: false }) satisfies Pick<View, "revision" | "doubted">

const rowCount = (view: View) => (view.order ?? view.source.load.entry).length
const entryAt = ({ order, source }: View, offset: number) => source.load.entry[order ? (order[offset] ?? -1) : offset]

const make = Effect.fnUntraced(function* (cache: number) {
  const remote = yield* RemoteRepository
  const object = yield* ObjectRepository
  const kept = yield* CacheRepository
  const random = yield* SecureRandom.SecureRandom
  const zone = yield* DateTime.CurrentTimeZone
  const scope = yield* Effect.scope
  const held = new Map<string, Source>()
  const opened = new Map<ListingId, View>()
  const manifest = yield* MakeManifest

  // One per source on top of its rows, so that empty folders are not free.
  const weight = ({ load, next }: Source) => 1 + load.entry.length + (next?.entry.length ?? 0)

  const snapshot = (view: View): Listing => {
    const { source } = view
    return {
      listingId: view.listingId,
      revision: Revision.make(view.revision),
      target: source.target,
      arrangement: view.arrangement,
      phase: phaseOf(source),
      rowCount: rowCount(view),
      loadedCount: source.load.entry.length,
      complete: isComplete(source, source.load) && !source.settling,
      sorted: view.sorted,
      group: view.group,
      failure: source.failure ?? null,
      ...(source.load.seen ? { seen: source.load.seen } : {})
    }
  }

  /** Tells listings that stopped for lack of room to try again. */
  const makeRoom = Effect.sync(() => {
    for (const source of held.values()) {
      if (!source.crowded) continue
      source.crowded = false
      source.wake.openUnsafe()
    }
  })

  const dropView = (view: View) => {
    view.gone = true
    opened.delete(view.listingId)
    view.source.view.delete(view)
    return view.source.signal.bump
  }

  /** Makes room for `count` rows by dropping unwatched locations, oldest first. False when only watched ones remain. */
  const admit = Effect.fnUntraced(function* (count: number, keep: Source) {
    let total = count
    for (const source of held.values()) total += weight(source)
    const idle = Array.from(held)
      .filter(([, source]) => source.watching === 0 && source !== keep)
      .sort(([, left], [, right]) => left.used - right.used)
    for (const [name, source] of idle) {
      if (total <= cache) break
      total -= weight(source)
      yield* expire(name, source)
    }
    return total <= cache
  })

  /** Ends a location for everybody who has it open. */
  const expire = (name: string, source: Source) =>
    Effect.suspend(() => {
      held.delete(name)
      return Effect.forEach(Array.from(source.view), dropView, { discard: true })
    })

  /** As `expire`, also for whoever is only about to open it. */
  const end = (name: string, source: Source) =>
    Effect.suspend(() => {
      source.ended = true
      return expire(name, source)
    })

  const fetch = Effect.fnUntraced(function* ({ owner, target }: Source, cursor: Option.Option<string>) {
    const { bucket, remoteId } = target.location
    const connection = yield* remote.connect(remoteId)
    if (connection.endpoint !== owner.endpoint) {
      return yield* new ProviderError({
        reason: ProviderReason.UNREACHABLE,
        detail: "The remote now points to another server. Open the location again.",
        status: null
      })
    }
    if (connection.scope !== owner.scope) {
      for (const [name, source] of held) if (source.owner === owner) yield* end(name, source)
      return yield* new ProviderError({
        reason: ProviderReason.UNREACHABLE,
        detail: "The remote has another credential now. Open the location again.",
        status: null
      })
    }
    return yield* object.page(connection, {
      bucket,
      prefix: KeyPrefix.make(prefixOf(target)),
      delimiter: target._tag === "Folder",
      ...(Option.isSome(cursor) ? { cursor: cursor.value } : {})
    })
  })

  const append = (source: Source, load: Load, page: ObjectPage) => {
    const from = load.entry.length
    for (const entry of toEntry(source.target, page)) load.entry.push(entry)
    load.read += page.object.length + page.folder.length
    load.cursor = page.cursor
    if (load !== source.load) return
    for (const view of source.view) extend(view, from)
  }

  /** Adds newly loaded rows to a filtered view. Rows already shown keep their offsets. */
  const extend = (view: View, from: number) => {
    const { order } = view
    if (!Array.isArray(order)) return
    const matches = matcher(view.arrangement.filter)
    const { entry } = view.source.load
    for (let index = from; index < entry.length; index++) {
      const item = entry[index]
      if (item && matches(item)) order.push(index)
    }
  }

  /** The order and the groups of a view over the first `size` rows of a load. */
  const orderOf = Effect.fnUntraced(function* (
    load: Load,
    size: number,
    arrangement: Arrangement,
    sorted: boolean
  ): Effect.fn.Return<Pick<View, "order" | "group" | "until">> {
    if (sorted) {
      const order = yield* arranged(load, size, arrangement)
      return yield* GroupIndex(order, load.entry, arrangement, yield* Clock.currentTimeMillis, zone)
    }
    const none = { group: [], until: Number.POSITIVE_INFINITY }
    if (arrangement.filter === "") return { order: undefined, ...none }
    const matches = matcher(arrangement.filter)
    const found: number[] = []
    yield* sweep(size, (index) => {
      const item = load.entry[index]
      if (item && matches(item)) found.push(index)
    })
    return { order: found, ...none }
  })

  const hasSameRow = Effect.fnUntraced(function* ({ entry: left }: Load, { entry: right }: Load) {
    if (left.length !== right.length) return false
    let same = true
    yield* sweep(left.length, (index) => (same = isSameEntry(left[index], right[index])))
    return same
  })

  const hasSameOrder = Effect.fnUntraced(function* (left: View["order"], right: View["order"]) {
    if (left === undefined || right === undefined || left.length !== right.length) return false
    let same = true
    yield* sweep(left.length, (index) => (same = left[index] === right[index]))
    return same
  })

  /**
   * Puts a view in its arrangement, or back in provider order, and gives it a new revision. With `keep` it gets one
   * only if a row moved, so that a selection outlives new labels.
   */
  const arrange = (view: View, keep = false) =>
    view.gate.withPermit(
      Effect.gen(function* () {
        for (;;) {
          const { arrangement, revision, source } = view
          const { load } = source
          const size = load.entry.length
          const sorted = isSorted(source, load)
          const next = yield* orderOf(load, size, arrangement, sorted)
          const same = keep && (yield* hasSameOrder(view.order, next.order))
          // The rows or the wish changed while this yielded.
          if (source.load !== load || view.arrangement !== arrangement || isSorted(source, load) !== sorted) continue
          if (sorted && load.entry.length !== size) continue
          // `same` was found by comparing with an order that a finished load has replaced since.
          if (keep && view.revision !== revision) continue
          Object.assign(view, { ...next, sorted, ...(same ? {} : renewed(view)) })
          if (!sorted) extend(view, size)
          return
        }
      })
    )

  /** Sorts what is not sorted yet and should be, or the other way round. Every other view keeps its revision. */
  const align = (source: Source) =>
    Effect.suspend(() => {
      const wish = isSorted(source, source.load)
      const wrong = Array.from(source.view).filter(({ sorted }) => sorted !== wish)
      return Effect.forEach(wrong, (view) => arrange(view), { discard: true })
    })

  /** Names the days of a view anew when another one has begun since they were named. */
  const redate = Effect.fnUntraced(function* (view: View) {
    if ((yield* Clock.currentTimeMillis) < view.until) return
    yield* arrange(view, true)
    yield* view.source.signal.bump
  })

  /** Runs while the view is watched. One that shows no days waits here for nothing but its next change. */
  const followDay = (view: View) =>
    Effect.gen(function* () {
      const seen = view.source.signal.now()
      const rest = view.until - (yield* Clock.currentTimeMillis)
      yield* rest === Number.POSITIVE_INFINITY ? view.source.signal.after(seen) : Effect.sleep(Math.min(rest, tick))
      yield* redate(view)
    }).pipe(Effect.forever)

  /**
   * Ends a load. The orders of a finished reload are worked out beside the old rows, then the rows and the orders of
   * every view change in one step, so nobody ever reads new rows at old offsets. When it found the same rows, nothing
   * changes but their age, so that no client loads or checks them again.
   */
  const settle = (source: Source) =>
    Effect.gen(function* () {
      const load = source.next ?? source.load
      const sorted = isSorted(source, load)
      if (load === source.load && !sorted) return
      source.settling = true
      const reloaded = load !== source.load
      const same = reloaded && (yield* hasSameRow(source.load, load))
      if (same) {
        const { byName } = source.load
        source.load = { ...load, byName: byName ?? load.byName }
        source.next = undefined
        source.settling = false
        for (const view of source.view) if (view.doubted) Object.assign(view, renewed(view))
        // Identical rows need no new copy. An open read, the first read of an empty folder, still keeps one.
        if (source.watching === 0 && source.settles === 0) yield* keep(source)
        yield* align(source)
      } else {
        const ready = new Map<View, Pick<View, "arrangement" | "order" | "group" | "until">>()
        for (;;) {
          // Views may be opened or rearranged while others are being sorted, so it looks again until none is left.
          const late = Array.from(source.view).find((view) => ready.get(view)?.arrangement !== view.arrangement)
          if (!late) break
          const { arrangement } = late
          ready.set(late, { arrangement, ...(yield* orderOf(load, load.entry.length, arrangement, sorted)) })
        }
        // From here to the end nothing yields. A view left for later would show new rows under its old revision.
        source.load = load
        source.next = undefined
        source.settling = false
        for (const view of source.view) Object.assign(view, { ...ready.get(view), sorted, ...renewed(view) })
        yield* keep(source)
      }
      if (reloaded) source.settles++
      if (reloaded && (source.dirtyReload || source.dirty)) {
        source.dirtyReload = false
        source.reloadedAt = yield* Clock.currentTimeMillis
      }
    }).pipe(Effect.uninterruptible)

  const nameOf = ({ bucket, prefix, remoteId }: Pick<Location, "bucket" | "remoteId"> & { readonly prefix: string }) =>
    JSON.stringify([remoteId, bucket, prefix])
  /** The latest last. */
  const changed = new Map<string, Change>()
  /** Counts what is noted in `changed`. */
  let turn = 0
  /** The latest turn that was forgotten. It stands for every folder that is not in `changed`. */
  let floor = 0
  /** Whether what was asked for at that moment holds all that we did to the folder. */
  const isCurrent = (location: Parameters<typeof nameOf>[0], { turn }: Pick<Load, "turn">) => {
    const change = changed.get(nameOf(location))
    return change ? change.pending === 0 && change.turn <= turn : floor <= turn
  }
  /** What another look may show. A copy from before a request of ours is not. */
  const isShown = ({ load, loaded, stale, target }: Source) =>
    loaded && !stale && (!load.seen || isCurrent(target.location, load))
  /**
   * Whose copies there may be. Those of an earlier credential were wiped with it. A job may go on with one, but what it
   * changes are the folders of the present credential.
   */
  const known = new Map<RemoteId, CacheOwner>()

  /** Keeps a copy of a folder for the next start, once it is read as far as anybody gets without asking for more. */
  const keep = (source: Source) =>
    Effect.suspend(() => {
      const { limit, load, name, owner, stale, target } = source
      const { entry, epoch, read } = load
      const complete = isComplete(source, load)
      const isRead = limit === ListingLimit.PAUSE && (complete || read >= limit)
      if (target._tag !== "Folder" || stale || load.seen || !isRead) return Effect.void
      // Somebody else may have read the folder anew since this was evicted.
      if (held.get(name) !== source || !isCurrent(target.location, load)) return Effect.void
      const { bucket, prefix } = target.location
      const change = changed.get(nameOf(target.location))
      if (change) change.gone = {}
      return kept.listing.save(owner, [bucket, prefix], { seen: epoch, read, row: entry.slice() })
    })

  /** Shows the copy of an earlier look, if there is one. The provider is asked as soon as somebody watches. */
  const recall = Effect.fnUntraced(function* (source: Source) {
    const { owner, target } = source
    if (target._tag !== "Folder") return false
    const { bucket, prefix } = target.location
    const asked = { turn }
    const change = changed.get(nameOf(target.location))
    if ((change && change.gone.scope === owner.scope) || !isCurrent(target.location, asked)) return false
    const copy = yield* kept.listing.read(owner, [bucket, prefix])
    if (Option.isNone(copy)) return false
    const { read, row, seen } = copy.value
    if (!(yield* admit(row.length, source))) return false
    const load = {
      ...emptyLoad(),
      ...asked,
      read,
      epoch: seen,
      seen: yield* Effect.provideService(ToMoment(seen), DateTime.CurrentTimeZone, zone)
    }
    yield* sweep(row.length, (index) => {
      const one = row[index]
      if (one) load.entry.push({ ...one, ...describe(one.key) })
    })
    source.load = load
    source.loaded = true
    source.dirty = true
    return true
  })

  /**
   * Notes that a request of ours begins (1) or ends (-1) in a folder, or that something was changed there (0). It counts
   * for all folders above as well, which may appear or go with it.
   */
  const note = (remoteId: RemoteId, { bucket, prefix }: Pick<Location, "bucket" | "prefix">, pending: -1 | 0 | 1) =>
    Effect.suspend(() => {
      turn++
      const part = prefix.split("/").slice(0, -1)
      const above = [...part, ""].map((_, count) =>
        part
          .slice(0, count)
          .map((one) => `${one}/`)
          .join("")
      )
      const owner = known.get(remoteId)
      // All are noted before the first drop yields.
      const due = above.flatMap((prefix) => {
        const name = nameOf({ bucket, prefix, remoteId })
        const change = changed.get(name) ?? { pending: 0, turn, gone: {} }
        changed.delete(name)
        changed.set(name, change)
        change.pending += pending
        change.turn = turn
        const { gone } = change
        // A job may change a folder many thousand times, and only the first one finds a copy.
        return owner && gone.scope !== owner.scope ? [{ gone, owner, prefix }] : []
      })
      for (const [name, change] of changed) {
        if (changed.size <= remembered) break
        if (change.pending > 0) continue
        floor = Math.max(floor, change.turn)
        changed.delete(name)
      }
      return Effect.forEach(
        due,
        ({ gone, owner, prefix }) =>
          Effect.andThen(
            kept.listing.drop(owner, [bucket, prefix]),
            Effect.sync(() => (gone.scope = owner.scope))
          ),
        { discard: true }
      )
    })

  /** Reads again from the first page. Holds `gate`. On failure the old rows stay. */
  const restart = Effect.fnUntraced(function* (source: Source, background = false) {
    const { change } = source
    const asked = { turn }
    source.dirty = false
    source.forced = false
    source.dirtyReload = background
    source.reading = true
    const page = yield* fetch(source, Option.none()).pipe(
      // Whoever comes next still has to read it.
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          source.dirty = true
          source.dirtyReload = false
        })
      ),
      Effect.ensuring(Effect.sync(() => (source.reading = false))),
      Effect.tapError((error) =>
        Effect.suspend(() => {
          source.next = undefined
          source.failure = toFailure(error)
          source.dirtyReload = false
          return Effect.andThen(align(source), source.signal.bump)
        })
      )
    )
    yield* admit(page.object.length + page.folder.length, source)
    const load = { ...emptyLoad(), ...asked, epoch: yield* Clock.currentTimeMillis }
    const shown = source.load.entry.length
    source.loaded = true
    source.failure = undefined
    source.crowded = false
    source.stale = source.change !== change
    source.dirty = source.stale
    source.next = load
    append(source, load, page)
    // A copy that nobody may be shown any more does not stay until the end of a long reload.
    const long =
      Option.isSome(load.cursor) &&
      source.watching > 0 &&
      shown > load.entry.length &&
      isShown({ ...source, stale: false })
    if (!long) yield* settle(source)
    // The loader may rest after a failure, and there may be more pages.
    source.wake.openUnsafe()
    yield* source.signal.bump
  })

  const toFailure = (error: Effect.Error<ReturnType<typeof fetch>>) => {
    if (error._tag === "ProviderError") return error
    const detail = error._tag === "RemoteNotFound" ? "The remote was removed." : error.detail
    return new ProviderError({ reason: ProviderReason.UNREACHABLE, detail, status: null })
  }

  /** One page, or one reload. False when there is nothing to do. */
  const advance = (source: Source) =>
    source.gate.withPermit(
      Effect.gen(function* () {
        source.wake.closeUnsafe()
        const load = source.next ?? source.load
        // Nothing is ever added to a copy. It is read again from the start, for which it is due.
        if (source.watching > 0 && !load.seen && phaseOf(source) === ListingPhase.LOADING) {
          // Pages are appended, so rows go back to the provider's order until the load ends.
          if (load === source.load) {
            const sorted = Array.from(source.view).some((view) => view.sorted)
            yield* align(source)
            // Said before the next page is asked for, so that no client counts groups that are gone.
            if (sorted) yield* source.signal.bump
          }
          if (!(yield* admit(ListingLimit.PAGE, source))) {
            // The old rows make room for the ones that replace them.
            if (source.next) yield* settle(source)
            else {
              source.crowded = true
              yield* align(source)
            }
            yield* source.signal.bump
            return true
          }
          const page = yield* Effect.result(fetch(source, load.cursor))
          if (Result.isFailure(page)) {
            source.next = undefined
            source.failure = toFailure(page.failure)
            source.dirtyReload = false
            yield* align(source)
          } else {
            append(source, load, page.success)
            if (phaseOf(source) !== ListingPhase.LOADING) yield* settle(source)
          }
          yield* source.signal.bump
          return true
        }
        if (!source.dirty) return false
        if ((yield* restartDelay(source)) > 0) return false
        yield* Effect.ignore(restart(source, true))
        return true
      })
    )

  /** How long a background reload still waits, and zero when it may start now. */
  const restartDelay = Effect.fnUntraced(function* (source: Source) {
    if (source.forced || source.reloadedAt === undefined) return 0
    const now = yield* Clock.currentTimeMillis
    const quiet = source.changedAt + ListingLimit.REFRESH_QUIET_MILLIS - now
    const max = source.reloadedAt + ListingLimit.REFRESH_MAX_MILLIS - now
    return Math.max(0, Math.min(quiet, max))
  })

  /** Runs until the last watcher leaves. */
  const load = (source: Source) =>
    Effect.gen(function* () {
      for (;;) {
        if (yield* advance(source)) {
          yield* Effect.yieldNow
          continue
        }
        if (source.dirty && source.watching > 0 && !source.settling) {
          const delay = yield* restartDelay(source)
          if (delay > 0) {
            yield* Effect.timeoutOption(source.wake.await, delay)
            continue
          }
        }
        yield* source.wake.await
      }
    })

  const enter = (view: View) =>
    Effect.gen(function* () {
      const { source } = view
      const wasWatching = source.watching > 0
      view.watching++
      source.watching++
      if (!wasWatching && source.dirty) source.forced = true
      source.wake.openUnsafe()
      yield* source.signal.bump
      source.loader ??= yield* Effect.forkIn(Watched(FaultSource.LISTING)(load(source)), scope)
    })

  const leave = (view: View) =>
    Effect.gen(function* () {
      const { source } = view
      const now = yield* Clock.currentTimeMillis
      view.watching--
      view.used = now
      source.watching--
      source.used = now
      if (source.watching > 0) return
      const { loader } = source
      source.loader = undefined
      // Not awaited: a sort in progress finishes first, and the watcher need not wait for it.
      if (loader) yield* Effect.forkIn(Fiber.interrupt(loader), scope)
      // Half a reload is worth nothing later. The rows before it are still there.
      if (source.next && !source.settling) {
        source.next = undefined
        source.dirty = true
        source.dirtyReload = false
        source.forced = true
      }
      source.wake.openUnsafe()
      yield* source.signal.bump
      yield* makeRoom
    })

  const find = (listingId: ListingId) =>
    Effect.gen(function* () {
      const view = opened.get(listingId)
      if (!view) return yield* new ListingExpired({ listingId })
      view.used = yield* Clock.currentTimeMillis
      view.source.used = view.used
      return view
    })
  /**
   * The only way to read rows for a client. The revision is compared and the rows are read in one step, because any
   * `yield*` in between may let another request or a finished load change them.
   */
  const isExact = (view: View, revision: Revision) =>
    view.revision === revision
      ? Effect.void
      : Effect.fail(new RevisionStale({ listingId: view.listingId, current: view.revision }))

  /** Waits until the rows are no copy any more. The caller counts as a watcher, or nobody might read them again. */
  const settled = (view: View, revision: Revision) =>
    Effect.acquireUseRelease(
      enter(view),
      () =>
        Effect.gen(function* () {
          const { listingId, source } = view
          for (;;) {
            const now = source.signal.now()
            if (view.gone) return yield* new ListingExpired({ listingId })
            yield* isExact(view, revision)
            if (!source.load.seen) return
            if (source.failure) return yield* source.failure
            yield* source.signal.after(now)
          }
        }),
      () => leave(view)
    )

  const readExact = <A>(listingId: ListingId, revision: Revision, read: (view: View) => A) =>
    Effect.flatMap(find(listingId), (view) => Effect.map(isExact(view, revision), () => read(view)))

  const toRow = (entry: Entry) =>
    Effect.gen(function* () {
      const { key, name } = entry
      const addressable = IsAddressable(key)
      if (entry.folder) return { kind: RowKind.FOLDER, key, name, addressable } satisfies Row
      const modified = yield* ToMoment(entry.epoch)
      return {
        kind: RowKind.OBJECT,
        key,
        name,
        addressable,
        size: entry.size,
        modified,
        label: KindLabel(name)
      } satisfies Row
    }).pipe(Effect.provideService(DateTime.CurrentTimeZone, zone))

  /** The rows of a location, as they are held, from their copy or from the provider. */
  const sourceOf: (target: ListingTarget, trip: Trip) => Effect.Effect<Source, Effect.Error<ReturnType<typeof fetch>>> =
    Effect.fnUntraced(function* (target, trip) {
      const { bucket, remoteId } = target.location
      const { endpoint, provider, scope: own } = yield* remote.connect(remoteId)
      trip.provider = provider
      const owner: CacheOwner = { remoteId, endpoint, ...(own === undefined ? {} : { scope: own }) }
      known.set(remoteId, owner)
      // What another credential saw is not for this one.
      for (const [name, source] of held) {
        if (source.owner.remoteId === remoteId && source.owner.scope !== own) yield* end(name, source)
      }
      const now = yield* Clock.currentTimeMillis
      for (const view of Array.from(opened.values())) {
        if (view.watching === 0 && now - view.used > JobLimit.PLAN_MILLIS) yield* dropView(view)
      }

      const name = [target._tag, remoteId, endpoint, own ?? "", bucket, prefixOf(target)].join("\n")
      const source: Source = held.get(name) ?? {
        name,
        target,
        owner,
        signal: yield* MakeSignal,
        gate: yield* Semaphore.make(1),
        wake: yield* Latch.make(),
        view: new Set(),
        load: emptyLoad(),
        next: undefined,
        loaded: false,
        limit: ListingLimit.PAUSE,
        watching: 0,
        loader: undefined,
        used: now,
        failure: undefined,
        crowded: false,
        settling: false,
        change: 0,
        stale: false,
        dirty: false,
        changedAt: 0,
        reloadedAt: undefined,
        dirtyReload: false,
        forced: false,
        settles: 0,
        reading: false,
        ended: false
      }
      held.set(name, source)
      source.used = now
      // A copy is there to be shown at once, and not after the reload that holds the gate meanwhile.
      const reading =
        source.load.seen && isShown(source)
          ? Effect.void
          : source.gate.withPermit(
              Effect.gen(function* () {
                if (isShown(source)) return
                trip.cache = !source.loaded && !source.stale && (yield* recall(source))
                if (!trip.cache) yield* restart(source)
              })
            )
      const read = yield* Effect.result(reading)
      // The credential may have changed while this waited. What the old one saw, or was refused, is not for whoever asks
      // now.
      const after = yield* remote.connect(remoteId)
      if (source.ended || after.scope !== own || after.endpoint !== endpoint) return yield* sourceOf(target, trip)
      return Result.isFailure(read) ? yield* read.failure : source
    })
  /** Whether a source that was waited for is still the one to show. */
  const isOutdated = (source: Source) => {
    // It may have been evicted, and somebody else may have opened the same location since.
    const now = held.get(source.name)
    return source.ended || (now && now !== source) || (source.load.seen && !isShown(source))
  }

  const markLocation = (location: Location, force: boolean) =>
    Effect.gen(function* () {
      const { bucket, remoteId, ...rest } = location
      const now = yield* Clock.currentTimeMillis
      // A listing may be open under another spelling of the folder. Reading one again for nothing does no harm.
      const prefix = NormalKey(rest.prefix)
      const affected: Source[] = []
      for (const source of held.values()) {
        const { location: held } = source.target
        if (held.remoteId !== remoteId || held.bucket !== bucket) continue
        const own = NormalKey(prefixOf(source.target))
        const inside = prefix.startsWith(own)
        if (!inside && !(source.target._tag === "Search" && own.startsWith(prefix))) continue
        source.change++
        source.stale = true
        source.dirty = true
        source.changedAt = now
        if (force) source.forced = true
        affected.push(source)
      }
      // A reload in the middle of our change may have kept what it saw.
      yield* note(remoteId, { bucket, ...rest }, 0)
      for (const source of affected) source.wake.openUnsafe()
    })

  return ListingUsecase.of({
    open: Effect.fn("Listing.open")(function* ({ arrangement, target }) {
      const trip: Trip = { provider: undefined, cache: undefined }
      yield* Effect.addFinalizer(tellTrip(trip, yield* Elapsed))
      const listingId = ListingId.make(yield* random.uuidV4())
      const gate = yield* Semaphore.make(1)
      const now = yield* Clock.currentTimeMillis
      let source = yield* sourceOf(target, trip)
      // From the last look at this to the view nothing yields.
      while (isOutdated(source)) source = yield* sourceOf(target, trip)
      held.set(source.name, source)
      if (now - source.load.epoch > ListingLimit.REVALIDATE_MILLIS) {
        source.dirty = true
        source.wake.openUnsafe()
      }
      const view: View = {
        listingId,
        source,
        gate,
        arrangement,
        ...unsorted,
        revision: 0,
        watching: 0,
        used: now,
        gone: false,
        doubted: false
      }
      opened.set(listingId, view)
      source.view.add(view)
      yield* arrange(view)
      return snapshot(view)
    }, Effect.scoped),

    watch: ({ listingId }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const view = yield* find(listingId)
          yield* Effect.acquireRelease(enter(view), () => leave(view))
          yield* redate(view)
          yield* Effect.forkScoped(Watched(FaultSource.LISTING)(followDay(view)))
          return Follow(
            view.source.signal,
            Effect.suspend(() =>
              view.gone ? new ListingExpired({ listingId }) : Effect.succeed({ value: snapshot(view), last: false })
            ),
            0
          )
        })
      ),

    window: Effect.fn("Listing.window")(function* ({ limit, listingId, offset, revision }) {
      const entry = yield* readExact(listingId, revision, (view) => {
        const entry: Entry[] = []
        for (let index = offset; index < Math.min(offset + limit, rowCount(view)); index++) {
          const item = entryAt(view, index)
          if (item) entry.push(item)
        }
        return entry
      })
      const row: Row[] = []
      for (const item of entry) {
        // Formatting a date costs far more than the rest of a row.
        if (row.length > 0 && row.length % 50 === 0) yield* Effect.yieldNow
        row.push(yield* toRow(item))
      }
      return { listingId, revision, offset, row }
    }),

    arrange: Effect.fn("Listing.arrange")(function* ({ arrangement, listingId }) {
      const view = yield* find(listingId)
      if (SameArrangement(view.arrangement, arrangement)) {
        // It may be in the middle of being sorted that way. The rows it has then are the answer to this one too.
        yield* view.gate.withPermit(Effect.void)
        yield* redate(view)
        return snapshot(view)
      }
      view.arrangement = arrangement
      yield* arrange(view)
      yield* view.source.signal.bump
      return snapshot(view)
      // A caller who goes must not leave the old order under the name of the new one.
    }, Effect.uninterruptible),

    locate: Effect.fn("Listing.locate")(function* ({ listingId, revision, seek }) {
      // Both taken at once, so a change while this yields cannot mix two orders.
      const { entry, order } = yield* readExact(listingId, revision, ({ order, source }) => ({
        order,
        entry: source.load.entry
      }))
      const wanted = seek._tag === "Name" ? fold(seek.name) : seek.key
      let found: number | null = null
      yield* sweep((order ?? entry).length, (offset) => {
        const item = entry[order ? (order[offset] ?? -1) : offset]
        const hit = seek._tag === "Name" ? item && fold(item.name).startsWith(wanted) : item?.key === wanted
        if (hit) found = offset
        return !hit
      })
      return { listingId, revision, offset: found }
    }),

    check: Effect.fn("Listing.check")(function* ({ key, listingId, revision }) {
      const { entry, finished, order } = yield* readExact(listingId, revision, (view) => {
        const finished = isFinished(view.source)
        const { entry, seen } = view.source.load
        view.doubted ||= !finished && !seen
        // A row of a copy may be another object by now, so none counts as found.
        return { order: seen ? [] : view.order, entry, finished }
      })
      const wanted = new Set<string>(key)
      const found = new Map<string, number>()
      yield* sweep((order ?? entry).length, (offset) => {
        const item = entry[order ? (order[offset] ?? -1) : offset]
        if (item && wanted.delete(item.key)) found.set(item.key, offset)
        return wanted.size > 0
      })
      return { listingId, revision, offset: key.map((one) => found.get(one) ?? null), finished }
    }),

    more: Effect.fn("Listing.more")(function* ({ listingId }) {
      const view = yield* find(listingId)
      const { source } = view
      if (phaseOf(source) !== ListingPhase.PAUSED) return snapshot(view)
      source.limit = ListingLimit.MAXIMUM
      source.wake.openUnsafe()
      yield* source.signal.bump
      return snapshot(view)
    }),

    refresh: Effect.fn("Listing.refresh")(function* ({ listingId }) {
      const view = yield* find(listingId)
      yield* view.source.gate.withPermit(restart(view.source))
      view.source.wake.openUnsafe()
      return snapshot(view)
    }),

    close: Effect.fn("Listing.close")(function* ({ listingId }) {
      const view = opened.get(listingId)
      if (view) yield* dropView(view)
    }),

    freeze: Effect.fn("Listing.freeze")(function* ({ listingId, range, revision }) {
      const manifestId = ManifestId.make(yield* random.uuidV4())
      const view = yield* find(listingId)
      yield* isExact(view, revision)
      if (view.source.load.seen) yield* settled(view, revision)
      const { key, ...frozen } = yield* readExact(listingId, revision, (view) => {
        const key: ObjectKey[] = []
        let [folderCount, size] = [0, 0]
        const count = rowCount(view)
        const start = Math.min(range?.start ?? 0, count)
        for (let offset = start; offset < Math.min(range?.end ?? count, count); offset++) {
          const item = entryAt(view, offset)
          // Never skipped: the rows after it would then answer to other offsets than the client highlights.
          if (!item) break
          key.push(item.key)
          size += item.size
          if (item.folder) folderCount++
        }
        return {
          key,
          manifestId,
          listingId,
          revision,
          start,
          end: start + key.length,
          count: key.length,
          folderCount,
          size,
          moreExist: !isComplete(view.source, view.source.load)
        }
      })
      yield* manifest.keep(manifestId, key)
      return frozen
    }),

    release: ({ manifestId }) => manifest.drop(manifestId),

    expand: Effect.fn("Listing.expand")(function* (selection) {
      if (selection._tag === "Pick") return selection.key
      const { manifestId } = selection
      const found = yield* manifest.take(manifestId)
      if (Option.isNone(found)) return yield* new ManifestExpired({ manifestId })
      const except = new Set(selection.except)
      return found.value.filter((key) => !except.has(key))
    }),

    write: (owner, { bucket, key }, request) => {
      const place = { bucket, prefix: ParentPrefix(key) }
      const { remoteId } = owner
      return Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (!known.has(remoteId)) known.set(remoteId, owner)
          return note(remoteId, place, 1)
        }),
        () => request,
        () => note(remoteId, place, -1)
      )
    },

    invalidate: (location) => markLocation(location, false),
    invalidateNow: (location) => markLocation(location, true)
  })
})

/** Holds at most `cache` rows across every listing. */
export const ListingUsecaseFrom = (cache: number) => Layer.effect(ListingUsecase, make(cache))

export const ListingUsecaseLayer = ListingUsecaseFrom(ListingLimit.CACHE)
