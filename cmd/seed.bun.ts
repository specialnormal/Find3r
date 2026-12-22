import { BunRuntime } from "@effect/platform-bun"
import { Config, Effect, Redacted, Schedule } from "effect"

import { EncodeKey } from "@/shared/dto/key.dto"

import { MakeOrigin, OriginError, type Origin } from "./origin.bun"
import { Sample } from "./sample.bun"

/** Fills the two test servers of `deploy/remote.compose.yaml`. Run it again to write the same objects again. */

/** Garage's default key may not create buckets until its admin API says so. */
const allowBucket = Effect.fnUntraced(
  function* (admin: string, key: string) {
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(`${admin}/v2/UpdateKey?id=${key}`, {
          method: "POST",
          headers: { authorization: "Bearer find3r-local-test" },
          body: JSON.stringify({ allow: { createBucket: true } })
        }),
      catch: (cause) => new OriginError({ message: String(cause) })
    })
    if (!response.ok) return yield* new OriginError({ message: `Garage admin answered ${response.status}` })
  },
  Effect.retry(Schedule.max([Schedule.spaced("200 millis"), Schedule.recurs(150)]))
)

const fill = Effect.fnUntraced(function* (origin: Origin, name: string, slash: boolean) {
  yield* origin.ready
  yield* Effect.forEach(["photo", "archive", "many", "empty"], origin.createBucket, { concurrency: 4, discard: true })
  const file = Sample.file.filter(({ key }) => slash || !key.includes("//"))
  yield* Effect.forEach(file, ({ body, header, key }) => origin.put("photo", EncodeKey(key), body, header), {
    concurrency: 8,
    discard: true
  })
  yield* Effect.forEach(
    Array.from({ length: 5_000 }, (_, index) => `folder/item-${String(index + 1).padStart(5, "0")}.txt`),
    (key) => origin.put("many", key, `${key}\n`, { "content-type": "text/plain" }),
    { concurrency: 64, discard: true }
  )
  yield* origin.put("archive", "readme.txt", `Only on ${name}.\n`, { "content-type": "text/plain" })
  yield* Effect.logInfo(`${name}: ${file.length} samples and 5,000 small objects`)
})

const Seed = Effect.gen(function* () {
  const garageKey = yield* Config.String("GARAGE_DEFAULT_ACCESS_KEY")
  const garage = MakeOrigin({
    endpoint: yield* Config.String("GARAGE"),
    region: "garage",
    accessKeyId: garageKey,
    secretAccessKey: Redacted.value(yield* Config.Redacted("GARAGE_DEFAULT_SECRET_KEY"))
  })
  const versity = MakeOrigin({
    endpoint: yield* Config.String("VERSITY"),
    region: "us-east-1",
    accessKeyId: yield* Config.String("ROOT_ACCESS_KEY"),
    secretAccessKey: Redacted.value(yield* Config.Redacted("ROOT_SECRET_KEY"))
  })
  yield* allowBucket(yield* Config.String("GARAGE_ADMIN"), garageKey)
  yield* Effect.all(
    [
      fill(garage, "garage", true),
      // This server keeps objects as files, so it cannot hold an empty path segment.
      fill(versity, "versity", false)
    ],
    { concurrency: 2 }
  )
})

BunRuntime.runMain(Seed)
