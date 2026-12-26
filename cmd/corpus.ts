import { DateTime, Effect } from "effect"

import { JournalEntry, Place, ToLine, type JournalLine } from "@/server/entity/job.entity"
import { GroupIndex } from "@/server/usecase/group.usecase"
import {
  ActionOf,
  ApplyEntry,
  EmptyFold,
  OwedBy,
  PendingOf,
  ReadJournal,
  ReservedBy,
  type JobFold
} from "@/server/usecase/journal.usecase"
import {
  AlternateName,
  CompressionOf,
  ContentTypeOf,
  EncodingOf,
  InlineTypeOf,
  KindGroupOf,
  KindLabel,
  SafeName
} from "@/server/usecase/media.usecase"
import { NaturalKey } from "@/server/usecase/order.usecase"
import { ItemOutcome, JobKind, JobPhase, JobState, JournalStep } from "@/shared/config/job.config"
import { GroupField, SortField, SortOrder } from "@/shared/config/listing.config"
import { ConflictChoice, ConflictPolicy } from "@/shared/config/transfer.config"
import { JobId, JobRequest } from "@/shared/dto/job.dto"
import { BucketName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

/**
 * Questions and their answers, for the service of Edge: what the helper of the main line makes of them is what the
 * service has to make of them. Everything comes from a fixed seed, so the same code writes the same files.
 */
export interface Dice {
  /** From 0 up to and without `most`. */
  readonly roll: (most: number) => number
  readonly pick: <A>(all: readonly [A, ...A[]]) => A
}
export const MakeDice = (seed: number): Dice => {
  let state = seed >>> 0
  const roll = (most: number) => {
    // Numbers of a linear congruential generator. Its upper bits are the good ones.
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return Math.floor((state / 2 ** 32) * most)
  }
  return { roll, pick: ([first, ...rest]) => rest[roll(rest.length + 1) - 1] ?? first }
}

const line = (all: ReadonlyArray<unknown>) => all.map((one) => `${JSON.stringify(one)}\n`).join("")
const many = <A>(count: number, make: (index: number) => A) => Array.from({ length: count }, (_, index) => make(index))

const jobId = JobId.make("11111111-1111-4111-8111-111111111111")
const remoteId = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const bucket = BucketName.make("photo")
const entry = JournalEntry.cases
// The last two are one object for a server that knows only one spelling.
const ref = (dice: Dice) => ({
  remoteId,
  bucket,
  key: ObjectKey.make(dice.pick(["to/0", "to/1", "e%CC%81", "%C3%A9"]))
})

const itemOf = (dice: Dice, item: number, size: number) =>
  entry.Item.make({
    item,
    source: dice.roll(8) === 0 ? null : Place.cases.Remote.make({ ref: ref(dice) }),
    target:
      dice.roll(5) === 0
        ? Place.cases.Disk.make({ directory: "/tmp", name: "x" })
        : Place.cases.Remote.make({ ref: ref(dice) }),
    size,
    etag: dice.pick(["e", "f"]),
    modifiedEpoch: dice.pick([0, 5_000]),
    marker: false,
    existing: null
  })

const event = (dice: Dice, count: number, phase: JobPhase, epoch: number): JournalEntry => {
  const item = dice.roll(20) === 0 ? 9 : dice.roll(count)
  const step = dice.roll(12) === 0 ? JournalStep.DELETE : phase
  switch (dice.roll(12)) {
    case 0:
      return itemOf(dice, item % count, 10 + (item % count))
    case 1:
      return entry.Choice.make({
        item,
        choice: dice.pick([ConflictChoice.SKIP, ConflictChoice.REPLACE]),
        everyItem: dice.roll(4) === 0
      })
    case 2:
    case 3:
      return dice.roll(5) === 0 ? entry.Intent.make({ item, step }) : entry.Intent.make({ item, step, epoch })
    case 4:
      return dice.roll(3) === 0 ? entry.Refused.make({ item }) : entry.Refused.make({ item, target: ref(dice) })
    case 5:
      return entry.Unanswered.make({ item, target: ref(dice), epoch })
    case 6:
      return entry.Answered.make({ item, target: ref(dice) })
    case 7:
      return entry.Multipart.make({ item, uploadId: `u${dice.roll(3)}`, target: ref(dice), partSize: 5 })
    case 8:
      return entry.Part.make({ item, number: 1 + dice.roll(3), etag: "p", size: 5 })
    case 9:
      return entry.State.make({
        state: dice.pick([JobState.QUEUED, JobState.RUNNING, JobState.FAILED, JobState.CANCELED, JobState.SUCCEEDED]),
        detail: dice.pick([null, "No."]),
        epoch
      })
    case 10:
      return dice.roll(10) === 0 ? entry.Dismissed.make({}) : entry.Phase.make({ phase: JobPhase.DELETE })
    default:
      return entry.Done.make({
        item,
        step,
        outcome: dice.pick([ItemOutcome.DONE, ItemOutcome.SKIPPED, ItemOutcome.FAILED, ItemOutcome.SOURCE_KEPT]),
        version: dice.pick([null, { etag: "e", size: 10, modifiedEpoch: 0 }]),
        detail: "d"
      })
  }
}

const journalOf = (dice: Dice): ReadonlyArray<JournalEntry> => {
  const count = 1 + dice.roll(4)
  const kind = dice.pick([JobKind.COPY, JobKind.MOVE, JobKind.DELETE, JobKind.UPLOAD])
  const source = { remoteId, bucket, selection: { _tag: "Pick", key: [ObjectKey.make("a")] } } as const
  const request = JobRequest.cases.Copy.make({ source, target: { remoteId, bucket, prefix: FolderPrefix.make("to/") } })
  const start = [
    entry.Header.make({ jobId, kind, request, label: "a", target: null, notice: [], epoch: 1 }),
    ...many(count, (item) => itemOf(dice, item, 10 + item)),
    entry.Sealed.make({ count, size: many(count, (item) => 10 + item).reduce((total, size) => total + size, 0) }),
    ...(dice.roll(10) === 0 ? [] : [entry.Started.make({ conflict: ConflictPolicy.ASK, epoch: 2 })])
  ]
  // A move that got as far as deleting.
  const copied =
    kind === JobKind.MOVE && dice.roll(2) === 0
      ? [
          ...many(count, (item) =>
            entry.Done.make({
              item,
              step: JournalStep.TRANSFER,
              outcome: ItemOutcome.DONE,
              version: null,
              detail: ""
            })
          ),
          entry.Phase.make({ phase: JobPhase.DELETE })
        ]
      : []
  const phase = kind === JobKind.DELETE || copied.length > 0 ? JobPhase.DELETE : JobPhase.TRANSFER
  return [...start, ...copied, ...many(dice.roll(16), (index) => event(dice, count, phase, 1_000 * (index + 1)))]
}

const bend = (dice: Dice, all: ReadonlyArray<JournalLine>): ReadonlyArray<JournalLine> => {
  const at = dice.roll(all.length)
  switch (dice.roll(12)) {
    case 0:
      return all.filter((_, index) => index !== at)
    case 1:
      return all.flatMap((one, index) => (index === at ? [one, one] : [one]))
    default:
      return all
  }
}

const factOf = (fold: JobFold, now: number) => ({
  state: fold.state,
  phase: fold.phase,
  detail: fold.detail,
  damaged: fold.damaged,
  dismissed: fold.dismissed,
  blanket: fold.blanket ?? null,
  tally: [fold.tally.done, fold.tally.skipped, fold.tally.failed, fold.tally.kept, fold.tally.size],
  action: ActionOf(fold),
  pending: PendingOf(fold)
    .map((one) => `${one.item} ${one.ref.key}`)
    .sort(),
  owed: OwedBy(fold)
    .map((one) => JSON.stringify(one))
    .sort(),
  reserved: ReservedBy(fold, now)
    .map((one) => `${one.ref.key} ${one.until}`)
    .sort(),
  item: fold.item.map((one) =>
    [
      one.transfer?.outcome,
      one.removal?.outcome,
      one.attempted,
      one.upload?.uploadId,
      one.upload?.part.size,
      one.choice
    ].join(" ")
  )
})

/** Journals, read again after a stop or followed while a job runs, and what they say about the job. */
export const JournalCase = () => {
  const dice = MakeDice(7)
  return line(
    many(250, () => {
      const live = dice.roll(3) === 0
      const all = bend(dice, ToLine(journalOf(dice)))
      const damaged = dice.roll(20) === 0
      const now = dice.pick([0, 3_605_000, 4_505_000])
      if (!live) {
        const journal = { entry: all, torn: false, damaged, modifiedEpoch: 7_000 }
        return { live, damaged, now, line: all, want: factOf(ReadJournal(jobId, journal), now) }
      }
      const fold = EmptyFold(jobId)
      for (const one of all) ApplyEntry(fold, one)
      return { live, damaged, now, line: all, want: factOf(fold, now) }
    })
  )
}

const word = [
  "a",
  "B",
  "é",
  "ก",
  "เก",
  "ฤ",
  "10",
  "2",
  "007",
  " ",
  "-",
  ".",
  "ß",
  "😀",
  "ส",
  "z",
  "\u0301",
  "\t",
  "(",
  "x:y"
] as const
const tail = ["", ".pdf", ".JPG", ".tar.gz", ".x", ".toolongext9", ".mp4", ".json", ".é", ".7z", ".Ts", "."] as const
const nameOf = (dice: Dice) => `${many(dice.roll(5), () => dice.pick(word)).join("")}${dice.pick(tail)}`

/** Names, and what they say about a file. */
export const MediaCase = () => {
  const dice = MakeDice(11)
  return line(
    many(300, () => {
      const name = nameOf(dice)
      const stored = dice.pick([
        undefined,
        "",
        "text/csv; charset=utf-8",
        "IMAGE/PNG",
        "application/octet-stream",
        "x/y",
        "audio/x-m4a",
        "Audio/MP3"
      ])
      const encoding = dice.pick([undefined, "", "gzip", "GZIP, aws-chunked", "identity", "br,gzip", "x"])
      const want = [
        ContentTypeOf(name),
        KindLabel(name),
        KindGroupOf(name),
        AlternateName(`a.b/${name}`, 2),
        AlternateName(name, 12, (text) => text),
        SafeName(name),
        InlineTypeOf(name, stored) ?? "",
        EncodingOf(encoding),
        String(CompressionOf(encoding) !== undefined),
        NaturalKey(name)
      ]
      return { name, stored: stored ?? null, encoding: encoding ?? null, want }
    })
  )
}

/** Rows by name, and how they are put together. Days are left out, since they depend on the zone of the computer. */
export const GroupCase = Effect.gen(function* () {
  const dice = MakeDice(13)
  const zone = DateTime.zoneMakeOffset(0)
  const all = []
  for (let count = 0; count < 60; count++) {
    const row = many(dice.roll(30), () => {
      const name = nameOf(dice)
      const size = dice.pick([0, 1, 99_999, 100_000, 1_000_000, 10_000_000, 999_999_999, 1_000_000_000])
      return { name, order: NaturalKey(name), folder: dice.roll(6) === 0, size, epoch: 0 }
    })
    const field = dice.pick([SortField.NAME, SortField.KIND, SortField.SIZE])
    const arrangement = {
      field,
      order: dice.pick([SortOrder.ASCENDING, SortOrder.DESCENDING]),
      filter: "",
      group: dice.pick([GroupField.NAME, GroupField.KIND, GroupField.SIZE, GroupField.NONE])
    }
    const index = Uint32Array.from(row.keys())
    const { group, order } = yield* GroupIndex(index, row, arrangement, 0, zone)
    const asked = row.map(({ name, folder, size }) => [name, folder, size])
    all.push({ row: asked, arrangement, want: { order: Array.from(order), group } })
  }
  return line(all)
})

/** Every file in `edge/service/corpus`. */
export const Corpus: Readonly<Record<string, Effect.Effect<string>>> = {
  "journal.ndjson": Effect.sync(JournalCase),
  "media.ndjson": Effect.sync(MediaCase),
  "group.ndjson": GroupCase
}
