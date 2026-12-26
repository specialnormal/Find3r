import { appendFileSync } from "node:fs"
import { mkdir, open, readdir, rm, stat } from "node:fs/promises"
import { basename, join } from "node:path"

import { BunRuntime } from "@effect/platform-bun"
import { Clock, Config, Data, Effect, Layer, Schedule, Schema, Stream } from "effect"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"

import { JobAction, JobState } from "@/shared/config/job.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { ConflictPolicy, TransferLimit } from "@/shared/config/transfer.config"
import { HelperRpc } from "@/shared/dto/finder.dto"
import { JobId, JobRequest, PathRequest, type Job, type PlanEvent } from "@/shared/dto/job.dto"
import { BucketName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { Selection } from "@/shared/dto/object.dto"
import { RemoteDraft, RemoteId } from "@/shared/dto/remote.dto"

import { MakeOrigin } from "./origin.bun"
import { Pattern } from "./sample.bun"

/**
 * One stage of `deploy/large.sh`: a file above the 5 GB limit of a single copy, through the compiled Mac helper over
 * stdio, as the app uses it. Contents are compared by SHA-256, read back with a separate S3 client. Every object goes
 * as soon as nothing needs it, so that the disk holds as little as possible.
 */

class LargeError extends Data.TaggedError("LargeError")<{ readonly message: string }> {}
const fail = (message: string) => Effect.fail(new LargeError({ message }))
const same = (what: string, actual: unknown, expected: unknown) =>
  Bun.deepEquals(actual, expected, true)
    ? Effect.void
    : fail(`${what}: expected ${Bun.inspect(expected)}, got ${Bun.inspect(actual)}`)
const attempt = <A>(what: string, work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (cause) => new LargeError({ message: `${what}: ${String(cause)}` }) })

const Setting = Config.all({
  helper: Config.String("LARGE_HELPER"),
  work: Config.String("LARGE_WORK"),
  size: Config.Int("LARGE_SIZE"),
  evidence: Config.String("LARGE_EVIDENCE"),
  garage: Config.String("LARGE_GARAGE").pipe(Config.withDefault("")),
  versity: Config.String("LARGE_VERSITY").pipe(Config.withDefault(""))
})

const chunk = 16 * 1024 * 1024
/** The size of one server-side part. The number of parts in the ETag tells it from a copy that moved the bytes. */
const copyPart = 512 * 1024 * 1024
const bucket = BucketName.make("large")
const none = FolderPrefix.make("")
const prefixOf = (name: string) => FolderPrefix.make(`${name}/`)

const server = {
  garage: {
    id: RemoteId.make("6f0c1c5e-0000-4000-8000-000000000001"),
    provider: Provider.GARAGE,
    region: "garage",
    accessKeyId: "GKf1ad3ef1ad3ef1ad3ef1ad3e",
    secretAccessKey: "f1ad3e00".repeat(8)
  },
  versity: {
    id: RemoteId.make("6f0c1c5e-0000-4000-8000-000000000002"),
    provider: Provider.CUSTOM,
    region: "us-east-1",
    accessKeyId: "find3r-local-test",
    secretAccessKey: "find3r-local-test-secret"
  }
} as const
type ServerName = keyof typeof server
type Server = (typeof server)[ServerName] & {
  readonly name: ServerName
  /** Docker chooses the port. */
  readonly endpoint: string
  readonly origin: ReturnType<typeof MakeOrigin>
}
const serverOf = (name: ServerName, endpoint: string): Server => ({
  ...server[name],
  name,
  endpoint,
  origin: MakeOrigin({ ...server[name], endpoint })
})

const digestFile = (path: string) =>
  attempt(path, async () => {
    const hash = new Bun.CryptoHasher("sha256")
    for await (const part of Bun.file(path).stream()) hash.update(part)
    return hash.digest("hex")
  })

const makeFile = (path: string, size: number) =>
  attempt(path, async () => {
    const hash = new Bun.CryptoHasher("sha256")
    const file = await open(path, "wx")
    for (let at = 0; at < size; at += chunk) {
      const part = Pattern(Math.min(chunk, size - at), at / chunk + 1)
      hash.update(part)
      await file.write(part)
    }
    await file.close()
    return hash.digest("hex")
  })

const active: ReadonlySet<JobState> = new Set([JobState.QUEUED, JobState.RUNNING])

/** The largest resident size of the helper, in MiB, since the last question. */
const memory = { pid: 0, peak: 0 }
const watchMemory = Effect.gen(function* () {
  if (memory.pid === 0) return
  const text = yield* attempt("ps", () =>
    new Response(Bun.spawn(["ps", "-o", "rss=", "-p", `${memory.pid}`]).stdout).text()
  )
  memory.peak = Math.max(memory.peak, Math.round(Number(text.trim() || 0) / 1024))
}).pipe(Effect.ignore, Effect.repeat(Schedule.spaced("200 millis")))

const Large = Effect.gen(function* () {
  const setting = yield* Setting
  const source = join(setting.work, "large.bin")
  const down = join(setting.work, "down")
  const data = join(setting.work, "data")

  /** Starts the helper and talks to it the way the window does. Leaving the scope kills it at once. */
  const helper = Effect.gen(function* () {
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.spawn([setting.helper], {
          stdin: "pipe",
          stdout: "pipe",
          stderr: Bun.file(join(setting.work, "helper.log")),
          env: {
            HOME: setting.work,
            TZ: "Asia/Bangkok",
            FIND3R_DATA_DIR: data,
            FIND3R_MASTER_KEY: "0".repeat(64),
            FIND3R_REPORT: "false"
          }
        })
      ),
      (one) =>
        Effect.promise(async () => {
          one.kill("SIGKILL")
          memory.pid = 0
          await one.exited
        })
    )
    memory.pid = child.pid
    const socket = yield* Socket.fromTransformStream(
      Effect.succeed({
        readable: child.stdout,
        writable: new WritableStream<Uint8Array>({
          write: async (part) => {
            child.stdin.write(part)
            await child.stdin.flush()
          }
        })
      })
    )
    const protocol = RpcClient.layerProtocolSocket({ pingInterval: "1 hour" }).pipe(
      Layer.provide([Layer.succeed(Socket.Socket, socket), RpcSerialization.layerNdjson])
    )
    return yield* RpcClient.make(HelperRpc).pipe(Effect.provide(yield* Layer.build(protocol)))
  })
  type Helper = Effect.Success<typeof helper>

  const check = <A, E, R>(name: string, work: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      memory.peak = 0
      const start = yield* Clock.currentTimeMillis
      const result = yield* work
      const seconds = ((yield* Clock.currentTimeMillis) - start) / 1_000
      yield* Effect.sync(() => {
        console.log(`ok   ${seconds.toFixed(1).padStart(6)} s  helper ${`${memory.peak}`.padStart(4)} MiB  ${name}`)
        appendFileSync(setting.evidence, `${JSON.stringify({ name, seconds, helperMebibyte: memory.peak })}\n`)
      })
      return result
    })

  const begin = Effect.fnUntraced(function* <E>(app: Helper, plan: (jobId: JobId) => Stream.Stream<PlanEvent, E>) {
    const jobId = JobId.make(crypto.randomUUID())
    const event = yield* Stream.runLast(plan(jobId)).pipe(Effect.flatMap(Effect.fromOption))
    if (event._tag !== "Ready") return yield* fail("the plan never became ready")
    yield* app.JobStart({ jobId, count: event.plan.count, conflict: ConflictPolicy.ASK })
    return jobId
  })
  const settled = (app: Helper, jobId: JobId) =>
    app.JobWatch({ jobId }).pipe(Stream.runLast, Effect.flatMap(Effect.fromOption))
  const succeed = Effect.fnUntraced(function* (app: Helper, jobId: JobId) {
    const { detail, failedCount, state } = yield* settled(app, jobId)
    yield* same("job", { state, failedCount, detail }, { state: JobState.SUCCEEDED, failedCount: 0, detail: null })
    yield* app.JobDismiss({ jobId })
  })
  const until = (app: Helper, jobId: JobId, accept: (job: Job) => boolean) =>
    app.JobWatch({ jobId }).pipe(Stream.takeUntil(accept), Stream.runLast, Effect.flatMap(Effect.fromOption))

  const save = (app: Helper, { accessKeyId, endpoint, id, name, provider, region, secretAccessKey }: Server) =>
    Effect.flatMap(
      Schema.decodeEffect(RemoteDraft)({
        setting: { id, name, provider, endpoint, region, addressing: Addressing.PATH, bucket: [bucket] },
        credential: { accessKeyId, secretAccessKey }
      }),
      (draft) => app.RemoteSave(draft)
    )
  const transfer = (from: Server, key: string, to: Server, folder: string) => ({
    source: { remoteId: from.id, bucket, selection: Selection.cases.Pick.make({ key: [ObjectKey.make(key)] }) },
    target: { remoteId: to.id, bucket, prefix: prefixOf(folder) }
  })
  const etagOf = (at: Server, key: string) =>
    Effect.map(at.origin.head(bucket, key), ({ header, status }) => (status === 200 ? header.get("etag") : null))
  const holds = Effect.fnUntraced(function* (at: Server, key: string, hash: string) {
    yield* same(`${at.name} ${key}`, yield* at.origin.digest(bucket, key), hash)
    yield* same(`${at.name} open uploads`, yield* at.origin.unfinished(bucket, ""), [])
  })

  const single = Effect.fnUntraced(function* (at: Server, key: string, folder: string, hash: string) {
    const target = `${folder}/${basename(key)}`
    yield* check(
      `${at.name}: copy inside in one request`,
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* helper
          const request = JobRequest.cases.Copy.make(transfer(at, key, at, folder))
          yield* succeed(app, yield* begin(app, (jobId) => app.JobPlan({ jobId, request })))
        })
      )
    )
    yield* check(`${at.name}: copy inside: same SHA-256`, holds(at, target, hash))
    return target
  })

  /** Copies one object three times over: cancelled midway, killed midway and resumed, and then compared. */
  const copy = Effect.fnUntraced(function* (from: Server, key: string, to: Server, folder: string, hash: string) {
    const what = from.id === to.id ? `${from.name}: copy inside` : `${from.name} to ${to.name}: copy`
    const target = `${folder}/${basename(key)}`
    const request = JobRequest.cases.Copy.make(transfer(from, key, to, folder))
    /** Under way, with at least one part on the other side and more to come. */
    const midway = Effect.fnUntraced(function* (app: Helper) {
      const jobId = yield* begin(app, (id) => app.JobPlan({ jobId: id, request }))
      const { doneSize, state } = yield* until(app, jobId, (job) => job.doneSize > 0 || !active.has(job.state))
      yield* same("state midway", state, JobState.RUNNING)
      if (doneSize >= setting.size) return yield* fail("the copy ended before it could be stopped")
      yield* same("open uploads midway", (yield* to.origin.unfinished(bucket, "")).length, 1)
      return { jobId, doneSize }
    })
    const etag = yield* etagOf(from, key)

    yield* check(
      `${what}, cancelled midway: source kept, no copy, no open upload`,
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* helper
          const { jobId } = yield* midway(app)
          yield* app.JobCancel({ jobId })
          yield* same("cancelled", (yield* settled(app, jobId)).state, JobState.CANCELED)
          yield* same("open uploads", yield* to.origin.unfinished(bucket, ""), [])
          yield* same("source", yield* etagOf(from, key), etag)
          yield* same("copy", yield* etagOf(to, target), null)
          yield* app.JobDismiss({ jobId })
        })
      )
    )
    const { doneSize, jobId } = yield* check(
      `${what}, helper killed with SIGKILL midway: source kept, no copy`,
      Effect.gen(function* () {
        const found = yield* Effect.scoped(Effect.flatMap(helper, midway))
        yield* same("source", yield* etagOf(from, key), etag)
        yield* same("copy", yield* etagOf(to, target), null)
        yield* same("open uploads", (yield* to.origin.unfinished(bucket, "")).length, 1)
        return found
      })
    )
    yield* check(
      `${what}, resumed after ${Math.round((doneSize / setting.size) * 100)}%`,
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* helper
          const found = (yield* app.JobList()).find((job) => job.jobId === jobId)
          yield* same("state", found?.state, JobState.INTERRUPTED)
          yield* same("resume offered", found?.action.includes(JobAction.RESUME), true)
          yield* app.JobResume({ jobId })
          yield* succeed(app, jobId)
        })
      )
    )
    const count = Math.ceil(setting.size / (from.id === to.id ? copyPart : TransferLimit.PART))
    yield* same("parts in the ETag", (yield* etagOf(to, target))?.replace(/^.*-|"$/g, ""), `${count}`)
    yield* check(`${what}: same SHA-256, ${count} parts`, holds(to, target, hash))
    return target
  })

  const move = Effect.fnUntraced(function* (from: Server, key: string, to: Server, folder: string, hash: string) {
    const what = from.id === to.id ? `${from.name}: move inside` : `${from.name} to ${to.name}: move`
    const target = `${folder}/${basename(key)}`
    yield* check(
      what,
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* helper
          const request = JobRequest.cases.Move.make(transfer(from, key, to, folder))
          yield* succeed(app, yield* begin(app, (jobId) => app.JobPlan({ jobId, request })))
        })
      )
    )
    yield* same("source after the move", yield* etagOf(from, key), null)
    yield* check(`${what}: same SHA-256`, holds(to, target, hash))
    return target
  })

  const alone = Effect.fnUntraced(function* (at: Server, hash: string) {
    yield* at.origin.ready
    yield* at.origin.createBucket(bucket)
    yield* check(
      `${at.name}: upload from disk`,
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* helper
          yield* save(app, at)
          const target = { remoteId: at.id, bucket, prefix: none }
          const request = PathRequest.cases.UploadPath.make({ path: [source], target })
          yield* succeed(app, yield* begin(app, (jobId) => app.PathPlan({ jobId, request })))
        })
      )
    )
    yield* check(`${at.name}: uploaded with the same SHA-256`, holds(at, "large.bin", hash))
    // Only a copy in parts can be stopped midway.
    const inside = setting.size > TransferLimit.COPY_SINGLE
    const copied = yield* inside ? copy(at, "large.bin", at, "copy", hash) : single(at, "large.bin", "copy", hash)
    yield* at.origin.remove(bucket, "large.bin")
    const moved = yield* move(at, copied, at, "moved", hash)
    yield* check(
      `${at.name}: download to disk with the same SHA-256`,
      Effect.scoped(
        Effect.gen(function* () {
          yield* attempt(down, () => mkdir(down, { recursive: true }))
          const app = yield* helper
          const selection = Selection.cases.Pick.make({ key: [ObjectKey.make(moved)] })
          const request = PathRequest.cases.DownloadPath.make({
            source: { remoteId: at.id, bucket, selection },
            directory: down
          })
          yield* succeed(app, yield* begin(app, (jobId) => app.PathPlan({ jobId, request })))
          yield* same("files", yield* attempt(down, () => readdir(down)), ["large.bin"])
          yield* same("download", yield* digestFile(join(down, "large.bin")), hash)
        })
      ).pipe(Effect.ensuring(Effect.promise(() => rm(down, { recursive: true, force: true }))))
    )
    return moved
  })

  yield* Effect.forkScoped(watchMemory)
  const hashFile = join(setting.work, "hash")
  const stage = Bun.argv[2]
  if (stage === "make") {
    const hash = yield* check(`a file of ${setting.size} bytes`, makeFile(source, setting.size))
    yield* attempt(hashFile, () => Bun.write(hashFile, hash))
    return
  }
  const hash = yield* attempt(hashFile, () => Bun.file(hashFile).text())
  yield* same("source file", (yield* attempt(source, () => stat(source))).size, setting.size)
  const [garage, versity] = [serverOf("garage", setting.garage), serverOf("versity", setting.versity)]
  if (stage === "garage") {
    yield* garage.origin.remove(bucket, yield* alone(garage, hash))
  } else if (stage === "versity") {
    yield* alone(versity, hash)
  } else if (stage === "cross") {
    yield* garage.origin.ready
    // Garage came back on another port.
    yield* Effect.scoped(Effect.flatMap(helper, (app) => save(app, garage)))
    const copied = yield* copy(versity, "moved/large.bin", garage, "cross", hash)
    yield* versity.origin.remove(bucket, "moved/large.bin")
    yield* versity.origin.remove(bucket, yield* move(garage, copied, versity, "back", hash))
  } else return yield* fail("Name a stage: make, garage, versity or cross.")
})

BunRuntime.runMain(Effect.scoped(Large))
