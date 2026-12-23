import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, FileSystem } from "effect"

import { FrameFolder, RecordFrame } from "./frame"

/** `bun run frame` replaces every golden frame with what the current contract produces. */
const program = Effect.gen(function* () {
  const system = yield* FileSystem.FileSystem
  const file = yield* RecordFrame
  yield* system.remove(FrameFolder, { recursive: true, force: true })
  yield* system.makeDirectory(FrameFolder, { recursive: true })
  yield* Effect.forEach(Object.entries(file), ([name, content]) =>
    system.writeFileString(`${FrameFolder}/${name}`, content)
  )
  yield* Console.log(`Wrote ${Object.keys(file).length} files to ${FrameFolder}.`)
})

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
