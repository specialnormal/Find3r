import { expect, it } from "@effect/vitest"
import { Cause, Clock, DateTime, Effect, Exit, Fiber, Layer, Redacted } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { S3 } from "@/server/adapter/s3.adapter"
import { S3Memory, S3MemoryLayer } from "@/server/adapter/s3.memory.adapter"
import { CacheMemoryRepositoryLayer } from "@/server/repository/cache.memory.repository"
import { JobMemoryFrom } from "@/server/repository/job.memory.repository"
import { ObjectLayer, ObjectRepository } from "@/server/repository/object.repository"
import { PathAbsentLayer } from "@/server/repository/path.repository"
import { RemoteMemoryFrom } from "@/server/repository/remote.memory.repository"
import { JobUsecaseLayer } from "@/server/usecase/job.usecase"
import { ListingUsecaseLayer } from "@/server/usecase/listing.usecase"
import { ProviderReason } from "@/shared/config/error.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { TransferLimit } from "@/shared/config/transfer.config"
import { JobId, JobRequest } from "@/shared/dto/job.dto"
import { BucketName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { Fence, FenceFrom } from "./fence"
import { PerformJob, RunThen } from "./run"

const bucket = BucketName.make("photo")
const prefix = FolderPrefix.make("find3r-live-1/")
const credential = { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
const side = ["https://one.test", "https://two.test"].map((endpoint, index) => ({
  remoteId: RemoteId.make(`0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d1${index}`),
  provider: Provider.CUSTOM,
  endpoint,
  region: "us-east-1",
  addressing: Addressing.PATH,
  credential
}))
const [one, two] = [side[0] ?? expect.fail(), side[1] ?? expect.fail()]
const key = (text: string) => ObjectKey.make(text)
const header = { metadata: {} }

/** What other people have, outside the prefix and inside it. One needs a copy in parts. */
const before = [
  { key: key("mine.txt"), byte: new Uint8Array([1]) },
  { key: key(`${prefix}old/huge.bin`), size: TransferLimit.COPY_SINGLE + 1 },
  { key: key(`${prefix}taken.txt`), byte: new Uint8Array([2]) }
]

const jobId = JobId.make("11111111-1111-4111-8111-111111111111")
const pick = (from: typeof one, folder: string) => ({
  remoteId: from.remoteId,
  bucket,
  selection: { _tag: "Pick", key: [key(folder)] } as const
})
const place = (to: typeof one, folder: string) => ({
  remoteId: to.remoteId,
  bucket,
  prefix: FolderPrefix.make(folder)
})

/** A little of everything the live check does. */
const work = Effect.gen(function* () {
  const [s3, object] = [yield* S3, yield* ObjectRepository]
  const at = (text: string) => ({ bucket, key: key(text) })
  const byte = new Uint8Array(3)
  yield* s3.putObject(one, { ...at("job/a.txt"), byte, header })
  yield* s3.putObject(one, { ...at("job/deep/b.txt"), byte, header })
  // Both of these meet somebody's object.
  yield* Effect.exit(s3.putObject(one, { ...at("taken.txt"), byte, header, ifNoneMatch: true }))
  yield* Effect.exit(s3.createUpload(one, { ...at("taken.txt"), header }))
  const upload = yield* s3.createUpload(one, { ...at("whole.bin"), header })
  const part = [yield* s3.uploadPart(one, { ...upload, number: 1, byte })]
  yield* s3.completeUpload(one, { ...upload, part })
  yield* s3.createUpload(one, { ...at("forgotten.bin"), header })
  yield* object.probe(one, bucket)
  yield* PerformJob(jobId, JobRequest.cases.Copy.make({ source: pick(one, "old/"), target: place(one, "copy/") }))
  yield* PerformJob(jobId, JobRequest.cases.Move.make({ source: pick(one, "job/"), target: place(two, "there/") }))
  yield* PerformJob(jobId, JobRequest.cases.Delete.make({ source: pick(one, "copy/") }))
})

/** After a lost answer the huge copy is compared byte for byte. The beginning of each piece is enough here. */
const digest = Layer.effect(
  Digest.Digest,
  Effect.map(Digest.Digest, (whole) =>
    Digest.Digest.of({
      digest: (algorithm, data) => whole.digest(algorithm, data.subarray(0, 1024)),
      digestHex: (algorithm, data) => whole.digestHex(algorithm, data.subarray(0, 1024))
    })
  )
).pipe(Layer.provide(Digest.layerWebCrypto))

const world = Layer.mergeAll(
  S3MemoryLayer,
  SecureRandom.layerWebCrypto,
  digest,
  DateTime.layerCurrentZoneNamed("Asia/Bangkok")
)
const fence = Layer.unwrap(
  Effect.map(S3Memory, (memory) =>
    FenceFrom({
      prefix,
      bucket: new Map(side.map(({ endpoint }) => [endpoint, bucket])),
      listUpload: ({ endpoint }) =>
        Effect.map(memory.openUpload(endpoint), (found) => found.filter((item) => item.key.startsWith(prefix))),
      settle: "5 seconds"
    })
  )
)
const remote = side.map(({ addressing, endpoint, region, remoteId: id }) => ({
  setting: { id, name: endpoint, provider: Provider.CUSTOM, endpoint, region, addressing, bucket: [bucket] },
  credential
}))
const service = () =>
  JobUsecaseLayer.pipe(
    Layer.provideMerge(ListingUsecaseLayer),
    Layer.provideMerge(
      Layer.mergeAll(
        CacheMemoryRepositoryLayer,
        RemoteMemoryFrom({ remote }),
        JobMemoryFrom(new Map()),
        PathAbsentLayer,
        ObjectLayer
      )
    )
  )

const tick = () => new Promise((resolve) => setImmediate(resolve))

type Stop = (at: number, stop: Effect.Effect<void>) => Effect.Effect<void, never, S3Memory>

/** A pause of random length leaves the test clock between two milliseconds, where no real clock ever is. */
const whole = (clock: Clock.Clock): Clock.Clock => ({
  ...clock,
  currentTimeMillisUnsafe: () => Math.floor(clock.currentTimeMillisUnsafe()),
  currentTimeMillis: Effect.map(clock.currentTimeMillis, Math.floor)
})

/** One whole run in a fresh world, stopped by `stop` at one request. Answers with how it went and what it left. */
const runOnce = (at: number, stop: Stop) =>
  Effect.gen(function* () {
    const [memory, guard] = [yield* S3Memory, yield* Fence]
    const look = Effect.forEach(side, ({ endpoint }) =>
      Effect.gen(function* () {
        const found = yield* memory.key(endpoint, bucket)
        // The huge one has no bytes to read, only a size.
        const small = found.filter((item) => !item.endsWith("huge.bin"))
        const content = yield* Effect.forEach(small, (item) => memory.object(endpoint, { bucket, key: item }))
        return [found, content, yield* memory.openUpload(endpoint)]
      })
    )
    yield* memory.seed(one.endpoint, bucket, before)
    yield* memory.seed(two.endpoint, bucket, before.slice(0, 1))
    yield* Effect.forEach(side, guard.open)
    const [initial, opened] = [yield* look, (yield* memory.call).length]
    const left: string[] = []
    const sweep = Effect.forEach(side, guard.sweep).pipe(
      Effect.map((found) => void left.push(...found.flat())),
      Effect.asVoid
    )
    const fiber: Fiber.Fiber<void, unknown> = yield* Effect.forkChild(
      RunThen(work, service(), sweep).pipe(Effect.updateService(Clock.Clock, whole))
    )
    yield* stop(at, Effect.asVoid(Effect.forkDetach(Fiber.interrupt(fiber))))
    // Digests take real time, so one large step of the clock could pass before the next sleep begins.
    const clock = yield* Effect.forkChild(
      Effect.forever(Effect.andThen(TestClock.adjust("10 seconds"), Effect.promise(tick)))
    )
    const exit = yield* Fiber.await(fiber)
    yield* Fiber.interrupt(clock)
    // A run that breaks down never reaches the request it was to be stopped at.
    if (Exit.isFailure(exit)) expect(Cause.hasDies(exit.cause), Cause.pretty(exit.cause)).toBe(false)
    yield* memory.heal
    const now = yield* look
    return { ok: Exit.isSuccess(exit), left, now, initial, count: (yield* memory.call).length - opened }
  }).pipe(Effect.provide(Layer.fresh(Layer.provideMerge(fence, world))))

const Way: Readonly<Record<string, Stop>> = {
  "a lost answer": (after) => Effect.flatMap(S3Memory, (memory) => memory.fail({ after, count: 1, applied: true })),
  "an error": (after) =>
    Effect.flatMap(S3Memory, (memory) => memory.fail({ after, count: 1, reason: ProviderReason.INTERNAL })),
  "a refusal": (after) =>
    Effect.flatMap(S3Memory, (memory) => memory.fail({ after, count: 1, reason: ProviderReason.ACCESS_DENIED })),
  "an interruption": (at, stop) => Effect.flatMap(S3Memory, (memory) => memory.meddle(at, () => stop))
}

it.effect("finishes undisturbed and leaves nothing of its own", () =>
  Effect.gen(function* () {
    const { count, initial, left, now, ok } = yield* runOnce(0, () => Effect.void)
    expect({ ok, left, now }).toEqual({ ok: true, left: [], now: initial })
    expect(count).toBeGreaterThan(50)
  })
)

for (const [name, stop] of Object.entries(Way)) {
  it.effect(
    `leaves nothing of its own and all that was there after ${name} at any request`,
    () =>
      Effect.gen(function* () {
        const { count } = yield* runOnce(0, () => Effect.void)
        for (let at = 0; at < count; at++) {
          const { initial, left, now } = yield* runOnce(at, stop)
          expect({ at, now }).toEqual({ at, now: initial })
          expect({ at, left }).toEqual({ at, left: [] })
        }
      }),
    // One of these rounds reads the huge object twice.
    120_000
  )
}
