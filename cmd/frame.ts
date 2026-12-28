import { Effect, Layer, Queue, Sink, Stdio, Stream } from "effect"
import { RpcSerialization, RpcServer } from "effect/rpc"

import {
  FinderMemory,
  FinderMemoryHandlerLayer,
  SampleBucket,
  SampleLocation,
  SampleRemoteId
} from "@/client/adapter/finder.memory.adapter"
import { LookDefault } from "@/shared/config/look.config"
import { PreviewBound, PreviewKind } from "@/shared/config/preview.config"
import { ReportNoticeNow } from "@/shared/config/report.config"
import type { Desk } from "@/shared/dto/desk.dto"
import { ObjectChanged } from "@/shared/dto/error.dto"
import { HelperRpc, NativeRpc } from "@/shared/dto/finder.dto"
import { JobId, PlanEvent, type Job } from "@/shared/dto/job.dto"
import { QuestionId } from "@/shared/dto/question.dto"

/** Where the golden frames live, relative to the repository. */
export const FrameFolder = "app/desktop/frame"

const listingId = "00000001-0000-4000-8000-000000000001"
const jobId = "3b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"
const waitingId = "3b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d22"
const questionId = "00000005-0000-4000-8000-000000000001"
const ref = { remoteId: SampleRemoteId, bucket: SampleBucket, key: "a.txt" }
/** What `PreviewDescribe` says of it. */
const shown = '"00000000" 12'
const arrangement = { field: "name", order: "ascending", filter: "", group: "none" }
const source = { remoteId: SampleRemoteId, bucket: SampleBucket, selection: { _tag: "Pick", key: ["a.txt"] } }

const request = (id: string, tag: string, payload?: unknown) => ({
  _tag: "Request",
  id,
  tag,
  payload: payload ?? null,
  headers: []
})
const ack = { _tag: "Ack", requestId: "1" }
const open = request("0", "ListingOpen", { target: { _tag: "Folder", location: SampleLocation }, arrangement })

type Step =
  /** Sends one frame. */
  | { readonly send: unknown }
  /** Waits until this many frames in total have come back. */
  | { readonly wait: number }

/**
 * One helper process per case. Every case waits for a reply before its next frame, so the output order is fixed.
 * Request ids are strings, which is what the Mac client sends.
 */
export const FrameCase: Readonly<Record<string, ReadonlyArray<Step>>> = {
  "app-status": [{ send: request("1", "AppStatus") }, { wait: 1 }],
  "update-recall": [{ send: request("1", "UpdateRecall") }, { wait: 1 }],
  "update-check": [{ send: request("1", "UpdateCheck", { due: false }) }, { wait: 1 }],
  "update-choose": [{ send: request("1", "UpdateChoose", { automatic: true }) }, { wait: 1 }],
  "report-recall": [{ send: request("1", "ReportRecall", { notice: ReportNoticeNow }) }, { wait: 1 }],
  "report-show": [{ send: request("1", "ReportShow", { notice: ReportNoticeNow }) }, { wait: 1 }],
  "report-choose": [{ send: request("1", "ReportChoose", { enabled: false, notice: ReportNoticeNow }) }, { wait: 1 }],
  "report-panic": [
    { send: request("1", "ReportPanic", { place: { path: "src/finder.rs", line: 12, column: 5 } }) },
    { wait: 1 },
    { send: request("2", "ReportPanic", { place: null }) },
    { wait: 2 }
  ],
  "cache-stat": [{ send: request("1", "CacheStat") }, { wait: 1 }],
  "cache-clear": [{ send: request("1", "CacheClear") }, { wait: 1 }],
  "remote-list": [{ send: request("1", "RemoteList") }, { wait: 1 }],
  "remote-save": [
    {
      send: request("1", "RemoteSave", {
        setting: {
          id: SampleRemoteId,
          name: "NAS",
          provider: "minio",
          endpoint: "http://nas.local:9000",
          region: "us-east-1",
          addressing: "path",
          bucket: ["photo"]
        },
        credential: { accessKeyId: "sample-key", secretAccessKey: "sample-secret" }
      })
    },
    { wait: 1 }
  ],
  "bucket-list": [{ send: request("1", "BucketList", { remoteId: SampleRemoteId }) }, { wait: 1 }],
  "listing-open": [{ send: open }, { wait: 1 }],
  /** The same rows in groups. Their counts add up to the rows, and no offset changes its meaning. */
  "listing-group": [
    { send: open },
    { wait: 1 },
    { send: request("1", "ListingArrange", { listingId, arrangement: { ...arrangement, group: "kind" } }) },
    { wait: 2 }
  ],
  /** From a client that knows nothing of groups. */
  "listing-ungrouped": [
    {
      send: request("1", "ListingOpen", {
        target: { _tag: "Folder", location: SampleLocation },
        arrangement: { field: "name", order: "ascending", filter: "" }
      })
    },
    { wait: 1 }
  ],
  "listing-window": [
    { send: open },
    { wait: 1 },
    { send: request("1", "ListingWindow", { listingId, revision: 1, offset: 0, limit: 500 }) },
    { wait: 2 }
  ],
  "listing-locate": [
    { send: open },
    { wait: 1 },
    { send: request("1", "ListingLocate", { listingId, revision: 1, seek: { _tag: "Key", key: "a.txt" } }) },
    { wait: 2 }
  ],
  "listing-check": [
    { send: open },
    { wait: 1 },
    { send: request("1", "ListingCheck", { listingId, revision: 1, key: ["none", "a.txt"] }) },
    { wait: 2 }
  ],
  "selection-freeze": [
    { send: open },
    { wait: 1 },
    { send: request("1", "SelectionFreeze", { listingId, revision: 1, range: { start: 0, end: 2 } }) },
    { wait: 2 }
  ],
  /** A stream that would never end by itself: chunk, ack, then a cancel answered by an interrupted exit. */
  "listing-watch-interrupt": [
    { send: open },
    { wait: 1 },
    { send: request("1", "ListingWatch", { listingId }) },
    { wait: 2 },
    { send: ack },
    { send: { _tag: "Interrupt", requestId: "1" } },
    { wait: 3 }
  ],
  "listing-expired": [{ send: request("1", "ListingWatch", { listingId }) }, { wait: 1 }],
  "object-stat": [{ send: request("1", "ObjectStat", ref) }, { wait: 1 }],
  "object-not-found": [{ send: request("1", "ObjectStat", { ...ref, key: "none" }) }, { wait: 1 }],
  "listing-close": [{ send: request("1", "ListingClose", { listingId }) }, { wait: 1 }],
  /** A stream that ends by itself, then the job it planned. */
  "job-plan-start": [
    { send: request("1", "JobPlan", { jobId, request: { _tag: "Copy", source, target: SampleLocation } }) },
    { wait: 1 },
    { send: ack },
    { wait: 2 },
    { send: request("2", "JobStart", { jobId, count: 1, conflict: "ask" }) },
    { wait: 3 }
  ],
  "job-list": [{ send: request("1", "JobList") }, { wait: 1 }],
  /** An answer to another question is refused, and the right one lets the job go on. */
  "job-resolve": [
    {
      send: request("1", "JobResolve", {
        jobId: waitingId,
        resolution: { questionId: "00000005-0000-4000-8000-000000000009", choice: "replace", everyItem: true }
      })
    },
    { wait: 1 },
    {
      send: request("2", "JobResolve", {
        jobId: waitingId,
        resolution: { questionId, choice: "keep-both", everyItem: false }
      })
    },
    { wait: 2 }
  ],
  "path-plan": [
    {
      send: request("1", "PathPlan", {
        jobId,
        request: { _tag: "UploadPath", path: ["/Users/me/a.txt"], target: SampleLocation }
      })
    },
    { wait: 1 },
    { send: ack },
    { wait: 2 }
  ],
  "preview-describe": [{ send: request("1", "PreviewDescribe", ref) }, { wait: 1 }],
  "preview-fetch": [{ send: request("1", "PreviewFetch", ref) }, { wait: 1 }],
  "preview-fetch-gallery": [
    { send: request("1", "PreviewFetch", { ...ref, bound: "gallery", version: shown }) },
    { wait: 1 }
  ],
  /** The object is no longer the one that was described. */
  "preview-fetch-changed": [
    { send: request("1", "PreviewFetch", { ...ref, bound: "look", version: "old" }) },
    { wait: 1 }
  ],
  "desk-recall": [{ send: request("1", "DeskRecall") }, { wait: 1 }],
  "desk-save": [
    {
      send: request("1", "DeskSave", {
        place: { _tag: "Folder", location: { ...SampleLocation, prefix: "trip/" } },
        look: { ...LookDefault, view: "gallery", group: "modified" }
      })
    },
    { wait: 1 },
    { send: request("2", "DeskSave", { place: { _tag: "Remote", remoteId: SampleRemoteId }, look: LookDefault }) },
    { wait: 2 },
    { send: request("3", "DeskRecall") },
    { wait: 3 }
  ],
  /** The payload does not match its schema. */
  "bad-payload": [{ send: request("1", "BucketList", { remoteId: "x" }) }, { wait: 1 }],
  "unknown-call": [{ send: request("1", "Nothing") }, { wait: 1 }]
}

const moment = { epoch: 0, label: "1 Jan 1970, 00:00" }

const NativeMemoryLayer = NativeRpc.toLayer(
  Effect.sync(() => {
    let desk: Desk = { place: null, look: LookDefault }
    return NativeRpc.of({
      PathPlan: ({ jobId: id }) =>
        Stream.make(
          PlanEvent.cases.Ready.make({
            plan: {
              jobId: id,
              kind: "upload-path",
              count: 1,
              size: 12,
              label: "a.txt",
              rootCount: 1,
              root: ["a.txt"],
              conflictCount: 1,
              conflict: [{ item: 0, name: "a.txt", sourceSize: 12, targetSize: 10, targetModified: moment }],
              notice: ["race"],
              expires: moment
            }
          })
        ),
      PreviewFetch: ({ bound, bucket, key, remoteId, version }) =>
        bound !== PreviewBound.NONE && version !== shown
          ? Effect.fail(new ObjectChanged({ key }))
          : Effect.succeed({
              path: "/private/tmp/find3r/a.txt",
              preview: {
                ref: { remoteId, bucket, key },
                name: "a.txt",
                kind: PreviewKind.TEXT,
                contentType: "text/plain",
                size: 12,
                previewSize: 12,
                automatic: true,
                version: shown
              }
            }),
      DeskRecall: () => Effect.sync(() => desk),
      DeskSave: (next) => Effect.sync(() => void (desk = next)),
      ReportPanic: () => Effect.void
    })
  })
)

/**
 * The complete helper contract over stdio, answering from memory. `cmd/helper.bun.ts` runs it on real pipes.
 * It needs only `Stdio`.
 */
export const SampleHelperLayer = RpcServer.layer(HelperRpc).pipe(
  Layer.provide(RpcServer.layerProtocolStdio({ onStdinEnd: "interrupt" })),
  Layer.provide([RpcSerialization.layerNdjson, FinderMemoryHandlerLayer, NativeMemoryLayer])
)

const waiting: Job = {
  jobId: JobId.make(waitingId),
  kind: "copy",
  state: "waiting",
  phase: "transfer",
  label: "a.txt",
  target: "photo/",
  count: 1,
  doneCount: 0,
  skippedCount: 0,
  failedCount: 0,
  keptCount: 0,
  size: 12,
  doneSize: 0,
  current: null,
  conflict: {
    questionId: QuestionId.make(questionId),
    item: 0,
    name: "a.txt",
    sourceSize: 12,
    targetSize: 10,
    targetModified: moment
  },
  action: ["resolve", "cancel"],
  detail: null,
  created: moment,
  updated: moment
}
/** One job that waits for an answer, on the same server that the helper serves. */
const WaitingLayer = Layer.effectDiscard(Effect.flatMap(FinderMemory, (memory) => memory.plantJob(waiting))).pipe(
  Layer.provide(FinderMemoryHandlerLayer)
)

/** Plays one case against the real server over the real NDJSON protocol, with stdio replaced by queues. */
const play = Effect.fnUntraced(function* (step: ReadonlyArray<Step>) {
  const stdin = yield* Queue.unbounded<Uint8Array>()
  const output: string[] = []
  const arrived = yield* Queue.unbounded<void>()
  const decoder = new TextDecoder()
  let rest = ""
  const stdio = Stdio.layerTest({
    stdin: Stream.fromQueue(stdin),
    stdout: () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.suspend(() => {
          rest += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
          const line = rest.split("\n")
          rest = line.pop() ?? ""
          // Fiber numbers depend on scheduling. Everything else is exactly what the wire carries.
          output.push(...line.map((text) => text.replace(/"fiberId":\d+/, '"fiberId":0')))
          return Effect.forEach(line, () => Queue.offer(arrived, undefined), { discard: true })
        })
      )
  })
  // The protocol interrupts the fiber that built it when the connection ends, so it needs its own.
  yield* Effect.forkScoped(Layer.launch(Layer.provide(SampleHelperLayer, [stdio, WaitingLayer])))
  const input: string[] = []
  let seen = 0
  for (const item of step) {
    if ("send" in item) {
      const line = JSON.stringify(item.send)
      input.push(line)
      yield* Queue.offer(stdin, new TextEncoder().encode(`${line}\n`))
    } else {
      for (; seen < item.wait; seen++) yield* Queue.take(arrived)
    }
  }
  return { input, output: [...output] }
}, Effect.scoped)

/** File name to content for every case: `<case>.in.ndjson` goes to the helper, `<case>.out.ndjson` comes back. */
export const RecordFrame = Effect.gen(function* () {
  const file: Record<string, string> = {}
  for (const [name, step] of Object.entries(FrameCase)) {
    const { input, output } = yield* play(step)
    file[`${name}.in.ndjson`] = `${input.join("\n")}\n`
    file[`${name}.out.ndjson`] = `${output.join("\n")}\n`
  }
  return file
})
