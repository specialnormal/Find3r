import { join } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, FileSystem } from "effect"

import { ParityFolder } from "./parity"
import { RecordParity } from "./parity-record"

/** `bun run parity` records again what both players read. Review the diff: it is what the apps must then show. */
const program = Effect.gen(function* () {
  const system = yield* FileSystem.FileSystem
  const file = Object.entries(yield* RecordParity)
  yield* Effect.forEach(file, ([name, content]) =>
    system.writeFileString(join(ParityFolder, name), `${JSON.stringify(content, null, 2)}\n`)
  )
  yield* Console.log(`Wrote ${file.length} files to ${ParityFolder}.`)
})

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
