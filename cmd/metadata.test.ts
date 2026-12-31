import { expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Fiber, Option, Redacted } from "effect"
import { Digest, Mac, SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { S3, S3Layer } from "@/server/adapter/s3.adapter"
import { MetadataForm, S3Memory, S3MemoryLayer } from "@/server/adapter/s3.memory.adapter"
import { WireMemoryLayer } from "@/server/adapter/wire.memory.adapter"
import type { Connection } from "@/server/entity/connection.entity"
import { CacheMemoryRepositoryLayer } from "@/server/repository/cache.memory.repository"
import { JobMemoryLayer } from "@/server/repository/job.memory.repository"
import { ObjectLayer } from "@/server/repository/object.repository"
import { PathAbsentLayer } from "@/server/repository/path.repository"
import { RemoteMemoryFrom } from "@/server/repository/remote.memory.repository"
import { JobUsecaseLayer } from "@/server/usecase/job.usecase"
import { ListingUsecaseLayer } from "@/server/usecase/listing.usecase"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { JobId, JobRequest } from "@/shared/dto/job.dto"
import { BucketName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { PerformJob } from "./run"

const credential = { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
const connect = (id: string, provider: Provider, endpoint: string): Connection => ({
  remoteId: RemoteId.make(`0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d${id}`),
  provider,
  endpoint,
  region: "us-east-1",
  addressing: Addressing.PATH,
  credential
})
const aws = connect("11", Provider.AWS, "https://s3.us-east-1.amazonaws.com")
const r2 = connect("22", Provider.CLOUDFLARE_R2, "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com")
const garage = connect("33", Provider.GARAGE, "https://garage.test")
const form = [
  [aws, MetadataForm.WORD_B],
  [r2, MetadataForm.WORD_Q],
  [garage, MetadataForm.RAW]
] as const

const bucket = BucketName.make("photo")
const jobId = JobId.make("11111111-1111-4111-8111-111111111111")
const crypto = Layer.mergeAll(Digest.layerWebCrypto, Mac.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto)
)
const world = JobUsecaseLayer.pipe(
  Layer.provideMerge(ListingUsecaseLayer),
  Layer.provideMerge(
    Layer.mergeAll(
      CacheMemoryRepositoryLayer,
      RemoteMemoryFrom({
        remote: form.map(([{ addressing, endpoint, provider, region, remoteId: id }]) => ({
          setting: { id, name: id, provider, endpoint, region, addressing, bucket: [] },
          credential
        }))
      }),
      ObjectLayer,
      JobMemoryLayer,
      PathAbsentLayer,
      DateTime.layerCurrentZoneNamed("Asia/Bangkok")
    )
  ),
  Layer.provideMerge(S3Layer),
  Layer.provideMerge(WireMemoryLayer(credential)),
  Layer.provideMerge(S3MemoryLayer),
  Layer.provideMerge(crypto)
)

const tick = () => new Promise((resolve) => setImmediate(resolve))
const metadata = { note: "สวัสดี ชาวโลก", place: "café", owner: "me", empty: "" }
const address = (key: string) => ({ bucket, key: ObjectKey.make(key) })
const setUp = Effect.gen(function* () {
  const memory = yield* S3Memory
  for (const [{ endpoint }, metadata] of form) {
    yield* memory.configure(endpoint, { metadata })
    yield* memory.seed(endpoint, bucket, [])
  }
})

for (const [from] of form) {
  for (const [to] of form) {
    it.effect(`moves an object with Thai metadata from ${from.provider} to ${to.provider}`, () =>
      Effect.gen(function* () {
        yield* setUp
        const s3 = yield* S3
        yield* s3.putObject(from, {
          ...address("a/file.txt"),
          byte: new TextEncoder().encode("text"),
          header: { contentType: "text/plain", metadata }
        })
        const request = JobRequest.cases.Move.make({
          source: { remoteId: from.remoteId, bucket, selection: { _tag: "Pick", key: [ObjectKey.make("a/")] } },
          target: { remoteId: to.remoteId, bucket, prefix: FolderPrefix.make("to/") }
        })
        const work = yield* Effect.forkChild(PerformJob(jobId, request))
        // Signatures take real time, and the job's progress takes the time of the test.
        // Real signing can span many event-loop turns on loaded CI; advance the virtual clock slowly so it cannot
        // outrun one request's deadline while that request is still doing real work.
        while (!work.pollUnsafe()) yield* Effect.andThen(Effect.promise(tick), TestClock.adjust(1))
        // Fails unless the job succeeded, so also when a source stayed behind.
        yield* Fiber.join(work)
        expect((yield* s3.headObject(to, address("to/a/file.txt"))).header).toEqual({
          contentType: "text/plain",
          metadata
        })
        const memory = yield* S3Memory
        expect(yield* memory.key(from.endpoint, bucket)).not.toContain("a/file.txt")
        const kept = Option.getOrThrow(yield* memory.object(to.endpoint, address("to/a/file.txt")))
        // Amazon really holds another text. What it answers is the same as before the move.
        if (to !== aws) expect(kept.header.metadata).toEqual(metadata)
      }).pipe(Effect.provide(Layer.fresh(world)))
    )
  }
}

/** What a server really holds, and what a move of it to R2 leaves: there, and at the source. */
for (const [note, there, left] of [
  // R2 reads these as encoded words, so its copy says something else. The source is the only place with the text.
  ["=?utf-8?Q?caf=C3=A9?=", "café", ["a"]],
  ["=?UTF-8?B?w6l=?=", undefined, ["a"]],
  // The sign for a broken character is a character like any other.
  ["ไทย\ufffd", "ไทย\ufffd", []]
] as const) {
  it.effect(`moves an object from Garage to R2 whose metadata is ${note}`, () =>
    Effect.gen(function* () {
      yield* setUp
      const memory = yield* S3Memory
      const object = { key: ObjectKey.make("a"), byte: Uint8Array.of(42), header: { metadata: { note } } }
      yield* memory.seed(garage.endpoint, bucket, [object])
      expect((yield* (yield* S3).headObject(garage, address("a"))).header.metadata).toEqual({ note })
      const request = JobRequest.cases.Move.make({
        source: { remoteId: garage.remoteId, bucket, selection: { _tag: "Pick", key: [object.key] } },
        target: { remoteId: r2.remoteId, bucket, prefix: FolderPrefix.make("to/") }
      })
      const work = yield* Effect.forkChild(Effect.exit(PerformJob(jobId, request)))
      while (!work.pollUnsafe()) yield* Effect.andThen(Effect.promise(tick), TestClock.adjust(1))
      const exit = yield* Fiber.join(work)
      expect(exit._tag).toBe(left.length === 0 ? "Success" : "Failure")
      expect(yield* memory.key(garage.endpoint, bucket)).toEqual(left)
      const copied = Option.getOrThrow(yield* memory.object(r2.endpoint, address("to/a"))).header.metadata
      if (there !== undefined) expect(copied).toEqual({ note: there })
    }).pipe(Effect.provide(Layer.fresh(world)))
  )
}
