import { expect, it } from "@effect/vitest"

import { SampleLocation } from "@/client/adapter/finder.memory.adapter"
import { JobKind, JobNotice, JobPhase, JobState } from "@/shared/config/job.config"
import { JobId, JobRequest, type Job, type JobPlan } from "@/shared/dto/job.dto"
import { EntryName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"

import { ConfirmationOf, IsActive, JobLine, JobProgress, JobTitle, NeedConfirm, TargetOf } from "./job.usecase"

const jobId = JobId.make("00000003-0000-4000-8000-000000000001")
const moment = { epoch: 0, label: "1 Jan 1970, 00:00" }
const plan: JobPlan = {
  jobId,
  kind: JobKind.COPY,
  count: 1,
  size: 2_400_000,
  label: "beach.jpg",
  rootCount: 1,
  root: ["beach.jpg"],
  conflictCount: 0,
  conflict: [],
  notice: [],
  expires: moment
}
const conflict = { item: 0, name: "trip/beach.jpg", sourceSize: 1, targetSize: 2, targetModified: moment }
const job: Job = {
  jobId,
  kind: JobKind.MOVE,
  state: JobState.RUNNING,
  phase: JobPhase.TRANSFER,
  label: "3 items",
  target: "photo/trip/",
  count: 3,
  doneCount: 1,
  skippedCount: 0,
  failedCount: 0,
  keptCount: 0,
  size: 4_000_000,
  doneSize: 1_000_000,
  current: null,
  conflict: null,
  action: [],
  detail: null,
  created: moment,
  updated: moment
}

it("names what a delete removes, without promising that old versions go too", () => {
  const text = ConfirmationOf(
    {
      ...plan,
      kind: JobKind.DELETE,
      count: 1_204,
      label: "5 items",
      rootCount: 5,
      root: ["a.txt", "trip", "ภาพถ่าย.jpg"],
      notice: [JobNotice.VERSION_KEPT]
    },
    null
  )
  expect(text.name).toEqual(["“a.txt”", "“trip”", "“ภาพถ่าย.jpg”", "and 2 more"])
  expect(text.title).toBe("Delete 5 items?")
  // More than the question says, because the folder among them is not empty.
  expect(text.body).toMatch(/^With everything inside, 1,204 items \(2\.4 MB\) will be deleted/)
  expect(text.notice[0]).toContain("may keep older versions")
  expect(text.destructive).toBe(true)
  expect(ConfirmationOf({ ...plan, kind: JobKind.DELETE }, null)).toMatchObject({
    title: "Delete “beach.jpg”?",
    name: []
  })
  const folder = { ...plan, kind: JobKind.DELETE, count: 40, label: "trip", root: ["trip"] }
  expect(ConfirmationOf(folder, null)).toMatchObject({ title: "Delete “trip”?", name: [] })
  const two = ConfirmationOf({ ...plan, count: 2, rootCount: 2, root: ["b.txt", `${"x".repeat(200)}.zip`] }, null)
  expect(two.name).toEqual(["“b.txt”", expect.stringMatching(/^“x{48}….{0,12}\.zip”$/)])
  expect(two.body).toMatch(/^2 items/)
  const same = { ...plan, count: 2, rootCount: 2, root: ["index.html", "index.html"] }
  expect(ConfirmationOf(same, null).name).toEqual(["“index.html”", "“index.html”"])
  expect(ConfirmationOf({ ...plan, count: 900, rootCount: 900, root: [] }, null).name).toEqual([])
})

it("names the destination and the conflicts that need an answer", () => {
  const target = { ...SampleLocation, prefix: FolderPrefix.make("trip/") }
  const text = ConfirmationOf({ ...plan, conflictCount: 7, conflict: [conflict] }, target)
  expect(text).toMatchObject({ title: "Copy “beach.jpg” to “trip”?", conflict: ["trip/beach.jpg"], conflictMore: 6 })
})

it("starts harmless work at once and asks about the rest", () => {
  expect(NeedConfirm(plan)).toBe(false)
  expect(NeedConfirm({ ...plan, kind: JobKind.RENAME })).toBe(false)
  expect(NeedConfirm({ ...plan, kind: JobKind.RENAME, count: 40 })).toBe(true)
  expect(NeedConfirm({ ...plan, kind: JobKind.DELETE })).toBe(true)
  expect(NeedConfirm({ ...plan, conflictCount: 1 })).toBe(true)
  expect(NeedConfirm({ ...plan, notice: [JobNotice.RACE] })).toBe(true)
})

it("tells how far a job is, and never past the end", () => {
  expect(JobTitle(job)).toBe("Moving 3 items to photo/trip/")
  expect(JobLine(job)).toBe("1 MB of 4 MB")
  expect(JobProgress(job)).toBe(0.25)
  expect(JobProgress({ ...job, doneSize: 9_000_000 })).toBe(1)
  expect(JobProgress({ ...job, size: 0 })).toBeCloseTo(1 / 3)
  expect(JobProgress({ ...job, size: 0, count: 0 })).toBeNull()
  expect(JobLine({ ...job, phase: JobPhase.DELETE })).toContain("Every copy is verified")
  expect(JobLine({ ...job, size: 0 })).toBe("1 of 3 items")
})

it("says how a job ended and what it left behind", () => {
  expect(JobTitle({ ...job, state: JobState.SUCCEEDED })).toBe("Moved 3 items to photo/trip/")
  expect(JobTitle({ ...job, kind: JobKind.DELETE, target: null })).toBe("Deleting 3 items")
  expect(JobLine({ ...job, state: JobState.SUCCEEDED, skippedCount: 1, keptCount: 2 })).toBe(
    "3 items, 4 MB · 1 skipped · 2 kept at the source"
  )
  expect(JobLine({ ...job, state: JobState.FAILED, detail: "Access denied.", failedCount: 1 })).toBe(
    "Access denied. · 1 failed"
  )
  expect(JobLine({ ...job, state: JobState.INTERRUPTED })).toBe("Find3r stopped after 1 of 3 items")
  expect(IsActive({ ...job, state: JobState.WAITING })).toBe(true)
  expect(IsActive({ ...job, state: JobState.CANCELED })).toBe(false)
})

it("finds a destination only where there is one", () => {
  const source = { ...SampleLocation, key: ObjectKey.make("a.txt") }
  expect(TargetOf(JobRequest.cases.Rename.make({ source, name: EntryName.make("b.txt") }))).toBeNull()
})
