import { DateTime, Effect, Layer, Option, Redacted, Stream } from "effect"
import { SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { S3Memory } from "@/server/adapter/s3.memory.adapter"
import { CacheMemoryRepositoryLayer } from "@/server/repository/cache.memory.repository"
import { ObjectMemoryLayer } from "@/server/repository/object.memory.repository"
import { ObjectRepository } from "@/server/repository/object.repository"
import { RemoteMemoryFrom } from "@/server/repository/remote.memory.repository"
import { DescribePreview } from "@/server/usecase/bound.usecase"
import { ListingUsecase, ListingUsecaseLayer } from "@/server/usecase/listing.usecase"
import { GroupField, ListingLimit, ListingPhase, RowKind, SortField, SortOrder } from "@/shared/config/listing.config"
import { Addressing, Provider, RemoteState } from "@/shared/config/remote.config"
import { BucketName, DisplayKey, EncodeKey, FolderPrefix, KeyPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ListingTarget, type Arrangement, type Listing } from "@/shared/dto/listing.dto"
import type { Location, Row } from "@/shared/dto/object.dto"
import { RemoteId, type Remote } from "@/shared/dto/remote.dto"

import type { Line, World } from "./parity"

const zone = "Asia/Bangkok"
const zoneMillis = 7 * 60 * 60 * 1_000
/** A Friday morning. Only the recorder needs it, because what it records are labels. */
const now = Date.parse("2026-08-14T10:00:00+07:00")

export const Home = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
export const Office = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d22")
export const Bucket = {
  PHOTO: BucketName.make("photo"),
  ARCHIVE: BucketName.make("archive"),
  PAPER: BucketName.make("paper")
} as const

const settingOf = (id: RemoteId, name: string, endpoint: string) => ({
  id,
  name,
  provider: Provider.MINIO,
  endpoint,
  region: "us-east-1",
  addressing: Addressing.PATH,
  bucket: []
})
const home = settingOf(Home, "Home NAS", "https://nas.test")
const office = settingOf(Office, "Office", "https://office.test")
const readyOf = (setting: typeof home): Remote => ({
  state: RemoteState.READY,
  id: setting.id,
  setting,
  hasSecret: true,
  warning: []
})

interface Item {
  readonly key: string
  readonly size: number
  /** Local time in `zone`. */
  readonly modified: string
  readonly text?: string
  readonly pixel?: { readonly width: number; readonly height: number }
}
const item = (key: string, size: number, modified: string, more: Pick<Item, "text" | "pixel"> = {}): Item => ({
  key,
  size,
  modified,
  ...more
})
const textItem = (key: string, text: string, modified: string) => item(key, text.length, modified, { text })
const day = "2026-08-14 08:00"

/** At least one row in every size, and on both sides of every border between days. */
const photo: ReadonlyArray<Item> = [
  item("9 nine.txt", 100_000, "2026-08-14 00:00"),
  item("10 ten.txt", 99_999, "2026-08-13 23:59"),
  item("album/one.jpg", 1_000, day),
  item("beach.jpg", 2_400_000, "2026-08-07 00:00"),
  item("sunset.png", 12_000_000, "2026-08-06 23:59"),
  item("clip.mp4", 1_500_000_000, "2026-07-15 00:00"),
  item("song.mp3", 8_200_000, "2026-07-14 23:59"),
  item("guide.pdf", 640_000, "2026-03-02 09:30"),
  item("รายงาน.pdf", 48_000_000, "2024-02-01 12:00"),
  item("เอกสาร.docx", 31_000, "2001-05-05 05:05"),
  item("backup.zip", 240_000_000, "2025-12-31 23:59"),
  item("data.json", 512, day),
  textItem("Éclair.txt", "Butter and sugar.", day),
  textItem("notes.txt", "Bring the red umbrella.", day),
  // The clock of the server that wrote it is ahead.
  item("empty", 0, "2026-08-15 00:00")
]
const trip: ReadonlyArray<Item> = [
  item("trip/day/one.txt", 5, day),
  item("trip/sun.jpg", 10_000, day, { pixel: { width: 64, height: 48 } }),
  item("trip/sea.jpg", 20_000, day, { pixel: { width: 64, height: 48 } }),
  textItem("trip/log.txt", "We went north.", day)
]
/** Something of every kind that a preview may meet. */
const look: ReadonlyArray<Item> = [
  item("look/photo.png", 40_000, day, { pixel: { width: 640, height: 480 } }),
  // Few bytes that unpack to 3.6 GB.
  item("look/bomb.png", 900_000, day, { pixel: { width: 30_000, height: 30_000 } }),
  // More than a gallery loads without being asked.
  item("look/wide.png", 9_000_000, day, { pixel: { width: 3_000, height: 2_000 } }),
  textItem("look/letter.txt", "Dear reader, all is well.", day),
  item("look/manual.pdf", 70_000, day),
  item("look/movie.mp4", 5_000_000, day),
  item("look/tune.mp3", 3_000_000, day),
  item("look/raw.bin", 300, day)
]
const many = ["a.txt", "b.jpg", "c.txt", "d.pdf", "e.txt", "f.jpg", "g.txt", "h/one.txt"].map((name, index) =>
  item(`many/${name}`, 10 * (index + 1), day)
)
const slow = ["B.txt", "a10.txt", "a2.txt", "c.jpg", "d/one.txt", "e.pdf"].map((name, index) =>
  item(`slow/${name}`, 10 * (index + 1), day)
)
const everyPhoto = [...photo, ...trip, ...look, ...many, ...slow, item("void/", 0, day)]
const archive = [item("keep.txt", 7, day), item("old/box.txt", 8, day)]
/** One more than a selection may name, so that Select All has to freeze it. */
const bulk = Array.from({ length: ListingLimit.SELECTION + 1 }, (_, index) =>
  item(`bulk/${String(index + 1).padStart(4, "0")}.txt`, 1, day)
)
const paper = [item("plan.txt", 9, day), ...bulk]

const locationOf = (remoteId: RemoteId, bucket: BucketName, prefix = ""): Location => ({
  remoteId,
  bucket,
  prefix: FolderPrefix.make(prefix)
})
export const PhotoFolder = (prefix = "") => locationOf(Home, Bucket.PHOTO, prefix)
export const BulkFolder = locationOf(Office, Bucket.PAPER, "bulk/")
const folder = (location: Location) => ListingTarget.cases.Folder.make({ location })

interface Place {
  readonly target: ListingTarget
  readonly stage: readonly [Stage, ...Stage[]]
}
interface Stage {
  readonly phase: ListingPhase
  /** What the bucket holds as far as it was read. */
  readonly item: ReadonlyArray<Item>
  /** Recorded by name and without groups only, because every order of so many rows would fill the file. */
  readonly plain?: true
}
const whole = (item: ReadonlyArray<Item>): readonly [Stage] => [{ phase: ListingPhase.COMPLETE, item }]
const photoAt = (prefix: string): Place => ({ target: folder(PhotoFolder(prefix)), stage: whole(everyPhoto) })

const place: ReadonlyArray<Place> = [
  ...["", "album/", "trip/", "trip/day/", "look/", "many/h/", "slow/d/", "void/"].map(photoAt),
  {
    // A real one pauses at 100,000 rows. What a paused listing shows of its rows is what a complete one would.
    target: folder(PhotoFolder("many/")),
    stage: [
      { phase: ListingPhase.PAUSED, item: many.slice(0, 5) },
      { phase: ListingPhase.COMPLETE, item: many }
    ]
  },
  {
    target: folder(PhotoFolder("slow/")),
    stage: [
      { phase: ListingPhase.LOADING, item: slow.slice(0, 4) },
      { phase: ListingPhase.COMPLETE, item: slow },
      // Read again, for example by a server that has forgotten it, it begins with its first page once more.
      { phase: ListingPhase.LOADING, item: slow.slice(0, 4) },
      { phase: ListingPhase.COMPLETE, item: slow }
    ]
  },
  {
    target: ListingTarget.cases.Search.make({ location: PhotoFolder("trip/"), start: KeyPrefix.make("trip/s") }),
    stage: whole(everyPhoto)
  },
  { target: folder(locationOf(Home, Bucket.ARCHIVE)), stage: whole(archive) },
  { target: folder(locationOf(Home, Bucket.ARCHIVE, "old/")), stage: whole(archive) },
  { target: folder(locationOf(Office, Bucket.PAPER)), stage: whole(paper) },
  { target: folder(BulkFolder), stage: [{ phase: ListingPhase.COMPLETE, item: paper, plain: true }] }
]

const credential = { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
const epochOf = ({ modified }: Item) => Date.parse(`${modified.replace(" ", "T")}:00+07:00`)

/** Reads every listing to its end, or gives everything in one page and never says that it was the last. */
const listingLayer = (endless: boolean) =>
  ListingUsecaseLayer.pipe(
    Layer.provide(
      endless
        ? Layer.effect(
            ObjectRepository,
            Effect.map(ObjectRepository, (real) =>
              ObjectRepository.of({
                ...real,
                page: (connection, input) =>
                  input.cursor === undefined
                    ? Stream.paginate(Option.none<string>(), (cursor) =>
                        Effect.map(
                          real.page(connection, Option.isSome(cursor) ? { ...input, cursor: cursor.value } : input),
                          (page) => [[page], Option.map(page.cursor, Option.some)] as const
                        )
                      ).pipe(
                        Stream.runCollect,
                        Effect.map((page) => ({
                          folder: page.flatMap((one) => one.folder),
                          object: page.flatMap((one) => one.object),
                          cursor: Option.some("more")
                        }))
                      )
                    : Effect.never
              })
            )
          )
        : Layer.empty
    ),
    Layer.provideMerge(ObjectMemoryLayer),
    Layer.provide(CacheMemoryRepositoryLayer),
    Layer.provide(RemoteMemoryFrom({ remote: [home, office].map((setting) => ({ setting, credential })) })),
    Layer.provide([SecureRandom.layerWebCrypto, DateTime.layerCurrentZoneNamed(zone)])
  )

const seed = Effect.fnUntraced(function* ({ location }: ListingTarget, object: ReadonlyArray<Item>) {
  const memory = yield* S3Memory
  const { endpoint } = location.remoteId === Home ? home : office
  yield* memory.seed(
    endpoint,
    location.bucket,
    object.map((one) => ({ key: ObjectKey.make(EncodeKey(one.key)), size: one.size, modifiedEpoch: epochOf(one) }))
  )
})

const every = Object.values(SortField).flatMap((field) =>
  Object.values(SortOrder).flatMap((order) =>
    Object.values(GroupField).map((group) => ({ field, order, group, filter: "" }))
  )
)
const byName: Arrangement = { field: SortField.NAME, order: SortOrder.ASCENDING, group: GroupField.NONE, filter: "" }

/** Bun and Node.js write a date in different ways, and a recording must not depend on who made it. */
const plain = (row: Row): Row => {
  if (row.kind === RowKind.FOLDER) return row
  const { epoch } = row.modified
  const label = new Date(epoch + zoneMillis).toISOString().slice(0, 16).replace("T", " ")
  return { ...row, modified: { epoch, label } }
}

const readRow = Effect.fnUntraced(function* (opened: Listing) {
  const listing = yield* ListingUsecase
  const { listingId, revision, rowCount } = opened
  const start = Array.from({ length: Math.ceil(rowCount / ListingLimit.WINDOW) }, (_, at) => at * ListingLimit.WINDOW)
  const window = yield* Effect.forEach(start, (offset) =>
    listing.window({ listingId, revision, offset, limit: ListingLimit.WINDOW })
  )
  return window.flatMap(({ row }) => row.map(plain))
})

/** Opens a listing and waits until all of it is there. */
const openWhole = Effect.fnUntraced(function* (arrangement: Arrangement, target: ListingTarget) {
  const listing = yield* ListingUsecase
  const { listingId } = yield* listing.open({ target, arrangement })
  return yield* listing.watch({ listingId }).pipe(
    Stream.takeUntil(({ complete }) => complete),
    Stream.runLast,
    Effect.flatMap(Effect.fromOption)
  )
})

/** What the real `ListingUsecase` shows of one stage, in the provider's order and in every arrangement. */
const recordStage = Effect.fnUntraced(function* (target: ListingTarget, { item, phase, plain: short }: Stage) {
  const unsorted = Effect.gen(function* () {
    yield* seed(target, item)
    return yield* readRow(yield* (yield* ListingUsecase).open({ target, arrangement: byName }))
  })
  const row = yield* Effect.provide(Effect.scoped(unsorted), listingLayer(true))
  if (phase === ListingPhase.LOADING) return { phase, row, arrangement: [] }
  const offsetOf = new Map(row.map(({ key }, offset) => [key, offset]))
  const sorted = Effect.gen(function* () {
    yield* seed(target, item)
    return yield* Effect.forEach(
      short ? [byName] : every,
      Effect.fnUntraced(function* (arrangement) {
        const opened = yield* openWhole(arrangement, target)
        const { field, group, order } = arrangement
        const offset = (yield* readRow(opened)).flatMap(({ key }) => offsetOf.get(key) ?? [])
        return { field, order, group, offset, span: opened.group }
      })
    )
  })
  return { phase, row, arrangement: yield* Effect.provide(Effect.scoped(sorted), listingLayer(false)) }
})

const previewOf = (location: Location, { key: name, pixel, size, text, ...rest }: Item) => {
  const key = ObjectKey.make(EncodeKey(name))
  const { bucket, remoteId } = location
  const head = {
    key,
    size,
    etag: '"0"',
    modifiedEpoch: epochOf({ key: name, size, ...rest }),
    storageClass: Option.none(),
    header: { metadata: {} }
  }
  return {
    key,
    preview: DescribePreview({ remoteId, bucket, key }, head),
    ...(text === undefined ? {} : { text }),
    ...(pixel === undefined ? {} : { pixel })
  }
}

/** Everything the pretend servers of both apps answer with. No order and no span in it was written by hand. */
export const RecordWorld = Effect.gen(function* () {
  yield* TestClock.setTime(now)
  const listing = yield* Effect.forEach(
    place,
    Effect.fnUntraced(function* ({ stage: [start, ...later], target }) {
      const stage = [
        yield* recordStage(target, start),
        ...(yield* Effect.forEach(later, (one) => recordStage(target, one)))
      ] as const
      return { target, stage }
    }),
    { concurrency: 4 }
  )
  const world: World = {
    remote: [
      { remote: readyOf(home), bucket: [Bucket.ARCHIVE, Bucket.PHOTO] },
      { remote: readyOf(office), bucket: [Bucket.PAPER] }
    ],
    listing,
    object: [
      ...everyPhoto.filter(({ key }) => !key.endsWith("/")).map((one) => previewOf(PhotoFolder(), one)),
      ...archive.map((one) => previewOf(locationOf(Home, Bucket.ARCHIVE), one)),
      // Nobody looks into the long folder.
      ...paper.filter((one) => !bulk.includes(one)).map((one) => previewOf(locationOf(Office, Bucket.PAPER), one))
    ],
    report: [{ job: "old-trip", item: ["old-trip/lost.txt", "old-trip/locked.txt"] }]
  }
  return world
}).pipe(Effect.provide(TestClock.layer()))

/** What to look up in a recorded world. */
export interface View {
  readonly field?: SortField
  readonly order?: SortOrder
  readonly group?: GroupField
  readonly filter?: string
  readonly stage?: number
}

const isSame = (left: ListingTarget, right: ListingTarget) =>
  left._tag === right._tag &&
  left.location.remoteId === right.location.remoteId &&
  left.location.bucket === right.location.bucket &&
  left.location.prefix === right.location.prefix

/** The lines a listing shows: headers and names in reading order. */
export const LineOf = (world: World, target: ListingTarget, view: View = {}): ReadonlyArray<Line> => {
  const { field = SortField.NAME, filter = "", group = GroupField.NONE, order = SortOrder.ASCENDING, stage = 0 } = view
  const found = world.listing.find((one) => isSame(one.target, target))?.stage[stage]
  if (!found) throw new Error(`Nothing was recorded for ${DisplayKey(target.location.prefix)}, stage ${stage}.`)
  const matches = (offset: number) => {
    const name = found.row[offset]?.name
    return name !== undefined && name.toLowerCase().includes(filter.toLowerCase()) ? [{ row: name }] : []
  }
  const arranged = found.arrangement.find((one) => one.field === field && one.order === order && one.group === group)
  if (!arranged) return found.row.flatMap((_, offset) => matches(offset))
  if (arranged.span.length === 0) return arranged.offset.flatMap(matches)
  let start = 0
  return arranged.span.flatMap(({ count, label }) => {
    const row = arranged.offset.slice(start, (start += count)).flatMap(matches)
    return row.length > 0 ? [{ header: label }, ...row] : []
  })
}
export const FolderLine = (world: World, prefix: string, view: View = {}) =>
  LineOf(world, folder(PhotoFolder(prefix)), view)
