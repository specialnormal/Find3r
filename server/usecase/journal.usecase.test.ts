import { expect, it } from "@effect/vitest"

import { ItemOutcome, JobAction, JobKind, JobPhase, JobState, JournalStep } from "@/shared/config/job.config"
import { ConflictChoice, ConflictPolicy, TransferLimit } from "@/shared/config/transfer.config"
import { JobId, JobRequest } from "@/shared/dto/job.dto"
import { BucketName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { JournalEntry, Place, ToLine, type JournalLine } from "../entity/job.entity"
import {
  ActionOf,
  ApplyEntry,
  EmptyFold,
  IsHeld,
  ItemName,
  PendingOf,
  ReadJournal,
  ReservedBy
} from "./journal.usecase"

const jobId = JobId.make("11111111-1111-4111-8111-111111111111")
const remoteId = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const bucket = BucketName.make("photo")
const ref = (key: string) => ({ remoteId, bucket, key: ObjectKey.make(key) })
const entry = JournalEntry.cases

const header = (kind: JobKind = JobKind.MOVE) =>
  entry.Header.make({
    jobId,
    kind,
    request: JobRequest.cases.Move.make({
      source: { remoteId, bucket, selection: { _tag: "Pick", key: [ObjectKey.make("a")] } },
      target: { remoteId, bucket, prefix: FolderPrefix.make("to/") }
    }),
    label: "a",
    target: null,
    notice: [],
    epoch: 1
  })
const item = (number: number, target = `to/${number}`) =>
  entry.Item.make({
    item: number,
    source: Place.cases.Remote.make({ ref: ref(`${number}`) }),
    target: Place.cases.Remote.make({ ref: ref(target) }),
    size: 10,
    etag: "e",
    modifiedEpoch: 0,
    marker: false,
    existing: null
  })
const done = (number: number, step: JournalStep, outcome: ItemOutcome) =>
  entry.Done.make({ item: number, step, outcome, version: null, detail: "" })
const state = (value: JobState) => entry.State.make({ state: value, detail: null, epoch: 9 })
const manifest = [header(), item(0), item(1), item(2), entry.Sealed.make({ count: 3, size: 30 })]
const started = entry.Started.make({ conflict: ConflictPolicy.ASK, epoch: 2 })
const read = (...line: ReadonlyArray<JournalEntry>) =>
  ReadJournal(jobId, { entry: ToLine([...manifest, ...line]), torn: false, damaged: false })

it("counts each item by its last result", () => {
  const { TRANSFER, DELETE } = JournalStep
  const { DONE, SKIPPED, SOURCE_KEPT } = ItemOutcome
  const fold = read(
    started,
    done(0, TRANSFER, DONE),
    done(1, TRANSFER, DONE),
    done(2, TRANSFER, SKIPPED),
    entry.Phase.make({ phase: JobPhase.DELETE }),
    done(0, DELETE, DONE),
    done(1, DELETE, SOURCE_KEPT)
  )
  expect(fold.tally).toEqual({ done: 1, skipped: 1, failed: 0, kept: 1, size: 20 })
  expect(fold.phase).toBe(JobPhase.DELETE)
})

it("a retry keeps verified copies and forgets failures", () => {
  const { DELETE, TRANSFER } = JournalStep
  const fold = read(
    started,
    done(0, TRANSFER, ItemOutcome.DONE),
    done(1, TRANSFER, ItemOutcome.FAILED),
    done(2, TRANSFER, ItemOutcome.SKIPPED),
    state(JobState.FAILED),
    state(JobState.QUEUED)
  )
  expect(fold.item.map(({ transfer }) => transfer?.outcome)).toEqual([ItemOutcome.DONE, undefined, ItemOutcome.SKIPPED])
  expect(fold.tally).toEqual({ done: 1, skipped: 1, failed: 0, kept: 0, size: 10 })
  const kept = read(
    started,
    ...[0, 1, 2].map((number) => done(number, TRANSFER, ItemOutcome.DONE)),
    entry.Phase.make({ phase: JobPhase.DELETE }),
    done(0, DELETE, ItemOutcome.SOURCE_KEPT),
    state(JobState.FAILED),
    state(JobState.QUEUED)
  )
  expect(kept.item[0]).toMatchObject({ transfer: { outcome: ItemOutcome.DONE }, removal: undefined })
})

it("an attempt stays open after a failure, with its upload and parts", () => {
  const upload = entry.Multipart.make({ item: 1, uploadId: "u", target: ref("to/1"), partSize: 5 })
  const fold = read(
    started,
    entry.Intent.make({ item: 1, step: JournalStep.TRANSFER }),
    upload,
    entry.Part.make({ item: 1, number: 1, etag: "p", size: 5 }),
    done(1, JournalStep.TRANSFER, ItemOutcome.FAILED)
  )
  expect(fold.item[1]).toMatchObject({ attempted: true, upload: { uploadId: "u" } })
  expect(fold.item[1]?.upload?.part.get(1)).toMatchObject({ etag: "p" })
  ApplyEntry(fold, done(1, JournalStep.TRANSFER, ItemOutcome.DONE))
  expect(fold.item[1]).toMatchObject({ attempted: false, upload: undefined })
  // An intent to delete says nothing about the copy.
  ApplyEntry(fold, entry.Intent.make({ item: 1, step: JournalStep.DELETE }))
  expect(fold.item[1]?.attempted).toBe(false)
  // A provider that refused the write holds nothing of ours.
  ApplyEntry(fold, entry.Intent.make({ item: 1, step: JournalStep.TRANSFER }))
  ApplyEntry(fold, entry.Refused.make({ item: 1 }))
  expect(fold.item[1]?.attempted).toBe(false)
})

it("an attempt belongs to one destination and one source version", () => {
  const intent = entry.Intent.make({ item: 0, step: JournalStep.TRANSFER })
  const old = item(0, "to/0")
  if (old._tag !== "Item") return expect.unreachable()
  const same = read(started, old, intent, old)
  expect(same.item[0]?.attempted).toBe(true)
  const target = old.target?._tag === "Remote" ? old.target : undefined
  if (!target) return expect.unreachable()
  for (const other of [
    item(0, "to/0%20%282%29"),
    { ...old, target: { ...target, ref: { ...target.ref, bucket: BucketName.make("other") } } },
    { ...old, etag: "another" },
    { ...old, modifiedEpoch: old.modifiedEpoch + 1_000 }
  ]) {
    expect(read(started, old, intent, other).item[0]?.attempted).toBe(false)
    // The old request may still land under the old name, but that is not this item's copy any more.
    ApplyEntry(same, old)
    ApplyEntry(same, intent)
    ApplyEntry(same, other)
    expect(same.item[0]?.attempted).toBe(false)
  }
})

it("keeps answers, and a repeated item line replaces only the destination", () => {
  const fold = read(
    started,
    entry.Choice.make({ item: 0, choice: ConflictChoice.KEEP_BOTH, everyItem: false }),
    item(0, "to/0%20%282%29"),
    entry.Choice.make({ item: 1, choice: ConflictChoice.SKIP, everyItem: true })
  )
  expect(fold.item[0]).toMatchObject({
    choice: ConflictChoice.KEEP_BOTH,
    entry: { target: { ref: ref("to/0%20%282%29") } }
  })
  expect(fold.blanket).toBe(ConflictChoice.SKIP)
  expect(fold.item).toHaveLength(3)
})

it("lines about unknown items change nothing in memory", () => {
  const lines = [
    done(9, JournalStep.TRANSFER, ItemOutcome.DONE),
    entry.Intent.make({ item: 9, step: JournalStep.TRANSFER }),
    entry.Multipart.make({ item: 9, uploadId: "u", target: ref("x"), partSize: 5 }),
    entry.Part.make({ item: 9, number: 1, etag: "p", size: 5 }),
    entry.Choice.make({ item: 9, choice: ConflictChoice.SKIP, everyItem: false })
  ]
  const fold = read(started)
  for (const line of lines) ApplyEntry(fold, line)
  expect(fold).toEqual({ ...read(started), seq: fold.seq })
})

it("a job found running was interrupted, and a plan or a settled job stays what it was", () => {
  expect(read(started).state).toBe(JobState.INTERRUPTED)
  expect(read(started, state(JobState.QUEUED)).state).toBe(JobState.INTERRUPTED)
  expect(read(started, state(JobState.RUNNING)).state).toBe(JobState.INTERRUPTED)
  expect(read().state).toBe(JobState.PLANNED)
  for (const settled of [JobState.SUCCEEDED, JobState.FAILED, JobState.CANCELED]) {
    expect(read(started, state(settled)).state).toBe(settled)
  }
  const damaged = ReadJournal(jobId, {
    entry: ToLine([...manifest, started, state(JobState.FAILED)]),
    torn: false,
    damaged: true
  })
  expect(damaged).toMatchObject({ state: JobState.FAILED, damaged: true })
  expect(ActionOf(damaged)).toEqual([JobAction.DISMISS])
})

it("offers only the actions that the state allows", () => {
  const { CANCEL, DISMISS, RESELECT, RESOLVE, RESUME } = JobAction
  const action = (value: JobState, kind?: JobKind) => {
    const fold = EmptyFold(jobId)
    ApplyEntry(fold, header(kind))
    fold.state = value
    return ActionOf(fold)
  }
  expect(action(JobState.PLANNED)).toEqual([DISMISS])
  expect(action(JobState.QUEUED)).toEqual([CANCEL])
  expect(action(JobState.WAITING)).toEqual([RESOLVE, CANCEL])
  expect(action(JobState.SUCCEEDED)).toEqual([DISMISS])
  expect(action(JobState.FAILED)).toEqual([RESUME, DISMISS])
  expect(action(JobState.INTERRUPTED, JobKind.UPLOAD)).toEqual([RESELECT, DISMISS])
  expect(action(JobState.FAILED, JobKind.UPLOAD)).toEqual([DISMISS])
})

it("names an item by its source, or by its destination when there is none", () => {
  expect(ItemName(item(0))).toBe("0")
  expect(ItemName({ ...item(0), source: null })).toBe("to/0")
  expect(ItemName({ ...item(0), source: Place.cases.Disk.make({ directory: "/x", name: "a/b" }) })).toBe("a/b")
  expect(ItemName({ ...item(0), source: null, target: null })).toBe("")
})

it("a journal with a line missing in the middle never resumes", () => {
  const { DELETE, TRANSFER } = JournalStep
  const { DONE, FAILED } = ItemOutcome
  const phase = entry.Phase.make({ phase: JobPhase.DELETE })
  const all = [0, 1, 2]
  const work = [started, ...all.map((number) => done(number, TRANSFER, DONE)), phase, done(0, DELETE, DONE)]
  const whole = [...manifest, ...work, state(JobState.FAILED)]
  const damaged = (line: ReadonlyArray<JournalEntry>) =>
    ReadJournal(jobId, { entry: ToLine(line), torn: false, damaged: false }).damaged
  expect(damaged(whole)).toBe(false)
  // Header, every item, Sealed, Started, every result and Phase: nothing of it can be missing.
  for (let index = 0; index < whole.length - 2; index++) {
    expect(damaged(whole.filter((_, at) => at !== index)), `without ${whole[index]?._tag} ${index}`).toBe(true)
  }
  const wrong: Readonly<Record<string, ReadonlyArray<JournalEntry>>> = {
    "sealed size": [header(), item(0), entry.Sealed.make({ count: 1, size: 9 })],
    "one item twice, another never": [header(), item(0), item(0), entry.Sealed.make({ count: 2, size: 20 })],
    "second header": [header(), ...manifest],
    "item after the end": [...manifest, started, item(3)],
    "result of an unknown item": [...manifest, started, done(3, TRANSFER, DONE)],
    "delete before the phase": [...manifest, started, done(0, TRANSFER, DONE), done(0, DELETE, DONE)],
    "phase after a failure": [...manifest, started, ...all.map((number) => done(number, TRANSFER, FAILED)), phase],
    "phase of a copy": [header(JobKind.COPY), ...manifest.slice(1), ...work],
    "back to copying": [...manifest, ...work, entry.Phase.make({ phase: JobPhase.TRANSFER })]
  }
  for (const [name, line] of Object.entries(wrong)) expect(damaged(line), name).toBe(true)
  // A delete job has one phase only, and Keep Both writes an item again.
  expect(damaged([header(JobKind.DELETE), ...manifest.slice(1), started, done(0, DELETE, DONE)])).toBe(false)
  expect(damaged([...manifest, started, item(1, "to/1%20%282%29")])).toBe(false)
  // Planning stopped half way. The registry drops it, because nobody ever confirmed it.
  expect(damaged(manifest.slice(0, 3))).toBe(false)
})

it("any line that is missing, repeated or moved blocks a journal, whatever the line says", () => {
  const { DELETE, TRANSFER } = JournalStep
  const { DONE } = ItemOutcome
  const intent = (number: number, step: JournalStep) => entry.Intent.make({ item: number, step })
  const all = [0, 1, 2]
  const whole = ToLine([
    ...manifest,
    started,
    entry.Choice.make({ item: 0, choice: ConflictChoice.REPLACE, everyItem: false }),
    ...all.flatMap((number) => [intent(number, TRANSFER), entry.Refused.make({ item: number })]),
    ...all.flatMap((number) => [intent(number, TRANSFER), done(number, TRANSFER, DONE)]),
    entry.Phase.make({ phase: JobPhase.DELETE }),
    ...all.flatMap((number) => [intent(number, DELETE), done(number, DELETE, DONE)]),
    state(JobState.FAILED)
  ])
  const damaged = (line: ReadonlyArray<JournalLine>) =>
    ReadJournal(jobId, { entry: line, torn: false, damaged: false }).damaged
  expect(damaged(whole)).toBe(false)
  for (const [index, line] of whole.entries()) {
    const [before, after] = [whole.slice(0, index), whole.slice(index + 1)]
    const note = `${line._tag} ${index}`
    // Nothing tells a lost last line from one that was never written, which is why every intent comes first.
    if (after.length > 0) expect(damaged([...before, ...after]), `without ${note}`).toBe(true)
    expect(damaged([...before, line, line, ...after]), `${note} twice`).toBe(true)
    const [next, ...rest] = after
    if (next) expect(damaged([...before, next, line, ...rest]), `${note} too late`).toBe(true)
  }
})

it("a request reserves its object until it is answered, or for an hour after nobody waits for it any more", () => {
  const { LATE_MILLIS, WRITE_MILLIS } = TransferLimit
  const target = ref("to/0")
  const sent = (epoch: number) => entry.Intent.make({ item: 0, step: JournalStep.TRANSFER, epoch })
  const silent = (epoch: number) => entry.Unanswered.make({ item: 0, target, epoch })
  const answered = entry.Answered.make({ item: 0, target })
  const running = [started, state(JobState.RUNNING)]
  const until = (now: number, ...line: ReadonlyArray<JournalEntry>) =>
    ReservedBy(read(...running, ...line), now).map((one) => [one.ref.key, one.until])

  // The program ended before any answer. The request itself may take its whole time first.
  expect(until(0, sent(100))).toEqual([["to/0", 100 + WRITE_MILLIS + LATE_MILLIS]])
  expect(until(0, sent(100), answered)).toEqual([])
  expect(until(0, sent(100), done(0, JournalStep.TRANSFER, ItemOutcome.DONE))).toEqual([])
  expect(until(0, sent(100), entry.Refused.make({ item: 0, target }))).toEqual([])
  expect(until(0, sent(100), silent(500))).toEqual([["to/0", 500 + LATE_MILLIS]])
  expect(until(500 + LATE_MILLIS, sent(100), silent(500))).toEqual([])
  // The answer to a second request says nothing about the first.
  expect(until(0, sent(100), silent(500), sent(600), answered)).toEqual([["to/0", 500 + LATE_MILLIS]])
  const late = read(...running, sent(100), silent(500), sent(600), answered)
  expect([499, 500].map((passed) => IsHeld(late, 0, target, passed + LATE_MILLIS))).toEqual([true, false])
  // Written by version 0.1.0, which kept no time. The record's own last change has to do.
  const old = [...manifest, ...running, entry.Intent.make({ item: 0, step: JournalStep.TRANSFER })]
  const journal = { entry: ToLine(old), torn: false, damaged: false, modifiedEpoch: 7_000 }
  expect(ReservedBy(ReadJournal(jobId, journal), 0)).toMatchObject([{ until: 7_000 + WRITE_MILLIS + LATE_MILLIS }])

  // While a job runs, whoever wants the object waits for its turn instead.
  const fold = EmptyFold(jobId)
  for (const line of [...manifest, ...running, sent(100)]) ApplyEntry(fold, line)
  expect(ReservedBy(fold, 0)).toEqual([])
  expect(PendingOf(fold)).toEqual([{ item: 0, ref: target }])
  ApplyEntry(fold, silent(500))
  expect(ReservedBy(fold, 0)).toHaveLength(1)
  expect(PendingOf(fold)).toEqual([])
})
