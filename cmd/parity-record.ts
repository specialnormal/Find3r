import { Effect, Schema } from "effect"

import { ParityFile, ScenarioFile, World } from "./parity"
import { MakeScenario } from "./parity-scenario"
import { RecordWorld } from "./parity-world"
import { RecordProvider } from "./provider"
import { RecordReport } from "./report-vector"
import { RecordSection } from "./section"
import { RecordSetting } from "./setting"

/** Fits a row, a gesture or a cell. */
const width = 200

/** JSON with every short value on one line, so that a thousand rows are a thousand lines and a diff names each. */
export const PrintJson = (value: unknown, indent = ""): string => {
  const line = JSON.stringify(value)
  const inner = `${indent}  `
  const wrap = (open: string, part: ReadonlyArray<string>, close: string) =>
    `${open}\n${part.map((one) => inner + one).join(",\n")}\n${indent}${close}`
  if (line.length <= width || typeof value !== "object" || value === null) return line
  if (!Array.isArray(value)) {
    const part = Object.entries(value).map(([key, one]) => `${JSON.stringify(key)}: ${PrintJson(one, inner)}`)
    return wrap("{", part, "}")
  }
  const each: ReadonlyArray<unknown> = value
  if (each.every((one) => typeof one === "number")) return line
  return wrap(
    "[",
    each.map((one) => PrintJson(one, inner)),
    "]"
  )
}

/** What the files in `app/parity` hold, by file name. Both players read them. */
export const RecordParity = Effect.gen(function* () {
  const world = yield* RecordWorld
  return {
    [ParityFile.LISTING]: yield* Schema.encodeEffect(World)(world),
    [ParityFile.SCENARIO]: yield* Schema.encodeEffect(ScenarioFile)({ scenario: MakeScenario(world) }),
    [ParityFile.SECTION]: RecordSection(),
    [ParityFile.PROVIDER]: RecordProvider(),
    [ParityFile.SETTING]: RecordSetting(),
    [ParityFile.REPORT]: RecordReport()
  }
})
