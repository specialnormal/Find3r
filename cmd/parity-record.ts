import { Effect, Schema } from "effect"

import { ParityFile, ScenarioFile, World } from "./parity"
import { MakeScenario } from "./parity-scenario"
import { RecordWorld } from "./parity-world"
import { RecordSection } from "./section"

/** What the files in `app/parity` hold, by file name. Both players read them. */
export const RecordParity = Effect.gen(function* () {
  const world = yield* RecordWorld
  return {
    [ParityFile.LISTING]: yield* Schema.encodeEffect(World)(world),
    [ParityFile.SCENARIO]: yield* Schema.encodeEffect(ScenarioFile)({ scenario: MakeScenario(world) }),
    [ParityFile.SECTION]: RecordSection()
  }
})
