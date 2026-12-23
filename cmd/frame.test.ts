import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { FrameFolder, RecordFrame } from "./frame"

const folder = join(dirname(import.meta.dirname), FrameFolder)

it.effect("matches the golden frames that the Rust client replays", () =>
  Effect.gen(function* () {
    const name = existsSync(folder) ? readdirSync(folder).sort() : []
    const golden = Object.fromEntries(name.map((file) => [file, readFileSync(join(folder, file), "utf8")]))
    // After an intended contract change, run `bun run frame` and review the diff.
    expect(yield* RecordFrame).toEqual(golden)
  })
)

it.effect("covers every kind of frame", () =>
  Effect.gen(function* () {
    const frame = yield* RecordFrame
    const input = Object.keys(frame)
      .filter((file) => file.endsWith(".in.ndjson"))
      .map((file) => frame[file])
      .join("")
    const output = Object.keys(frame)
      .filter((file) => file.endsWith(".out.ndjson"))
      .map((file) => frame[file])
      .join("")
    for (const tag of ["Request", "Ack", "Interrupt"]) expect(input).toContain(`{"_tag":"${tag}"`)
    for (const tag of ["Chunk", "Exit"]) expect(output).toContain(`{"_tag":"${tag}"`)
    for (const cause of ["Fail", "Die", "Interrupt"]) expect(output).toContain(`"cause":[{"_tag":"${cause}"`)
  })
)
