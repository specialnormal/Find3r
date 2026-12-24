import { appendFileSync } from "node:fs"
import { stat } from "node:fs/promises"

import { BunCrypto, BunRuntime } from "@effect/platform-bun"
import {
  Cause,
  Clock,
  Config,
  DateTime,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Redacted,
  Stream,
  type Duration
} from "effect"

import { S3, S3Layer, type S3Error } from "@/server/adapter/s3.adapter"
import { S3HttpLayer } from "@/server/adapter/s3.bun.adapter"
import { KeyIdentity, type Connection } from "@/server/entity/connection.entity"
import type { ObjectHeader, UploadAddress } from "@/server/entity/object.entity"
import { CacheMemoryRepositoryLayer } from "@/server/repository/cache.memory.repository"
import { JobMemoryFrom } from "@/server/repository/job.memory.repository"
import { Expectation, ObjectLayer, ObjectRepository } from "@/server/repository/object.repository"
import { PathAbsentLayer } from "@/server/repository/path.repository"
import { RemoteMemoryFrom } from "@/server/repository/remote.memory.repository"
import { JobUsecaseLayer } from "@/server/usecase/job.usecase"
import { ListingUsecase, ListingUsecaseLayer } from "@/server/usecase/listing.usecase"
import { RemoteUsecase, RemoteUsecaseLayer } from "@/server/usecase/remote.usecase"
import { ProviderReason } from "@/shared/config/error.config"
import { GroupField, SortField, SortOrder } from "@/shared/config/listing.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { TransferLimit } from "@/shared/config/transfer.config"
import { JobId, JobRequest } from "@/shared/dto/job.dto"
import { CompareKey, DisplayKey, EncodeKey, EntryName, FolderPrefix, KeyPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { ListingTarget } from "@/shared/dto/listing.dto"
import { Selection } from "@/shared/dto/object.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { Fence, FenceFrom } from "./fence"
import {
  ConditionAnswer,
  Describe,
  Difference,
  GuardProblem,
  GuardTable,
  IsSilent,
  LiveError,
  OtherRegion,
  ReadSetting,
  RequireNoVersion,
  Scrub,
  SecretOf,
  Summary,
  Unanswered,
  type GuardLine,
  type LiveFailure,
  type LiveSetting
} from "./live"
import { MakeOrigin } from "./origin.bun"
import { PerformJob, RunThen } from "./run"
import { Pattern, Sample } from "./sample.bun"

/**
 * Runs the app's own adapter, repositories and usecases against real accounts. `deploy/live.sh` describes the files.
 * Everything happens below one random prefix: the app's part goes through `FenceFrom`, and the second client, which
 * checks what the app did, gets its keys from `wire` alone. Nothing is saved, and every line is scrubbed.
 */

const Setting = Config.all({
  aws: Config.option(Config.String("FIND3R_LIVE_AWS")),
  r2: Config.option(Config.String("FIND3R_LIVE_R2")),
  evidence: Config.String("LIVE_EVIDENCE")
})

/** From the secure random source, so nobody else can know it. `safe` stops when something is there already. */
const prefix = FolderPrefix.make(`find3r-live-${crypto.randomUUID()}/`)
const falseEtag = `"${"0".repeat(32)}"`
const mebibyte = 1024 * 1024
const keyOf = (text: string) => ObjectKey.make(EncodeKey(text))
const nothing = { metadata: {} }

const fail = (message: string) => Effect.fail(new LiveError({ message }))
const same = (what: string, actual: unknown, expected: unknown) =>
  Bun.deepEquals(actual, expected, true)
    ? Effect.void
    : fail(`${what}: expected ${Bun.inspect(expected)}, got ${Bun.inspect(actual)}`.slice(0, 900))
const sameList = (what: string, actual: ReadonlyArray<string>, expected: ReadonlyArray<string>) => {
  const difference = Difference(actual, expected)
  return difference === undefined ? Effect.void : fail(`${what}: ${difference}`)
}
const sha256 = (byte: Uint8Array) => new Bun.CryptoHasher("sha256").update(byte).digest("hex")

const readFile = Effect.fnUntraced(function* (variable: string, provider: Provider, path: string) {
  const unreadable = () => new LiveError({ message: `The file named by ${variable} cannot be read.` })
  const { mode, size } = yield* Effect.tryPromise({ try: () => stat(path), catch: unreadable })
  if ((mode & 0o077) !== 0) return yield* fail(`Others may read the file named by ${variable}. Run chmod 600 on it.`)
  if (size > 64 * 1024) return yield* fail(`The file named by ${variable} is too long.`)
  const text = yield* Effect.tryPromise({ try: () => Bun.file(path).text(), catch: unreadable })
  return yield* Effect.mapError(
    ReadSetting(provider, text),
    ({ message }) => new LiveError({ message: `${variable}: ${message}` })
  )
})

const makeSide = (name: string, provider: Provider, setting: LiveSetting) => {
  const { access_key_id, bucket, region, secret_access_key, session_token } = setting
  const endpoint = setting.endpoint.replace(/\/+$/, "")
  const credential = {
    accessKeyId: access_key_id,
    secretAccessKey: secret_access_key,
    ...(session_token ? { sessionToken: session_token } : {})
  }
  const variant = (addressing: Addressing) => ({
    setting: { id: RemoteId.make(crypto.randomUUID()), name, provider, endpoint, region, addressing, bucket: [bucket] },
    credential
  })
  const [path, virtual] = [variant(Addressing.PATH), variant(Addressing.VIRTUAL_HOST)]
  const toConnection = ({ setting: { addressing, id } }: typeof path): Connection => ({
    remoteId: id,
    provider,
    endpoint,
    region,
    addressing,
    credential
  })
  return {
    name,
    bucket,
    path,
    virtual,
    connection: toConnection(path),
    hosted: toConnection(virtual),
    elsewhere: OtherRegion(endpoint, region),
    origin: MakeOrigin({
      endpoint,
      region,
      accessKeyId: Redacted.value(access_key_id),
      secretAccessKey: Redacted.value(secret_access_key),
      ...(session_token ? { sessionToken: Redacted.value(session_token) } : {})
    })
  }
}
type Side = ReturnType<typeof makeSide>

/** A key as the second client sends it. */
const wire = (key: ObjectKey) => `${prefix}${key}`

const Live = Effect.gen(function* () {
  const path = yield* Setting
  const read = (variable: string, name: string, provider: Provider, file: Option.Option<string>) =>
    Effect.map(
      Effect.forEach(Option.toArray(file), (one) => readFile(variable, provider, one)),
      (found) => found.map((setting) => ({ setting, side: makeSide(name, provider, setting) }))
    )
  const given = [
    ...(yield* read("FIND3R_LIVE_AWS", "aws", Provider.AWS, path.aws)),
    ...(yield* read("FIND3R_LIVE_R2", "r2", Provider.CLOUDFLARE_R2, path.r2))
  ]
  const side = given.map((one) => one.side)
  const [first, second] = side
  if (!first) return yield* fail("Set FIND3R_LIVE_AWS, FIND3R_LIVE_R2 or both to the path of a file.")
  if (first.connection.endpoint === second?.connection.endpoint) return yield* fail("Both files name one endpoint.")

  const scrub = Scrub(given.flatMap(({ setting }) => SecretOf(setting)))
  const say = (text: string) =>
    Effect.sync(() => {
      const safe = scrub(text)
      console.log(safe)
      appendFileSync(path.evidence, `${safe}\n`)
    })
  const failure: LiveFailure[] = []
  /** Records a failure and lets the other checks go on. Answers whether this one passed. */
  const check = <A, E, R>(
    at: string,
    name: string,
    work: Effect.Effect<A, E, R>,
    limit: Duration.Input = "2 minutes"
  ) =>
    Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis
      const exit = yield* Effect.exit(Effect.timeout(work, limit))
      const took = `${String((yield* Clock.currentTimeMillis) - start).padStart(6)} ms`
      const ok = Exit.isSuccess(exit)
      const note = ok && typeof exit.value === "string" ? `: ${exit.value}` : ""
      yield* say(`${ok ? "ok  " : "FAIL"} ${took}  ${at.padEnd(5)}  ${name}${note}`)
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause)
        failure.push({ name: `${at} ${name}`, silent: IsSilent(error) })
        yield* say(`       ${Describe(error).slice(0, 900)}`)
      }
      return ok
    })

  /** What the clean-up needs. It outlives the services below it. */
  const base = FenceFrom({
    prefix,
    bucket: new Map(
      side.flatMap(({ bucket, connection, elsewhere }) =>
        [connection.endpoint, ...(elsewhere ? [elsewhere] : [])].map((endpoint) => [endpoint, bucket] as const)
      )
    ),
    listUpload: ({ endpoint }, bucket, below) =>
      side.find(({ connection }) => connection.endpoint === endpoint)?.origin.openUpload(bucket, below) ??
      fail("Only the two given servers can list uploads."),
    settle: "5 seconds"
  }).pipe(
    Layer.provide(S3Layer),
    Layer.provide(S3HttpLayer),
    Layer.provideMerge(Layer.mergeAll(BunCrypto.layer, DateTime.layerCurrentZoneLocal))
  )
  /** The app. Its workers write, so it ends before the clean-up begins. */
  const service = Layer.mergeAll(JobUsecaseLayer, RemoteUsecaseLayer).pipe(
    Layer.provideMerge(ListingUsecaseLayer),
    Layer.provideMerge(
      Layer.mergeAll(
        CacheMemoryRepositoryLayer,
        RemoteMemoryFrom({ remote: side.flatMap((one) => [one.path, one.virtual]) }),
        JobMemoryFrom(new Map()),
        PathAbsentLayer,
        ObjectLayer
      )
    )
  )

  yield* say(`Everything stays below ${prefix}`)
  /** The sides on which something may have been written. */
  const used: Side[] = []
  /** The sides that passed every check before the others: login, no versions and the first object. */
  const ready = new Set<Side>()
  /** Runs after a failure and after Ctrl+C too. A list that cannot be read is a failure, since it proves nothing. */
  const clean = Effect.fnUntraced(
    function* ({ bucket, connection, origin }: Side) {
      yield* same("the fence finds", yield* Effect.flatMap(Fence, (fence) => fence.sweep(connection)), [])
      yield* same("objects for the second client", yield* origin.list(bucket, prefix), [])
      yield* same("uploads for the second client", yield* origin.unfinished(bucket, prefix), [])
      return "no object and no open upload left"
    },
    // Something may be left, so this always counts as failed, even when the provider was only silent.
    Effect.mapError((error) => new LiveError({ message: Describe(error) }))
  )

  const work = Effect.gen(function* () {
    const s3 = yield* S3
    const fence = yield* Fence
    const object = yield* ObjectRepository
    const remote = yield* RemoteUsecase
    const listing = yield* ListingUsecase

    const put = ({ bucket, connection }: Side, key: ObjectKey, byte: Uint8Array, header: ObjectHeader = nothing) =>
      s3.putObject(connection, { bucket, key, byte, header })
    /** Writes with the second client. */
    const plant = ({ bucket, connection, origin }: Side, key: ObjectKey, byte: Uint8Array<ArrayBuffer>) =>
      fence.write(connection, key, origin.put(bucket, wire(key), byte))
    const readAll = (connection: Connection, { bucket }: Side, key: ObjectKey) =>
      Effect.scoped(
        Effect.flatMap(s3.getObject(connection, { bucket, key }), ({ body }) =>
          Effect.map(Stream.runCollect(body), (chunk) => Buffer.concat(chunk))
        )
      )
    const listAll = ({ bucket, connection }: Side, folder: string, limit: number) =>
      Stream.paginate(undefined, (cursor: string | undefined) =>
        s3
          .listObject(connection, {
            bucket,
            prefix: KeyPrefix.make(folder),
            delimiter: false,
            limit,
            ...(cursor === undefined ? {} : { cursor })
          })
          .pipe(Effect.map((page) => [page.object.map(({ key }) => key), page.cursor] as const))
      ).pipe(Stream.runCollect)

    const perform = (request: JobRequest) => PerformJob(JobId.make(crypto.randomUUID()), request)
    const pick = ({ bucket, connection }: Side, ...key: ReadonlyArray<ObjectKey>) => ({
      remoteId: connection.remoteId,
      bucket,
      selection: Selection.cases.Pick.make({ key })
    })
    const place = ({ bucket, connection }: Side, folder: string) => ({
      remoteId: connection.remoteId,
      bucket,
      prefix: FolderPrefix.make(folder)
    })

    /** Asks everything that must be certain before the first write. */
    const safe = Effect.fnUntraced(function* (at: Side) {
      yield* RequireNoVersion(at.path.setting.provider, yield* at.origin.versioned(at.bucket))
      const found = yield* fence.open(at.connection)
      yield* same("already below the new prefix", found, [])
      used.push(at)
    })

    /** A second look at versions, in case the provider's answer was wrong. */
    const single = Effect.fnUntraced(function* (at: Side) {
      const key = keyOf("first.txt")
      yield* plant(at, key, Buffer.from("first"))
      const versionId = (yield* at.origin.head(at.bucket, wire(key))).header.get("x-amz-version-id")
      if (versionId === null || versionId === "null") return
      yield* at.origin.removeVersion(at.bucket, wire(key), versionId)
      return yield* fail("The bucket keeps old versions although the provider denied it. Use one without versioning.")
    })

    const login = Effect.fnUntraced(function* ({ path: draft }: Side) {
      const { region, warning } = yield* remote.test(draft)
      const wrong = { ...draft.credential, secretAccessKey: Redacted.make("0".repeat(40)) }
      const { _tag, ...error } = yield* Effect.flip(remote.test({ ...draft, credential: wrong }))
      const reason = "reason" in error ? error.reason : _tag
      if (reason !== ProviderReason.INVALID_CREDENTIAL && reason !== ProviderReason.ACCESS_DENIED) {
        return yield* fail(`a wrong secret answers ${reason}`)
      }
      return `region ${region ?? "as given"}, warnings ${warning.length}, a wrong secret is ${reason}`
    })

    const region = Effect.fnUntraced(function* ({ bucket, connection, elsewhere }: Side) {
      const page = { bucket, prefix: KeyPrefix.make(""), delimiter: true, limit: 10 }
      const attempt = Effect.fnUntraced(function* (change: Partial<Connection>) {
        const wrong = { ...connection, ...change, remoteId: RemoteId.make(crypto.randomUUID()) }
        const found = yield* Effect.result(Effect.andThen(s3.listObject(wrong, page), s3.headBucket(wrong, bucket)))
        if (found._tag === "Success") return `works, and says ${found.success.region}`
        if (found.failure.reason === ProviderReason.WRONG_REGION) return "is refused as the wrong region"
        return yield* found.failure
      })
      const other = connection.region === "us-east-1" ? "eu-west-1" : "us-east-1"
      const signed = `a wrong region ${yield* attempt({ region: other })}`
      return elsewhere === undefined
        ? signed
        : `${signed}; a host of another region ${yield* attempt({ region: other, endpoint: elsewhere })}`
    })

    const addressing = Effect.fnUntraced(function* (at: Side) {
      const { bucket, hosted, origin } = at
      const key = keyOf("address/สวัสดี a+b.txt")
      const target = { bucket, key: keyOf("address/copy.txt") }
      const written = yield* Effect.result(
        s3.putObject(hosted, { bucket, key, byte: Buffer.from("hosted"), header: nothing })
      )
      if (written._tag === "Failure") {
        if (written.failure.reason !== ProviderReason.UNREACHABLE) return yield* written.failure
        return "path style only, since the bucket's own host name does not answer"
      }
      yield* s3.copyObject(hosted, { source: { bucket, key }, target })
      yield* same("read by path", (yield* readAll(at.connection, at, target.key)).toString(), "hosted")
      yield* same("read by host", (yield* readAll(hosted, at, key)).toString(), "hosted")
      const { body } = yield* origin.get(bucket, wire(key))
      yield* same("read by the second client", Buffer.from(body).toString(), "hosted")
      const listed = yield* s3.listObject(hosted, {
        bucket,
        prefix: KeyPrefix.make("address/"),
        delimiter: false,
        limit: 9
      })
      yield* same("listed by host", listed.object.length, 2)
      return new URL(at.connection.endpoint).hostname.match(/^[\d.]+$/)
        ? "path style only, for an address"
        : "both styles"
    })

    const oddKey = [
      ...Sample.file
        .map(({ key }) => key)
        .filter((key) => /^(odd|trip|marker|document)\//.test(key) && !key.includes("//")),
      "odd/back\\slash.txt",
      "odd/all ~!@$&*()_=[]{}|^`;:',.txt",
      "odd/%2F.txt",
      "odd/น้ำ/กำลัง ำ.txt",
      "odd/plus+plus/a b/"
    ]
    const oddName = Effect.fnUntraced(function* (at: Side) {
      const { bucket, connection, origin } = at
      const identity = KeyIdentity(connection)
      const every = oddKey.map((text) => keyOf(`key/${text}`))
      /** Where two spellings are one object, only the later one is left, with its own bytes. */
      const key = [...new Map(every.map((one) => [identity(one), one])).values()]
      const older = every.filter((one) => !key.includes(one))
      const byte = (one: ObjectKey) => (one.endsWith("/") ? Buffer.alloc(0) : Buffer.from(one))
      yield* Effect.forEach(older, (one) => plant(at, one, byte(one)), { discard: true })
      // Half of them come from each client, and each reads what the other wrote.
      yield* Effect.forEach(
        key.entries(),
        Effect.fnUntraced(function* ([index, one]) {
          if (index % 2 === 0) yield* plant(at, one, byte(one))
          else yield* put(at, one, byte(one))
        }),
        { concurrency: 6, discard: true }
      )
      const sorted = [...key].sort((left, right) => CompareKey(identity(left), identity(right)))
      yield* sameList("keys, 7 to a page", yield* listAll(at, "key/", 7), sorted)
      yield* sameList(
        "keys of the second client",
        yield* origin.list(bucket, `${prefix}key/`),
        key.map((one) => `${prefix}${DisplayKey(one)}`).sort()
      )
      yield* Effect.forEach(
        key,
        Effect.fnUntraced(function* (one) {
          yield* same(one, (yield* s3.headObject(connection, { bucket, key: one })).size, byte(one).length)
          yield* same(one, Buffer.compare(yield* readAll(connection, at, one), byte(one)), 0)
          yield* same(one, Buffer.compare((yield* origin.get(bucket, wire(one))).body, byte(one)), 0)
        }),
        { concurrency: 6, discard: true }
      )
      for (const one of older) {
        const twin = key.find((other) => identity(other) === identity(one)) ?? one
        yield* same(
          `${one} as the other spelling`,
          (yield* readAll(connection, at, one)).toString(),
          byte(twin).toString()
        )
      }
      const target = ListingTarget.cases.Folder.make({ location: place(at, "key/odd/") })
      const arrangement = { field: SortField.NAME, order: SortOrder.ASCENDING, filter: "", group: GroupField.NONE }
      const { listingId } = yield* listing.open({ target, arrangement })
      const { revision, rowCount } = yield* listing.watch({ listingId }).pipe(
        Stream.takeUntil(({ complete }) => complete),
        Stream.runLast,
        Effect.flatMap(Effect.fromOption)
      )
      const { row } = yield* listing.window({ listingId, revision, offset: 0, limit: 100 })
      const child = sorted.flatMap((one) => /^key\/odd\/[^/]+\/?/.exec(one)?.[0] ?? [])
      yield* same("rows of the folder", rowCount, new Set(child).size)
      yield* sameList("rows of the folder", row.map((one) => `${one.key}`).sort(), [...new Set(child)].sort())
      yield* listing.close({ listingId })

      const double = keyOf("slash/a//b.txt")
      // Some servers store another key instead, which then has to go as well.
      const made = yield* Effect.result(
        fence.write(connection, keyOf("slash/a/b.txt"), plant(at, double, Buffer.from("double")))
      )
      const kept = made._tag === "Success" && (yield* listAll(at, "slash/", 10)).includes(double)
      return `${key.length} keys; two spellings of one name are ${older.length > 0 ? "one object" : "two objects"}; an empty segment (a//b) is ${kept ? "kept" : "not kept by this provider"}`
    })

    const header = {
      contentType: "text/plain; charset=utf-8",
      contentDisposition: `attachment; filename="a b.txt"`,
      contentLanguage: "th",
      cacheControl: "max-age=60",
      metadata: { owner: "me", note: "สวัสดี ชาวโลก" }
    }
    const content = Effect.fnUntraced(function* (at: Side) {
      const { bucket, connection, origin } = at
      const [key, copied, zipped] = [keyOf("content/a.txt"), keyOf("content/b.txt"), keyOf("content/log.gz")]
      const headerOf = (one: ObjectKey) =>
        Effect.map(s3.headObject(connection, { bucket, key: one }), (head) => head.header)
      yield* put(at, key, Buffer.from("0123456789"), header)
      yield* same("headers", yield* headerOf(key), header)
      const { etag } = yield* s3.headObject(connection, { bucket, key })
      yield* s3.copyObject(connection, {
        source: { bucket, key },
        target: { bucket, key: copied },
        sourceIfMatch: etag
      })
      yield* same("headers of the copy", yield* headerOf(copied), header)
      const part = yield* Effect.scoped(
        Effect.flatMap(
          s3.getObject(connection, { bucket, key, range: { start: 2, end: 4 }, ifMatch: etag }),
          ({ body }) => Stream.mkString(Stream.decodeText(body))
        )
      )
      yield* same("range", part, "234")

      const packed = Bun.gzipSync(Sample.GZIP.plain)
      yield* put(at, zipped, packed, { ...nothing, contentType: "text/plain", contentEncoding: "gzip" })
      yield* same("gzip object", Buffer.compare(yield* readAll(connection, at, zipped), packed), 0)
      const stored = yield* origin.get(bucket, wire(zipped))
      yield* same(
        "gzip object for the second client",
        [Buffer.compare(stored.body, packed), stored.header.get("content-encoding")],
        [0, "gzip"]
      )
      return `gzip stays ${packed.length} bytes, headers and Thai metadata survive a copy`
    })

    const guard = Effect.fnUntraced(function* (at: Side) {
      const { bucket, connection } = at
      const source = { bucket, key: keyOf("guard/source") }
      const target = { bucket, key: keyOf("guard/target") }
      // Amazon copies a range only from an object above 5 MB.
      const { etag } = yield* put(at, source.key, Pattern(6 * mebibyte))
      const kept = yield* put(at, target.key, Buffer.from("kept"))
      const other = { byte: Buffer.from("other"), header: nothing }

      /** Sends a condition that does not hold, and tells what the provider makes of it. */
      const ask = Effect.fnUntraced(function* (request: string, name: string, work: Effect.Effect<unknown, S3Error>) {
        const result = yield* Effect.result(work)
        const failure = result._tag === "Failure" ? result.failure : undefined
        const answer = ConditionAnswer.of(failure?.reason)
        if (failure && !answer) return yield* failure
        return {
          request,
          header: name,
          status: failure?.status ?? 200,
          code: failure?.code,
          answer: answer ?? ConditionAnswer.IGNORED
        }
      })
      const inUpload = <A>(key: ObjectKey, work: (upload: UploadAddress) => Effect.Effect<A, S3Error>) =>
        Effect.acquireUseRelease(s3.createUpload(connection, { bucket, key, header: nothing }), work, (upload) =>
          Effect.ignore(s3.abortUpload(connection, upload))
        )

      const written = [
        yield* ask("PutObject", "if-none-match", s3.putObject(connection, { ...target, ...other, ifNoneMatch: true })),
        yield* inUpload(target.key, (upload) =>
          Effect.flatMap(s3.uploadPart(connection, { ...upload, number: 1, byte: other.byte }), (part) =>
            ask(
              "CompleteMultipartUpload",
              "if-none-match",
              s3.completeUpload(connection, { ...upload, part: [part], ifNoneMatch: true })
            )
          )
        )
      ]
      const unanswered = Unanswered(6 * mebibyte)
      const copied = [
        yield* ask(
          "CopyObject",
          "x-amz-copy-source-if-match",
          s3.copyObject(connection, { source, target: { bucket, key: keyOf("guard/copy") }, sourceIfMatch: falseEtag })
        ).pipe(Effect.mapError(unanswered)),
        yield* inUpload(keyOf("guard/part"), (upload) =>
          ask(
            "UploadPartCopy",
            "x-amz-copy-source-if-match",
            s3.copyPart(connection, {
              source,
              target: upload,
              number: 1,
              range: { start: 0, end: 5 * mebibyte - 1 },
              sourceIfMatch: falseEtag
            })
          )
        ).pipe(Effect.mapError(Unanswered(5 * mebibyte)))
      ]
      if (written.every(({ answer }) => answer === ConditionAnswer.ENFORCED)) {
        yield* same("the refused writes", (yield* s3.headObject(connection, target)).etag, kept.etag)
      }
      const removed = [
        yield* ask("DeleteObject", "if-match", s3.deleteObject(connection, { ...target, ifMatch: falseEtag }))
      ]

      // A condition that holds must let the request through wherever the provider looks at it.
      const enforced = (line: GuardLine | undefined) => line?.answer === ConditionAnswer.ENFORCED
      const fresh = { bucket, key: keyOf("guard/fresh") }
      const created = yield* s3.putObject(connection, {
        ...fresh,
        ...other,
        ...(enforced(written[0]) ? { ifNoneMatch: true } : {})
      })
      const again = { source, target: { bucket, key: keyOf("guard/again") } }
      yield* s3
        .copyObject(connection, { ...again, ...(enforced(copied[0]) ? { sourceIfMatch: etag } : {}) })
        .pipe(Effect.mapError(unanswered))
      yield* s3.deleteObject(connection, { ...fresh, ...(enforced(removed[0]) ? { ifMatch: created.etag } : {}) })

      const found = yield* remote.probe({ remoteId: connection.remoteId, bucket })
      const group = [
        { line: written, guard: found.putIfNoneMatch },
        { line: copied, guard: found.copySourceIfMatch },
        { line: removed, guard: found.deleteIfMatch }
      ]
      yield* say(
        `\nGuards of ${at.name}\n${GuardTable(group.flatMap(({ guard: state, line }) => line.map((one) => ({ ...one, guard: state }))))}\n`
      )
      const problem = group.flatMap(({ guard: state, line }) => GuardProblem(line, state) ?? [])
      if (problem.length > 0) return yield* fail(problem.join(" "))
    })

    /** Whatever the provider does with conditions, the app itself refuses what the user did not agree to. */
    const refusal = Effect.fnUntraced(function* (at: Side) {
      const { bucket, connection } = at
      const source = { bucket, key: keyOf("refuse/source") }
      const target = { bucket, key: keyOf("refuse/target") }
      const content = { byte: Buffer.from("one"), header: nothing }
      const expect = Expectation.Absent()
      const { guarded: put } = yield* object.write(connection, { ...source, ...content, expect })
      const version = yield* Effect.flatMap(object.head(connection, source), Effect.fromOption)
      const stale = { ...version, etag: falseEtag }
      const tagOf = <A, E extends { readonly _tag: string }>(work: Effect.Effect<A, E>) =>
        Effect.map(Effect.flip(work), ({ _tag }) => _tag)
      const { guarded: copy } = yield* object.copy(connection, { source, target, version, expect })
      yield* same(
        "refusals",
        [
          yield* tagOf(object.write(connection, { ...target, ...content, expect })),
          yield* tagOf(object.copy(connection, { source, target, version, expect })),
          yield* tagOf(
            object.copy(connection, { source, target: { bucket, key: keyOf("refuse/new") }, version: stale, expect })
          ),
          yield* tagOf(object.remove(connection, { ...source, version: stale }))
        ],
        ["ObjectConflict", "ObjectConflict", "ObjectChanged", "ObjectChanged"]
      )
      const { guarded: remove } = yield* object.remove(connection, { ...source, version })
      yield* sameList("left", yield* listAll(at, "refuse/", 10), [target.key])
      return `enforced by the provider: put ${put}, copy ${copy}, delete ${remove}`
    })

    const multipart = Effect.fnUntraced(function* (at: Side) {
      const { bucket, connection, origin } = at
      const [source, key] = [keyOf("multipart/source"), keyOf("multipart/whole.bin")]
      const [large, tail] = [Pattern(6 * mebibyte), Pattern(1000, 7)]
      const size = 5 * mebibyte
      yield* put(at, source, large)
      const upload = yield* s3.createUpload(connection, { bucket, key, header })
      const part = [
        yield* s3.uploadPart(connection, { ...upload, number: 1, byte: Pattern(size, 3) }),
        yield* s3
          .copyPart(connection, {
            source: { bucket, key: source },
            target: upload,
            number: 2,
            range: { start: 0, end: size - 1 }
          })
          .pipe(Effect.mapError(Unanswered(size))),
        yield* s3.uploadPart(connection, { ...upload, number: 3, byte: tail })
      ]
      yield* same("listed parts", yield* s3.listPart(connection, upload), part)
      const { etag } = yield* s3.completeUpload(connection, { ...upload, part })
      yield* same("parts in the ETag", etag.replace(/^.*-|"$/g, ""), "3")
      const expected = sha256(Buffer.concat([Pattern(size, 3), large.subarray(0, size), tail]))
      yield* same("content", yield* origin.digest(bucket, wire(key)), expected)
      yield* same("headers", (yield* s3.headObject(connection, { bucket, key })).header, header)

      const dropped = yield* s3.createUpload(connection, { bucket, key: keyOf("multipart/dropped"), header: nothing })
      yield* s3.uploadPart(connection, { ...dropped, number: 1, byte: tail })
      yield* s3.abortUpload(connection, dropped)
      const gone = yield* Effect.flip(s3.listPart(connection, dropped))
      yield* same("an aborted upload", gone.reason, ProviderReason.NO_SUCH_UPLOAD)
      yield* sameList("keys", yield* listAll(at, "multipart/", 10), [source, key])
    })

    const folder = Effect.fnUntraced(function* (at: Side) {
      const { bucket, connection } = at
      const name = ["job/กระเป๋า 1.txt", "job/deep/100%.txt", "job/deep/b.txt"]
      yield* Effect.forEach(name, (one) => put(at, keyOf(one), Buffer.from(one), header), { concurrency: 3 })
      yield* perform(JobRequest.cases.Copy.make({ source: pick(at, keyOf("job/")), target: place(at, "copy/") }))
      yield* perform(JobRequest.cases.Move.make({ source: pick(at, keyOf("job/")), target: place(at, "moved/") }))
      yield* sameList("source", yield* listAll(at, "job/", 10), [])
      const source = { remoteId: connection.remoteId, bucket, key: keyOf("moved/job/deep/") }
      yield* perform(JobRequest.cases.Rename.make({ source, name: EntryName.make("ลึก") }))
      const kept = ["moved/job/กระเป๋า 1.txt", "moved/job/ลึก/100%.txt", "moved/job/ลึก/b.txt"].map(keyOf)
      yield* sameList("moved", yield* listAll(at, "moved/", 10), kept.sort(CompareKey))
      yield* perform(JobRequest.cases.Delete.make({ source: pick(at, keyOf("copy/")) }))
      yield* sameList("deleted", yield* listAll(at, "copy/", 10), [])
    })

    /** One file above a single part, one compressed and one with a Thai name. */
    const cross = Effect.fnUntraced(function* (from: Side, to: Side) {
      const large = Pattern(TransferLimit.PART + 3 * mebibyte + 5, 11)
      const packed = Bun.gzipSync(Sample.GZIP.plain)
      const file = [
        { key: keyOf("cross/large.bin"), byte: large, header },
        { key: keyOf("cross/log.gz"), byte: packed, header: { ...header, contentEncoding: "gzip" } },
        { key: keyOf("cross/ข้าม ฝั่ง.txt"), byte: Buffer.from("ข้าม"), header }
      ]
      const holds = Effect.fnUntraced(function* (at: Side, place: string, other: Side) {
        yield* Effect.forEach(
          file,
          Effect.fnUntraced(function* (one) {
            const key = ObjectKey.make(`${place}${one.key}`)
            yield* same(key, yield* at.origin.digest(at.bucket, wire(key)), sha256(one.byte))
            const head = yield* s3.headObject(at.connection, { bucket: at.bucket, key })
            yield* same(`headers of ${key}`, head.header, one.header)
          }),
          { concurrency: 3, discard: true }
        )
        yield* sameList(`left on ${other.name}`, yield* listAll(other, "cross/", 10), [])
      })
      yield* Effect.forEach(file, (one) => put(from, one.key, one.byte, one.header), { concurrency: 3 })
      yield* perform(JobRequest.cases.Move.make({ source: pick(from, keyOf("cross/")), target: place(to, "there/") }))
      yield* holds(to, "there/", from)
      yield* perform(
        JobRequest.cases.Move.make({ source: pick(to, keyOf("there/cross/")), target: place(from, "back/") })
      )
      yield* holds(from, "back/", to)
      return `${file.length} objects there and back, same SHA-256 and headers`
    })

    const all = Effect.fnUntraced(function* (at: Side) {
      const run = <A, E, R>(name: string, step: (at: Side) => Effect.Effect<A, E, R>) => check(at.name, name, step(at))
      // Nothing is written before the first two pass.
      if (!(yield* run("login check", login))) return
      if (!(yield* run("no versions, and an empty prefix that can be listed", safe))) return
      if (!(yield* run("first object", single))) return
      ready.add(at)
      yield* run("region", region)
      yield* run("addressing", addressing)
      yield* run("odd and Thai keys", oddName)
      yield* run("content and metadata", content)
      yield* run("guards", guard)
      yield* run("the app's own refusals", refusal)
      yield* run("multipart and abort", multipart)
      yield* run("copy, move, rename and delete", folder)
    })

    yield* Effect.forEach(side, all, { concurrency: 2, discard: true })
    if (!second) return
    // It streams through the app, so what a provider does with its own copies says nothing about it.
    if (ready.has(first) && ready.has(second)) yield* check("both", "move across", cross(first, second))
    else yield* say("skip  move across, because a provider did not pass the checks up to the first object")
  })

  yield* RunThen(
    work,
    service,
    Effect.suspend(() =>
      Effect.forEach(used, (at) => check(at.name, "clean up", clean(at), "10 minutes"), {
        concurrency: 2,
        discard: true
      })
    )
  ).pipe(Effect.provide(base))
  const summary = Summary(failure)
  if (summary === undefined) return
  yield* say(`\n${summary}`)
  // The exit code is 1 in either case, since a check without an answer has proven nothing.
  return yield* fail("The check is not complete.")
})

// Only a `LiveError` is known to be safe to print. Whatever else goes wrong here is named without its text.
Live.pipe(
  Effect.catchCause((cause) => {
    const error = Option.getOrUndefined(Cause.findErrorOption(cause))
    const text = error instanceof LiveError ? error.message : `The check stopped early: ${Describe(error)}.`
    return Effect.andThen(
      Effect.sync(() => console.error(text)),
      Effect.failCause(cause)
    )
  }),
  Effect.provide(Logger.layer([])),
  BunRuntime.runMain({ disableErrorReporting: true })
)
