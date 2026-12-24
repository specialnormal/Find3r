import { BunRuntime } from "@effect/platform-bun"
import { Clock, Config, Data, Duration, Effect, Fiber, Layer, Schedule, Schema, Stream } from "effect"
import { Socket } from "effect/socket"

import { ConnectionLayer } from "@/client/adapter/connection.adapter"
import { ObjectUrl } from "@/client/adapter/content.adapter"
import { FinderClient, FinderClientFrom } from "@/client/adapter/finder.adapter"
import { ProviderReason } from "@/shared/config/error.config"
import { ItemOutcome, JobAction, JobNotice, JobPhase, JobState } from "@/shared/config/job.config"
import { GroupField, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { PreviewBound, PreviewLimit } from "@/shared/config/preview.config"
import { Addressing, GuardState, Provider } from "@/shared/config/remote.config"
import {
  ConflictChoice,
  ConflictPolicy,
  ContentMode,
  HttpHeader,
  HttpRoute,
  SessionLimit
} from "@/shared/config/transfer.config"
import { JobId, JobRequest } from "@/shared/dto/job.dto"
import { BucketName, EncodeKey, EntryName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ListingTarget } from "@/shared/dto/listing.dto"
import { Selection, type Location } from "@/shared/dto/object.dto"
import { QuestionId } from "@/shared/dto/question.dto"
import { RemoteDraft, RemoteId } from "@/shared/dto/remote.dto"
import { SessionState } from "@/shared/dto/session.dto"

import { MakeOrigin, type Origin } from "./origin.bun"
import { Pattern, Sample } from "./sample.bun"
import { AskTwice, MakeStage, UntilCopied, UntilJob, UntilSettled, type Stage } from "./wait"

/**
 * Drives the real container over HTTP and WebSocket against both servers of `deploy/remote.compose.yaml`, through the
 * web app's own RPC client. `deploy/smoke.sh` prepares everything and names it in the environment. What lands in a
 * bucket is checked with a separate S3 client.
 */

class SmokeError extends Data.TaggedError("SmokeError")<{ readonly message: string }> {}
const fail = (message: string) => Effect.fail(new SmokeError({ message }))
const same = (what: string, actual: unknown, expected: unknown) =>
  Bun.deepEquals(actual, expected, true)
    ? Effect.void
    : fail(`${what}: expected ${Bun.inspect(expected)}, got ${Bun.inspect(actual).slice(0, 600)}`)
const holds = (what: string, value: boolean) => (value ? Effect.void : fail(what))
const sameByte = (what: string, actual: Uint8Array, expected: Uint8Array) =>
  holds(
    `${what}: ${actual.length} bytes differ from the expected ${expected.length}`,
    Buffer.compare(actual, expected) === 0
  )

interface Step {
  readonly name: string
  readonly ok: boolean
  readonly millis: number
  readonly detail: string
}
const step: Step[] = []
/** Records a check and lets the others go on, so one run shows every failure. */
const say = (text: string) => Effect.sync(() => console.log(`       ${text}`))
const check = <A, E, R>(
  name: string,
  work: Effect.Effect<A, E, R>,
  limit: Duration.Input = "60 seconds",
  stage?: Stage
) =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis
    const standstill = () =>
      fail(
        `not done in ${Duration.format(Duration.fromInputUnsafe(limit))}. Still going on: ${stage?.open() ?? "unknown"}`
      )
    const exit = yield* Effect.exit(Effect.timeoutOrElse(work, { duration: limit, orElse: standstill }))
    const millis = (yield* Clock.currentTimeMillis) - start
    const ok = exit._tag === "Success"
    step.push({ name, ok, millis, detail: ok ? "" : String(exit.cause) })
    yield* Effect.sync(() => console.log(`${ok ? "ok  " : "FAIL"} ${String(millis).padStart(6)} ms  ${name}`))
    if (!ok) yield* Effect.sync(() => console.log(`       ${String(exit.cause).slice(0, 900)}`))
    return exit
  })

/** Bun's WebSocket takes headers. The DOM types in this project hide that, so the call goes through `Reflect`. */
const openSocket = (url: string, headers: Record<string, string>): WebSocket =>
  Reflect.construct(WebSocket, [url, { headers }])

const docker = Effect.fnUntraced(function* (...argument: ReadonlyArray<string>) {
  return yield* Effect.tryPromise({
    try: async () => {
      const child = Bun.spawn(["docker", ...argument], { stdout: "pipe", stderr: "pipe" })
      const [out, error, code] = await Promise.all([
        new Response(child.stdout).bytes(),
        new Response(child.stderr).bytes(),
        child.exited
      ])
      return { out, error, code }
    },
    catch: (cause) => new SmokeError({ message: `docker ${argument[0]}: ${String(cause)}` })
  })
})

const Setting = Config.all({
  container: Config.String("SMOKE_CONTAINER"),
  image: Config.String("SMOKE_IMAGE"),
  base: Config.String("SMOKE_URL"),
  password: Config.String("SMOKE_PASSWORD"),
  evidence: Config.String("SMOKE_EVIDENCE")
})

/** Public credentials of `deploy/remote.compose.yaml`. */
const garage = {
  endpoint: "http://127.0.0.1:3900",
  region: "garage",
  accessKeyId: "GKf1ad3ef1ad3ef1ad3ef1ad3e",
  secretAccessKey: "f1ad3e00".repeat(8)
}
const versity = {
  endpoint: "http://127.0.0.1:7070",
  region: "us-east-1",
  accessKeyId: "find3r-local-test",
  secretAccessKey: "find3r-local-test-secret"
}

/** Everything the server ever said, to search for secrets at the end. */
const heard: string[] = []
const run = crypto.randomUUID().slice(0, 8)
const photo = BucketName.make("photo")
const many = BucketName.make("many")
const archive = BucketName.make("archive")
const arrangement = { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE }
const newJob = () => JobId.make(crypto.randomUUID())
const keyOf = (text: string) => ObjectKey.make(EncodeKey(text))
const prefixOf = (text: string) => FolderPrefix.make(EncodeKey(text))

const Smoke = Effect.gen(function* () {
  const setting = yield* Setting
  const host = new URL(setting.base).host
  const own = { origin: setting.base, [HttpHeader.CLIENT]: HttpHeader.CLIENT_VALUE }

  const request = (path: string, init: RequestInit = {}) =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(`${setting.base}${path}`, {
          ...init,
          signal,
          redirect: "manual",
          decompress: false
        })
        const body = await response.bytes()
        const type = response.headers.get("content-type") ?? ""
        heard.push(JSON.stringify([...response.headers].filter(([name]) => name !== "set-cookie")))
        if (type.includes("json")) heard.push(new TextDecoder().decode(body))
        return { status: response.status, header: response.headers, body, text: new TextDecoder().decode(body) }
      },
      catch: (cause) => new SmokeError({ message: `${path}: ${String(cause)}` })
    })
  const login = (password: string, headers: Record<string, string> = own) =>
    request(HttpRoute.LOGIN, { method: "POST", headers, body: JSON.stringify({ password }) })
  const signIn = Effect.gen(function* () {
    const response = yield* login(setting.password)
    yield* same("login status", response.status, 204)
    const [cookie = ""] = (response.header.get("set-cookie") ?? "").split(";")
    yield* holds("login sets the session cookie", cookie.length > SessionLimit.COOKIE.length + 20)
    return cookie
  })
  const up = request(HttpRoute.HEALTH).pipe(
    Effect.filterOrFail(
      ({ status }) => status === 200,
      () => new SmokeError({ message: "not healthy" })
    ),
    Effect.retry(Schedule.max([Schedule.spaced("100 millis"), Schedule.recurs(200)]))
  )

  /** Opens a raw socket and reports how it ended: whether it opened, and a promise of its close. */
  const dial = (headers: Record<string, string>) =>
    Effect.callback<{ readonly opened: boolean; readonly closed: Promise<number> }>((resume) => {
      const socket = openSocket(`ws://${host}${HttpRoute.RPC}`, headers)
      const closed = new Promise<number>((done) => socket.addEventListener("close", ({ code }) => done(code)))
      socket.addEventListener("open", () => resume(Effect.succeed({ opened: true, closed })))
      void closed.then(() => resume(Effect.succeed({ opened: false, closed })))
    })
  const client = (cookie: string) =>
    FinderClientFrom(
      Socket.layerWebSocket(`ws://${host}${HttpRoute.RPC}`).pipe(
        Layer.provide(
          Layer.succeed(Socket.WebSocketConstructor, (url) => {
            const socket = openSocket(url, { cookie, origin: setting.base })
            socket.addEventListener("message", ({ data }) => heard.push(String(data)))
            return socket
          })
        )
      )
    ).pipe(Layer.provide(ConnectionLayer))

  const draftOf = (id: RemoteId, name: string, provider: Provider, inside: string, from: typeof garage) =>
    Schema.decodeEffect(RemoteDraft)({
      setting: {
        id,
        name,
        provider,
        endpoint: inside,
        region: from.region,
        addressing: Addressing.PATH,
        bucket: []
      },
      credential: { accessKeyId: from.accessKeyId, secretAccessKey: from.secretAccessKey }
    })

  // ---- Access -------------------------------------------------------------------------------------------------

  const access = Effect.gen(function* () {
    yield* check(
      "access: refuses to start without a password",
      Effect.gen(function* () {
        const { code, error, out } = yield* docker("run", "--rm", "--name", `${setting.container}-bare`, setting.image)
        yield* holds("the server started without a password", code !== 0)
        yield* holds(
          "the reason is named",
          new TextDecoder().decode(Buffer.concat([out, error])).includes("FIND3R_PASSWORD")
        )
      })
    )
    yield* check(
      "access: session, login and origin rules",
      Effect.gen(function* () {
        const state = yield* Schema.decodeEffect(Schema.fromJsonString(SessionState))(
          (yield* request(HttpRoute.SESSION)).text
        )
        yield* same("state", state, { passwordRequired: true, authenticated: false })
        yield* same("wrong password", (yield* login("wrong")).status, 401)
        yield* same(
          "foreign origin",
          (yield* login(setting.password, { ...own, origin: "http://evil.test" })).status,
          403
        )
        yield* same("missing client header", (yield* login(setting.password, { origin: setting.base })).status, 403)
        yield* same("no session", (yield* request(`${HttpRoute.OBJECT}?key=a`)).status, 401)
        const { header } = yield* login(setting.password)
        yield* holds(
          "cookie flags",
          /HttpOnly/.test(header.get("set-cookie") ?? "") && /SameSite=Strict/.test(header.get("set-cookie") ?? "")
        )
      })
    )
    yield* check(
      "access: socket needs origin and session, and closes at logout",
      Effect.gen(function* () {
        const cookie = yield* signIn
        yield* same("no cookie", (yield* dial({ origin: setting.base })).opened, false)
        yield* same("foreign origin", (yield* dial({ cookie, origin: "http://evil.test" })).opened, false)
        const socket = yield* dial({ cookie, origin: setting.base })
        yield* same("own origin", socket.opened, true)
        yield* same(
          "logout",
          (yield* request(HttpRoute.LOGOUT, { method: "POST", headers: { ...own, cookie } })).status,
          204
        )
        yield* Effect.timeout(
          Effect.promise(() => socket.closed),
          "3 seconds"
        )
        yield* same("the old cookie is dead", (yield* dial({ cookie, origin: setting.base })).opened, false)
      })
    )
    yield* check(
      "access: app shell under a strict policy",
      Effect.gen(function* () {
        const shell = yield* request("/")
        yield* same("shell", shell.status, 200)
        yield* holds("policy", (shell.header.get("content-security-policy") ?? "").includes("script-src 'self'"))
        const script = /<script[^>]+src="([^"]+)"/.exec(shell.text)?.[1] ?? ""
        yield* same("bundle", (yield* request(new URL(script, `${setting.base}/`).pathname)).status, 200)
        yield* holds("no inline script", !/<script(?![^>]*\bsrc=)[^>]*>/.test(shell.text))
      })
    )
  })

  // ---- Remotes ------------------------------------------------------------------------------------------------

  const garageId = RemoteId.make(crypto.randomUUID())
  const versityId = RemoteId.make(crypto.randomUUID())
  const garageDraft = yield* draftOf(garageId, "Garage", Provider.GARAGE, "http://find3r-garage:3900", garage)
  const versityDraft = yield* draftOf(versityId, "Versity", Provider.CUSTOM, "http://find3r-versity:7070", versity)

  /** One signed-in client and the helpers every remote check uses. */
  const connect = Effect.gen(function* () {
    const cookie = yield* signIn
    const rpc = yield* FinderClient.pipe(Effect.provide(yield* Layer.build(client(cookie))))
    const settled = (jobId: JobId, stage?: Stage) => UntilSettled(rpc.JobWatch({ jobId }), stage)
    const plan = Effect.fnUntraced(function* (jobRequest: JobRequest) {
      const jobId = newJob()
      const event = yield* Stream.runLast(rpc.JobPlan({ jobId, request: jobRequest })).pipe(
        Effect.flatMap(Effect.fromOption)
      )
      if (event._tag !== "Ready") return yield* fail("the plan never became ready")
      const begin = rpc.JobStart({ jobId, count: event.plan.count, conflict: ConflictPolicy.ASK })
      return { jobId, plan: event.plan, begin }
    })
    const start = (jobRequest: JobRequest) => Effect.tap(plan(jobRequest), ({ begin }) => begin)
    return {
      rpc,
      plan,
      start,
      settled,
      work: (jobRequest: JobRequest, stage?: Stage) =>
        Effect.gen(function* () {
          const { jobId, plan } = yield* start(jobRequest)
          const job = yield* settled(jobId, stage)
          yield* same(
            `${plan.kind} ${plan.label}`,
            [job.state, job.failedCount, job.detail],
            [JobState.SUCCEEDED, 0, null]
          )
          return job
        }),
      open: (location: Location) =>
        rpc.ListingOpen({ target: ListingTarget.cases.Folder.make({ location }), arrangement }),
      content: (remote: RemoteId, bucket: BucketName, key: ObjectKey, mode: ContentMode, headers = {}) =>
        request(`${HttpRoute.OBJECT}?${new URLSearchParams({ remote, bucket, key, mode })}`, {
          headers: { cookie, ...headers }
        }),
      preview: (remote: RemoteId, key: ObjectKey, bound: PreviewBound, version: string, headers = {}) =>
        request(ObjectUrl({ remote, bucket: photo, key, mode: ContentMode.INLINE, bound, version }), {
          headers: { cookie, ...headers }
        }),
      part: (id: JobId, number: number, body: Uint8Array<ArrayBuffer>) =>
        request(`${HttpRoute.UPLOAD}/${id}/${number}`, { method: "PUT", headers: { ...own, cookie }, body })
    }
  })
  type Connected = Effect.Success<typeof connect>

  const pick = (remoteId: RemoteId, bucket: BucketName, ...key: ReadonlyArray<ObjectKey>) => ({
    remoteId,
    bucket,
    selection: Selection.cases.Pick.make({ key })
  })

  const eachRemote = (name: string, remoteId: RemoteId, origin: Origin, app: Connected) => {
    const base = `smoke-${run}/change/`
    const here = () => ({ remoteId, bucket: photo, prefix: prefixOf(base) })
    const upload = Effect.fnUntraced(function* (
      file: string,
      body: Uint8Array<ArrayBuffer>,
      conflict: ConflictPolicy,
      replace?: QuestionId
    ) {
      const uploadId = newJob()
      const ticket = yield* app.rpc.UploadStart({
        uploadId,
        location: here(),
        folder: [],
        name: EntryName.make(file),
        size: body.length,
        contentType: "text/plain",
        conflict,
        ...(replace ? { replace } : {})
      })
      if (ticket._tag !== "Send") return yield* fail("the upload was skipped")
      const { partCount, partSize } = ticket
      yield* Effect.forEach(
        Array.from({ length: partCount }, (_, index) => index),
        (index) =>
          Effect.flatMap(
            app.part(uploadId, index + 1, body.slice(index * partSize, (index + 1) * partSize)),
            ({ status, text }) => holds(`part ${index + 1}: ${status} ${text}`, status === 204)
          ),
        { concurrency: 3, discard: true }
      )
      return yield* app.rpc.UploadFinish({ uploadId })
    })

    const listing = check(
      `${name}: lists folders, odd names and 5,000 objects`,
      Effect.gen(function* () {
        const catalog = yield* app.rpc.BucketList({ remoteId })
        yield* same("buckets", catalog.bucket.map(({ name }) => name).toSorted(), ["archive", "empty", "many", "photo"])
        const odd = yield* app.open({ remoteId, bucket: photo, prefix: prefixOf("odd/") })
        const window = yield* app.rpc.ListingWindow({
          listingId: odd.listingId,
          revision: odd.revision,
          offset: 0,
          limit: 100
        })
        const expected = Sample.file.map(({ key }) => key).filter((key) => /^odd\/[^/]+$/.test(key))
        const file = window.row.filter(({ kind }) => kind === "object")
        yield* same("odd names", file.map(({ name }) => `odd/${name}`).toSorted(), expected.toSorted())
        yield* Effect.forEach(
          file,
          ({ key }) =>
            Effect.gen(function* () {
              const got = yield* app.content(remoteId, photo, key, ContentMode.ATTACHMENT)
              yield* same(`download ${key}`, got.status, 200)
              yield* sameByte(key, got.body, (yield* origin.get("photo", key)).body)
            }),
          { concurrency: 4, discard: true }
        )
        const folder = yield* app.open({ remoteId, bucket: many, prefix: prefixOf("folder/") })
        const last = yield* app.rpc.ListingWatch({ listingId: folder.listingId }).pipe(
          Stream.takeUntil(({ phase }) => phase === ListingPhase.COMPLETE || phase === ListingPhase.FAILED),
          Stream.runLast,
          Effect.flatMap(Effect.fromOption)
        )
        yield* same("5,000 objects", [last.phase, last.rowCount], [ListingPhase.COMPLETE, 5_000])
      })
    )

    const group = check(
      `${name}: groups 5,000 objects and moves no offset of a window`,
      Effect.gen(function* () {
        const { listingId } = yield* app.open({ remoteId, bucket: many, prefix: prefixOf("folder/") })
        yield* app.rpc.ListingWatch({ listingId }).pipe(
          Stream.takeUntil(({ phase }) => phase === ListingPhase.COMPLETE || phase === ListingPhase.FAILED),
          Stream.runDrain
        )
        const by = { ...arrangement, group: GroupField.MODIFIED }
        const grouped = yield* app.rpc.ListingArrange({ listingId, arrangement: by })
        const count = grouped.group.reduce((total, one) => total + one.count, 0)
        yield* same("counts", [count, grouped.rowCount], [5_000, 5_000])
        yield* holds("a group has a name", grouped.group.length > 0 && grouped.group.every(({ label }) => label !== ""))
        const { revision } = grouped
        const { row } = yield* app.rpc.ListingWindow({ listingId, revision, offset: 4_999, limit: 10 })
        yield* same("the last offset", row.length, 1)
      })
    )

    const bound = check(
      `${name}: reads no more of an object than a preview may show`,
      Effect.gen(function* () {
        const key = keyOf(`smoke-${run}/bound/long.txt`)
        const long = new Uint8Array(new TextEncoder().encode("0123456789abcdef".repeat(40_000)))
        yield* same("put", (yield* origin.put("photo", key, long, { "content-type": "text/plain" })).status, 200)
        const ref = { remoteId, bucket: photo, key }
        const large = { ...ref, key: keyOf(Sample.LARGE.key) }
        const told = yield* app.rpc.PreviewDescribe(ref)
        const { version } = yield* app.rpc.PreviewDescribe(large)
        const [gallery, look, whole, end, refused] = yield* Effect.all(
          [
            app.preview(remoteId, key, PreviewBound.GALLERY, told.version),
            app.preview(remoteId, key, PreviewBound.LOOK, told.version),
            app.preview(remoteId, key, PreviewBound.NONE, ""),
            app.preview(remoteId, key, PreviewBound.GALLERY, told.version, { range: "bytes=65530-" }),
            app.preview(remoteId, large.key, PreviewBound.GALLERY, version)
          ],
          { concurrency: 5 }
        )
        yield* sameByte("gallery", gallery.body, long.slice(0, PreviewLimit.AUTOMATIC_TEXT_BYTE))
        yield* sameByte("quick look", look.body, long.slice(0, PreviewLimit.TEXT_BYTE))
        yield* sameByte("whole", whole.body, long)
        yield* same("a range ends at the bound", end.header.get("content-range"), "bytes 65530-65535/65536")
        yield* same("nothing to show", refused.status, 413)
        yield* same("put again", (yield* origin.put("photo", key, long, { "content-type": "video/mp4" })).status, 200)
        yield* same("changed", (yield* app.preview(remoteId, key, PreviewBound.LOOK, told.version)).status, 409)
        yield* same("described", [told.automatic, told.previewSize], [true, PreviewLimit.TEXT_BYTE])
      })
    )

    const download = check(
      `${name}: downloads byte for byte, in ranges, and never inlines script`,
      Effect.gen(function* () {
        const large = keyOf(Sample.LARGE.key)
        const expected = Pattern(Sample.LARGE.size)
        const [whole, slice, zipped, vector, image, past, document] = yield* Effect.all(
          [
            app.content(remoteId, photo, large, ContentMode.ATTACHMENT),
            app.content(remoteId, photo, large, ContentMode.ATTACHMENT, { range: "bytes=16777000-16777999" }),
            app.content(remoteId, photo, keyOf(Sample.GZIP.key), ContentMode.ATTACHMENT),
            app.content(remoteId, photo, keyOf("image/script.svg"), ContentMode.INLINE),
            app.content(remoteId, photo, keyOf("image/small.png"), ContentMode.INLINE),
            app.content(remoteId, photo, large, ContentMode.ATTACHMENT, { range: "bytes=99999999-" }),
            app.content(remoteId, photo, keyOf("document/sample.pdf"), ContentMode.INLINE)
          ],
          { concurrency: 7 }
        )
        // Bun sends streamed bodies chunked, so there is no Content-Length to compare.
        yield* same("whole", whole.status, 200)
        yield* sameByte("whole", whole.body, expected)
        yield* same(
          "range",
          [slice.status, slice.header.get("content-range")],
          [206, `bytes 16777000-16777999/${Sample.LARGE.size}`]
        )
        yield* sameByte("range", slice.body, expected.slice(16_777_000, 16_778_000))
        yield* same("encoding", zipped.header.get("content-encoding"), "gzip")
        yield* sameByte("stored gzip", zipped.body, (yield* origin.get("photo", Sample.GZIP.key)).body)
        yield* sameByte("readable gzip", Bun.gunzipSync(zipped.body), Sample.GZIP.plain)
        yield* same("svg", [vector.status, vector.header.get("content-type")], [200, "application/octet-stream"])
        yield* holds("svg is an attachment", (vector.header.get("content-disposition") ?? "").startsWith("attachment"))
        const policy = [vector, image, document].map(({ header }) => header.get("content-security-policy") ?? "")
        yield* same(
          "sandbox",
          policy.map((text) => text.includes("sandbox")),
          [true, true, false]
        )
        yield* holds("a PDF still loads nothing", (policy[2] ?? "").startsWith("default-src 'none'"))
        yield* same("pdf", document.header.get("content-type"), "application/pdf")
        yield* same(
          "png",
          [image.header.get("content-type"), image.header.get("x-content-type-options")],
          ["image/png", "nosniff"]
        )
        yield* same("past the end", past.status, 416)
      })
    )

    const change = check(
      `${name}: uploads, refuses to overwrite, renames and deletes`,
      Effect.gen(function* () {
        const small = new TextEncoder().encode("สวัสดี\n")
        const big = Pattern(40 * 1024 * 1024, 7)
        yield* Effect.all(
          [
            upload("small ไทย.txt", new Uint8Array(small), ConflictPolicy.ASK),
            upload("zero.txt", new Uint8Array(), ConflictPolicy.ASK),
            upload("big.bin", big, ConflictPolicy.ASK)
          ],
          { concurrency: 3 }
        )
        const stored = (key: string) => Effect.map(origin.get("photo", EncodeKey(`${base}${key}`)), ({ body }) => body)
        yield* sameByte("small", yield* stored("small ไทย.txt"), small)
        yield* sameByte("zero", yield* stored("zero.txt"), new Uint8Array())
        yield* sameByte("multipart", yield* stored("big.bin"), big)
        yield* same("no multipart upload is left", yield* origin.unfinished("photo", base), [])

        const conflict = yield* Effect.flip(upload("zero.txt", new Uint8Array(small), ConflictPolicy.ASK))
        yield* same("conflict", conflict._tag, "ObjectConflict")
        yield* sameByte("nothing was overwritten", yield* stored("zero.txt"), new Uint8Array())

        const again = new Uint8Array(new TextEncoder().encode("again"))
        const skipped = yield* Effect.flip(upload("small ไทย.txt", again, ConflictPolicy.SKIP))
        yield* same("skip", "message" in skipped && skipped.message, "the upload was skipped")
        yield* sameByte("skip keeps the object", yield* stored("small ไทย.txt"), small)
        const both = yield* upload("small ไทย.txt", again, ConflictPolicy.KEEP_BOTH)
        yield* same("keep both", both.name, "small ไทย (2).txt")
        yield* sameByte("keep both keeps the object", yield* stored("small ไทย.txt"), small)
        yield* sameByte("keep both adds one", yield* stored("small ไทย (2).txt"), again)
        // Replace names the question that the user was asked.
        const asked = yield* Effect.flip(upload("small ไทย (2).txt", new Uint8Array(small), ConflictPolicy.ASK))
        const seen = asked._tag === "ObjectConflict" ? asked.question : undefined
        if (!seen) return yield* fail("the conflict asks nothing")
        const other = QuestionId.make(crypto.randomUUID())
        const late = upload("small ไทย (2).txt", new Uint8Array(small), ConflictPolicy.REPLACE, other)
        yield* same("an answer to another question", (yield* Effect.flip(late))._tag, "ObjectConflict")
        yield* sameByte("nothing was replaced", yield* stored("small ไทย (2).txt"), again)
        yield* upload("small ไทย (2).txt", new Uint8Array(small), ConflictPolicy.REPLACE, seen.questionId)
        yield* sameByte("replace", yield* stored("small ไทย (2).txt"), small)
        const twice = upload("small ไทย (2).txt", again, ConflictPolicy.REPLACE, seen.questionId)
        yield* same("the same answer twice", (yield* Effect.flip(twice))._tag, "ObjectConflict")
        yield* sameByte("replaced once", yield* stored("small ไทย (2).txt"), small)
        yield* app.work(
          JobRequest.cases.Delete.make({ source: pick(remoteId, photo, keyOf(`${base}small ไทย (2).txt`)) })
        )

        yield* app.work(
          JobRequest.cases.Rename.make({
            source: { ...here(), key: keyOf(`${base}big.bin`) },
            name: EntryName.make("ใหญ่.bin")
          })
        )
        yield* sameByte("renamed", yield* stored("ใหญ่.bin"), big)
        yield* app.work(JobRequest.cases.Delete.make({ source: pick(remoteId, photo, keyOf(`${base}zero.txt`)) }))
        yield* same("left", yield* origin.list("photo", base), [`${base}small ไทย.txt`, `${base}ใหญ่.bin`].toSorted())
      })
    )
    const stop = check(
      `${name}: cancels a folder copy and keeps the source`,
      Effect.gen(function* () {
        const target = { remoteId, bucket: photo, prefix: prefixOf(`smoke-${run}/cancel/`) }
        const { jobId } = yield* app.start(
          JobRequest.cases.Copy.make({ source: pick(remoteId, many, keyOf("folder/")), target })
        )
        yield* UntilJob(app.rpc.JobWatch({ jobId }), "copying", ({ doneCount }) => doneCount > 0)
        yield* app.rpc.JobCancel({ jobId })
        const job = yield* app.settled(jobId)
        yield* same("state", job.state, JobState.CANCELED)
        yield* holds(`stopped early, after ${job.doneCount}`, job.doneCount < 5_000)
        yield* same("source", (yield* origin.get("many", "folder/item-05000.txt")).status, 200)
      })
    )
    return [listing, group, bound, download, change, stop]
  }

  const garageOrigin = MakeOrigin(garage)
  const versityOrigin = MakeOrigin(versity)

  const cross = (app: Connected, from: readonly [RemoteId, Origin], to: readonly [RemoteId, Origin], label: string) =>
    check(
      `moves a folder ${label}`,
      Effect.gen(function* () {
        const source = `move-${run}/`
        // Versity keeps objects as files, so it reads `//` as one slash.
        const sample = Sample.file.filter(({ key }) => !key.includes("//"))
        yield* Effect.forEach(
          sample,
          ({ body, header, key }) => from[1].put("archive", EncodeKey(`${source}${key}`), body, header),
          {
            concurrency: 4,
            discard: true
          }
        )
        yield* app.work(
          JobRequest.cases.Move.make({
            source: pick(from[0], archive, keyOf(source)),
            target: { remoteId: to[0], bucket: photo, prefix: prefixOf(`smoke-${run}/${label}/`) }
          })
        )
        yield* same("source is gone", yield* from[1].list("archive", source), [])
        yield* Effect.forEach(
          sample,
          ({ body, header, key }) =>
            Effect.gen(function* () {
              const moved = yield* to[1].get("photo", EncodeKey(`smoke-${run}/${label}/${source}${key}`))
              yield* sameByte(key, moved.body, body)
              for (const [name, value] of Object.entries(header))
                yield* same(`${key} ${name}`, moved.header.get(name), value)
            }),
          { concurrency: 4, discard: true }
        )
      })
    )

  /** Whatever a provider ignores, Find3r's own looks right before each write and delete must catch. */
  const guards = (
    name: string,
    app: Connected,
    remoteId: RemoteId,
    origin: Origin,
    other: RemoteId,
    enforced: boolean
  ) => {
    // The app runs jobs on the same names of equal buckets one after another, also on two servers. With one folder for
    // both, a move here would wait for the whole move of the other check.
    const base = `guard-${run}-${name}/`
    const target = (remote: RemoteId, folder: string) => ({
      remoteId: remote,
      bucket: photo,
      prefix: prefixOf(`${base}${folder}/`)
    })
    const read = (bucket: string, key: string) =>
      Effect.map(origin.get(bucket, `${base}${key}`), ({ body, status }) =>
        status === 200 ? new TextDecoder().decode(body) : status
      )
    const write = (bucket: string, key: string, body: string) => origin.put(bucket, `${base}${key}`, body)
    return check(
      `${name}: never overwrites or deletes what changed after the plan`,
      Effect.gen(function* () {
        yield* write("archive", "raw", "first")
        const raw = yield* origin.putIfAbsent("archive", `${base}raw`, "second")
        yield* same("the provider itself refuses if-none-match", raw.status === 412, enforced)
        const guard = yield* app.rpc.RemoteProbe({ remoteId, bucket: archive })
        const state = enforced ? GuardState.PROVEN : GuardState.UNSUPPORTED
        yield* same("probed", [guard.putIfNoneMatch, guard.deleteIfMatch], [state, state])
        yield* app.rpc.RemoteProbe({ remoteId, bucket: photo })
        yield* same("the probe leaves nothing", yield* origin.list("archive", ".find3r-probe-"), [])

        yield* Effect.all(
          [
            // Something else appears at the destination.
            Effect.gen(function* () {
              yield* write("archive", "appear/a.txt", "ours")
              for (const from of [remoteId, other]) {
                const place = from === remoteId ? "same" : "cross"
                if (from === other) {
                  const seed = JobRequest.cases.Copy.make({
                    source: pick(remoteId, archive, keyOf(`${base}appear/a.txt`)),
                    target: { ...target(other, "seed"), bucket: archive }
                  })
                  yield* app.work(seed)
                }
                const key = from === remoteId ? `${base}appear/a.txt` : `${base}seed/a.txt`
                const job = yield* app.plan(
                  JobRequest.cases.Copy.make({
                    source: pick(from, archive, keyOf(key)),
                    target: target(remoteId, place)
                  })
                )
                yield* same("race notice", job.plan.notice.includes(JobNotice.RACE), from === remoteId || !enforced)
                yield* write("photo", `${place}/a.txt`, "theirs")
                yield* job.begin
                const waiting = yield* app.rpc.JobWatch({ jobId: job.jobId }).pipe(
                  Stream.filter(({ conflict }) => conflict !== null),
                  Stream.runHead,
                  Effect.flatMap(Effect.fromOption)
                )
                yield* same("asks", waiting.state, JobState.WAITING)
                yield* same("kept", yield* read("photo", `${place}/a.txt`), "theirs")
                if (!waiting.conflict) return yield* fail("the job asks nothing")
                const { questionId } = waiting.conflict
                const wrong = { questionId: QuestionId.make(crypto.randomUUID()), choice: ConflictChoice.REPLACE }
                const refused = app.rpc.JobResolve({ jobId: job.jobId, resolution: { ...wrong, everyItem: true } })
                yield* same("an answer to another question", (yield* Effect.flip(refused))._tag, "JobRejected")
                const resolution = { questionId, choice: ConflictChoice.SKIP, everyItem: false }
                yield* app.rpc.JobResolve({ jobId: job.jobId, resolution })
                yield* app.settled(job.jobId)
                yield* same("still kept", yield* read("photo", `${place}/a.txt`), "theirs")
              }
            }),
            // The object changes before a delete and before a move.
            Effect.gen(function* () {
              for (const kind of ["delete", "move"] as const) {
                yield* write("archive", `${kind}/a.txt`, "old")
                const source = pick(remoteId, archive, keyOf(`${base}${kind}/a.txt`))
                const job = yield* app.plan(
                  kind === "delete"
                    ? JobRequest.cases.Delete.make({ source })
                    : JobRequest.cases.Move.make({ source, target: target(other, kind) })
                )
                yield* write("archive", `${kind}/a.txt`, "new")
                yield* job.begin
                const done = yield* app.settled(job.jobId)
                yield* same(kind, [done.state, done.failedCount], [JobState.FAILED, 1])
                yield* same(`${kind} kept the change`, yield* read("archive", `${kind}/a.txt`), "new")
              }
            }),
            // A source changes while its move is under way, after it was copied.
            Effect.gen(function* () {
              yield* write("archive", "during/a.txt", "old")
              yield* Effect.forEach(
                Array.from({ length: 400 }, (_, index) => index),
                (index) => write("archive", `during/b/${index}.txt`, `${index}`),
                { concurrency: 24, discard: true }
              )
              const to = other === garageId ? garageOrigin : versityOrigin
              const { jobId } = yield* app.start(
                JobRequest.cases.Move.make({
                  source: pick(remoteId, archive, keyOf(`${base}during/`)),
                  target: target(other, name)
                })
              )
              yield* UntilCopied(
                app.rpc.JobWatch({ jobId }),
                Effect.map(to.head("photo", `${base}${name}/during/a.txt`), ({ status }) => status === 200),
                "40 seconds"
              )
              yield* Effect.sleep("60 millis")
              yield* write("archive", "during/a.txt", "new")
              const job = yield* app.settled(jobId)
              yield* same("moved", [job.phase, job.keptCount, job.doneCount], [JobPhase.DELETE, 1, 400])
              yield* same("the change stayed", yield* read("archive", "during/a.txt"), "new")
              yield* same("only it stayed", yield* origin.list("archive", `${base}during/`), [`${base}during/a.txt`])
              const { item } = yield* app.rpc.JobReport({ jobId, offset: 0 })
              yield* same(
                "report",
                item.map(({ outcome }) => outcome),
                [ItemOutcome.SOURCE_KEPT]
              )
            })
          ],
          { concurrency: "unbounded", discard: true }
        )
      })
    )
  }

  const stopMove = (app: Connected, from: RemoteId, origin: Origin, to: RemoteId, label: string) =>
    check(
      `cancels a move ${label} and keeps every source`,
      Effect.gen(function* () {
        const source = `stop-${run}/`
        const name = Array.from({ length: 600 }, (_, index) => `${source}${String(index).padStart(4, "0")}.txt`)
        yield* Effect.forEach(name, (key) => origin.put("archive", key, key), { concurrency: 24, discard: true })
        const target = { remoteId: to, bucket: photo, prefix: prefixOf(`smoke-${run}/${label}-stop/`) }
        const { jobId } = yield* app.start(
          JobRequest.cases.Move.make({ source: pick(from, archive, keyOf(source)), target })
        )
        yield* UntilJob(app.rpc.JobWatch({ jobId }), "copying", ({ doneCount }) => doneCount > 0)
        yield* app.rpc.JobCancel({ jobId })
        const job = yield* app.settled(jobId)
        yield* same("state", [job.state, job.phase], [JobState.CANCELED, JobPhase.TRANSFER])
        yield* holds(`stopped midway, after ${job.doneCount}`, job.doneCount > 0 && job.doneCount < name.length)
        yield* same("sources", yield* origin.list("archive", source), name)
      })
    )

  // ---- Run ----------------------------------------------------------------------------------------------------

  yield* up
  const early = yield* Effect.forkChild(access)
  yield* Effect.scoped(
    Effect.gen(function* () {
      const app = yield* connect
      const saved = yield* check(
        "remotes: connects, saves and never returns a secret",
        Effect.gen(function* () {
          for (const draft of [garageDraft, versityDraft]) {
            const { id: remoteId } = yield* app.rpc.RemoteConnect(draft)
            yield* same(`${draft.setting.name} buckets`, (yield* app.rpc.BucketList({ remoteId })).bucket.length, 4)
          }
          const moved = { setting: { ...garageDraft.setting, endpoint: versityDraft.setting.endpoint } }
          const refused = yield* Effect.flip(app.rpc.RemoteSave(moved))
          yield* same(
            "a new endpoint needs the secret",
            [refused._tag, "reason" in refused && refused.reason],
            ["RemoteInvalid", "secret-required"]
          )
          const list = yield* app.rpc.RemoteList()
          yield* same(
            "list",
            list.map((remote) => remote.state === "ready" && remote.hasSecret),
            [true, true]
          )
        })
      )
      yield* check(
        "remotes: a wrong secret is named as such",
        Effect.gen(function* () {
          for (const [draft, from] of [
            [garageDraft, garage],
            [versityDraft, versity]
          ] as const) {
            const { id, name, provider } = draft.setting
            const wrong = yield* draftOf(id, name, provider, draft.setting.endpoint, {
              ...from,
              secretAccessKey: "0".repeat(64)
            })
            const error = yield* Effect.flip(app.rpc.RemoteConnect(wrong))
            yield* same(name, "reason" in error && error.reason, ProviderReason.INVALID_CREDENTIAL)
          }
        })
      )
      if (saved._tag === "Failure") return
      yield* Effect.all(
        [
          ...eachRemote("garage", garageId, garageOrigin, app),
          ...eachRemote("versity", versityId, versityOrigin, app),
          cross(app, [garageId, garageOrigin], [versityId, versityOrigin], "garage-to-versity"),
          cross(app, [versityId, versityOrigin], [garageId, garageOrigin], "versity-to-garage"),
          stopMove(app, garageId, garageOrigin, versityId, "garage-to-versity"),
          stopMove(app, versityId, versityOrigin, garageId, "versity-to-garage"),
          guards("garage", app, garageId, garageOrigin, versityId, false),
          guards("versity", app, versityId, versityOrigin, garageId, true)
        ],
        { concurrency: "unbounded", discard: true }
      )
    })
  ).pipe(Effect.catchCause((cause) => check("connects a client", Effect.failCause(cause))))
  yield* Effect.exit(Fiber.join(early))

  const interrupted = Effect.fnUntraced(function* (app: Connected, jobId: JobId) {
    const found = (yield* app.rpc.JobList()).find((job) => job.jobId === jobId)
    if (!found) return yield* fail("the job is gone")
    yield* same("interrupted", found.state, JobState.INTERRUPTED)
    yield* holds("resume is offered", found.action.includes(JobAction.RESUME))
    return found
  })
  const total = 5_000
  const base = `restart-${run}/`
  const big = keyOf(`${base}big.bin`)
  const stage = MakeStage()
  const restart = Effect.gen(function* () {
    yield* same("kill", (yield* docker("kill", setting.container)).code, 0)
    yield* same("start", (yield* docker("start", setting.container)).code, 0)
    yield* up
  }).pipe((work) => stage.during("the restart of the container", work))
  yield* check(
    "restart: SIGKILL in both phases of a 5,000-object move, then Resume completes it",
    Effect.gen(function* () {
      const count = (app: Connected, location: Location) =>
        Effect.gen(function* () {
          const { listingId } = yield* app.open(location)
          let last = "nothing heard"
          const complete = app.rpc.ListingWatch({ listingId }).pipe(
            Stream.tap(({ phase, rowCount }) => Effect.sync(() => void (last = `${phase}, ${rowCount} rows`))),
            Stream.takeUntil(({ phase }) => phase === ListingPhase.COMPLETE || phase === ListingPhase.FAILED),
            Stream.runLast,
            Effect.flatMap(Effect.fromOption),
            Effect.map(({ rowCount }) => rowCount)
          )
          return yield* stage.during(() => `listing ${location.prefix}: ${last}`, complete)
        })
      const target = { remoteId: versityId, bucket: archive, prefix: prefixOf(`${base}moved/`) }
      const { copy, move } = yield* Effect.scoped(
        Effect.gen(function* () {
          const app = yield* connect
          yield* Effect.all(
            [
              app.work(
                JobRequest.cases.Copy.make({
                  source: pick(garageId, many, keyOf("folder/")),
                  target: { remoteId: garageId, bucket: archive, prefix: prefixOf(base) }
                }),
                stage
              ),
              AskTwice(
                "The upload of big.bin to Garage",
                garageOrigin.put("photo", big, Pattern(384 * 1024 * 1024, 3)),
                "45 seconds",
                say
              )
            ],
            { concurrency: 2 }
          )
          const job = yield* app.start(
            JobRequest.cases.Move.make({ source: pick(garageId, archive, keyOf(`${base}folder/`)), target })
          )
          yield* same("planned", job.plan.count, total)
          const moving = app.rpc.JobWatch({ jobId: job.jobId })
          yield* UntilJob(moving, "moving", ({ doneCount }) => doneCount >= 20, stage)
          const large = yield* app.start(
            JobRequest.cases.Copy.make({
              source: pick(garageId, photo, big),
              target: { remoteId: versityId, bucket: photo, prefix: prefixOf(`${base}large/`) }
            })
          )
          yield* versityOrigin.unfinished("photo", base).pipe(
            Effect.filterOrFail(
              ({ length }) => length > 0,
              () => new SmokeError({ message: "the multipart upload has not begun" })
            ),
            Effect.retry(Schedule.max([Schedule.spaced("5 millis"), Schedule.recurs(1_000)]))
          )
          yield* restart
          return { move: job.jobId, copy: large.jobId }
        })
      )
      yield* Effect.scoped(
        Effect.gen(function* () {
          const app = yield* connect
          const found = yield* interrupted(app, move)
          yield* same("phase", found.phase, JobPhase.TRANSFER)
          yield* holds(`stopped midway, at ${found.doneCount}`, found.doneCount >= 20 && found.doneCount < total)
          yield* same(
            "no source is gone",
            yield* count(app, { remoteId: garageId, bucket: archive, prefix: prefixOf(`${base}folder/`) }),
            total
          )
          yield* interrupted(app, copy)
          yield* same("parts are left", (yield* versityOrigin.unfinished("photo", base)).length, 1)
          yield* app.rpc.JobDismiss({ jobId: copy })
          yield* same("dismiss aborts them", yield* versityOrigin.unfinished("photo", base), [])
          yield* same("no half object", yield* versityOrigin.list("photo", base), [])

          yield* app.rpc.JobResume({ jobId: move })
          yield* UntilJob(
            app.rpc.JobWatch({ jobId: move }),
            "deleting",
            ({ phase }) => phase === JobPhase.DELETE,
            stage
          )
          yield* restart
        })
      )
      yield* Effect.scoped(
        Effect.gen(function* () {
          const app = yield* connect
          yield* same("phase", (yield* interrupted(app, move)).phase, JobPhase.DELETE)
          const left = (yield* garageOrigin.list("archive", `${base}folder/`)).length
          yield* holds("some sources were left to delete", left > 0)
          yield* app.rpc.JobResume({ jobId: move })
          const job = yield* app.settled(move, stage)
          yield* same(
            "resumed",
            [job.state, job.doneCount, job.failedCount, job.keptCount],
            [JobState.SUCCEEDED, total, 0, 0]
          )
          yield* same("sources", yield* garageOrigin.list("archive", `${base}folder/`), [])
          const moved = { ...target, prefix: prefixOf(`${base}moved/folder/`) }
          yield* same("copies", yield* count(app, moved), total)
          for (const name of ["item-00001.txt", "item-02500.txt", "item-05000.txt"]) {
            const [copied, original] = yield* Effect.all([
              versityOrigin.get("archive", `${base}moved/folder/${name}`),
              garageOrigin.get("many", `folder/${name}`)
            ])
            yield* sameByte(name, copied.body, original.body)
          }
          yield* app.rpc.JobDismiss({ jobId: move })
        })
      )
    }),
    "4 minutes",
    stage
  )

  yield* check(
    "access: limits repeated wrong passwords",
    Effect.gen(function* () {
      const status = yield* Effect.forEach(Array.from({ length: SessionLimit.LOGIN_ATTEMPT + 1 }), () =>
        Effect.map(login("wrong"), (response) => response.status)
      )
      yield* same("attempts", status.at(-1), 429)
    })
  )

  yield* check(
    "secrets: absent from replies, logs and the data directory",
    Effect.gen(function* () {
      const [log, data, mode] = yield* Effect.all(
        [
          docker("logs", setting.container),
          docker("cp", `${setting.container}:/data`, "-"),
          docker("exec", setting.container, "find", "/data", "-type", "f", "!", "-perm", "600")
        ],
        { concurrency: 3 }
      )
      yield* holds("the data directory was read", data.code === 0 && data.out.length > 1_024)
      yield* same("files only their owner can read", new TextDecoder().decode(mode.out), "")
      const place = {
        reply: Buffer.from(heard.join("\n")),
        log: Buffer.concat([log.out, log.error]),
        "data directory": Buffer.from(data.out)
      }
      // The remote's id is no secret. Finding it proves that the right places were searched.
      yield* holds("replies were searched", place.reply.includes(garageId))
      yield* holds("stored remotes were searched", place["data directory"].includes(garageId))
      const secret = [garage, versity].flatMap(({ accessKeyId, secretAccessKey }) => [accessKeyId, secretAccessKey])
      for (const [where, content] of Object.entries(place)) {
        for (const value of [...secret, setting.password]) {
          for (const form of [value, Buffer.from(value).toString("base64").replace(/=+$/, "").slice(0, -1)]) {
            yield* holds(`${value.slice(0, 6)}... found in the ${where}`, !content.includes(form))
          }
        }
      }
    })
  )
  yield* check(
    "stop: ends within Docker's grace period",
    Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis
      yield* docker("stop", setting.container)
      yield* holds("stopped in time", (yield* Clock.currentTimeMillis) - start < 8_000)
    })
  )

  yield* Effect.promise(() => Bun.write(setting.evidence, `${JSON.stringify({ run, step }, null, 2)}\n`))
  const failed = step.filter(({ ok }) => !ok).length
  yield* Effect.sync(() =>
    console.log(`${step.length - failed} passed, ${failed} failed. Evidence: ${setting.evidence}`)
  )
  if (failed > 0) return yield* fail(`${failed} checks failed`)
})

BunRuntime.runMain(Smoke, { disableErrorReporting: true })
