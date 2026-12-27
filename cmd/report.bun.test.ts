import { Effect } from "effect"
import { expect, it } from "vitest"

import { EdgeCore, MainCore, Stage } from "./report-stage.bun"
import { ReportScenarioAll } from "./report.scenario.bun"

/** The main line, unless `cmd/edge.bun.ts` names the program that Edge is held to the same list with. */
const program = process.env["FIND3R_STAGE"]
const core = program ? EdgeCore(program) : MainCore

// Most of the time they wait, so they wait together.
for (const { name, play, want } of ReportScenarioAll)
  it.concurrent(`a real core ${name}`, async () => {
    const seen: Record<string, unknown> = {}
    const scenario = Effect.flatMap(Stage(core), (stage) => play(stage, (what, value) => void (seen[what] = value)))
    await Effect.runPromise(Effect.scoped(scenario))
    expect(seen).toEqual(want)
  }, 60_000)
