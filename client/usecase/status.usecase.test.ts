import { expect, it } from "@effect/vitest"

import { SampleLocation, SampleRemoteId } from "@/client/adapter/finder.memory.adapter"
import { AppHost, AppWarning, KeySourceName } from "@/shared/config/app.config"
import { JobAction, JobKind, JobPhase, JobState } from "@/shared/config/job.config"
import { Addressing, Provider, RemoteState } from "@/shared/config/remote.config"
import type { Job } from "@/shared/dto/job.dto"
import { EntryName } from "@/shared/dto/key.dto"
import type { Remote } from "@/shared/dto/remote.dto"
import type { AppStatus } from "@/shared/dto/status.dto"
import { UploadId } from "@/shared/dto/upload.dto"

import { UploadPhase, type Upload } from "./state.usecase"
import { ActivityOf, BusyCount, NoticeOf, UploadLine } from "./status.usecase"

const remote = (endpoint: string): Remote => ({
  state: RemoteState.READY,
  id: SampleRemoteId,
  setting: {
    id: SampleRemoteId,
    name: "NAS",
    provider: Provider.MINIO,
    endpoint,
    region: "us-east-1",
    addressing: Addressing.PATH,
    bucket: []
  },
  hasSecret: true,
  warning: []
})

it("warns about the open remote first, then says where the key lives", () => {
  const status: AppStatus = {
    version: "0.0.0",
    host: AppHost.WEB,
    timeZone: "UTC",
    keySource: KeySourceName.DATA_FILE,
    warning: [AppWarning.KEY_BESIDE_DATA, AppWarning.NO_PASSWORD]
  }
  const [plain, key, password] = NoticeOf(status, remote("http://nas.local:9000"))
  expect(plain?.short).toBe("Unencrypted connection")
  expect(key?.full).toContain("master.key in the data directory")
  expect(password).toMatchObject({ short: "No password set", full: expect.not.stringContaining("master key is") })
  expect(NoticeOf(null, remote("https://nas.local"))).toEqual([])
  expect(NoticeOf(null, undefined)).toEqual([])
})

it.each([
  [UploadPhase.WAITING, "Waiting for its turn"],
  [UploadPhase.SENDING, "1 KB of 2 MB"],
  [UploadPhase.TAKEN, "This name is already taken. What should happen?"],
  [UploadPhase.DONE, "Uploaded · 2 MB"],
  [UploadPhase.SKIPPED, "Skipped, the existing file stays"],
  [UploadPhase.CANCELED, "Canceled"],
  [UploadPhase.FAILED, "The upload failed"]
])("describes a %s upload", (phase, line) => {
  expect(UploadLine({ phase, sent: 1_000, size: 2_000_000, detail: null })).toBe(line)
})

it("prefers the reason an upload failed", () => {
  expect(UploadLine({ phase: UploadPhase.FAILED, sent: 0, size: 1, detail: "No route." })).toBe("No route.")
})

it("counts an upload once, and leaves it to whoever can go on with it", () => {
  const uploadId = UploadId.make("00000003-0000-4000-8000-000000000001")
  const moment = { epoch: 0, label: "1 Jan 1970, 00:00" }
  const upload: Upload = {
    uploadId,
    source: uploadId,
    location: SampleLocation,
    folder: [],
    name: EntryName.make("a.txt"),
    size: 1,
    sent: 0,
    phase: UploadPhase.SENDING,
    taken: null,
    detail: null
  }
  const job: Job = {
    jobId: uploadId,
    kind: JobKind.UPLOAD,
    state: JobState.RUNNING,
    phase: JobPhase.TRANSFER,
    label: "a.txt",
    target: "photo/",
    count: 1,
    doneCount: 0,
    skippedCount: 0,
    failedCount: 0,
    keptCount: 0,
    size: 1,
    doneSize: 0,
    current: null,
    conflict: null,
    action: [JobAction.CANCEL],
    detail: null,
    created: moment,
    updated: moment
  }
  const cut = { ...job, state: JobState.INTERRUPTED, action: [JobAction.RESELECT, JobAction.DISMISS] }
  const failed = { ...upload, phase: UploadPhase.FAILED }
  expect(ActivityOf({ upload: [upload], job: [job] })).toEqual({ upload: [upload], job: [] })
  expect(BusyCount({ upload: [upload], job: [job] })).toBe(1)
  // Chosen again a moment ago: the server's list is behind.
  expect(ActivityOf({ upload: [upload], job: [cut] })).toEqual({ upload: [upload], job: [] })
  expect(ActivityOf({ upload: [failed], job: [cut] })).toEqual({ upload: [], job: [cut] })
  expect(BusyCount({ upload: [failed], job: [cut] })).toBe(0)
  // Sent by another tab.
  expect(BusyCount({ upload: [], job: [job] })).toBe(1)
})
