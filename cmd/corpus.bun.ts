import { join, resolve } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Effect, FileSystem } from "effect"

import { Corpus } from "./corpus"

/** Writes what the tests of Edge's service are asked, see `Corpus`. */
const Place = { FOLDER: resolve(import.meta.dirname, "../edge/service/corpus") } as const

const program = Effect.gen(function* () {
  const system = yield* FileSystem.FileSystem
  yield* system.makeDirectory(Place.FOLDER, { recursive: true })
  yield* Effect.forEach(Object.entries(Corpus), ([name, make]) =>
    Effect.flatMap(make, (text) => system.writeFileString(join(Place.FOLDER, name), text))
  )
})

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)))
