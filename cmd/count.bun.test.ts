import { expect, it } from "vitest"

import { EdgeCore, MainCore } from "./report-stage.bun"
import { Play } from "./twin.bun"
import { ScenarioAll } from "./twin.scenario.bun"

/** Edge's service as `src/stage.blood` has it. The one that `FIND3R_EDGE` names cannot be led to another address. */
const stage = process.env["FIND3R_STAGE"]
/** Nobody listens there, so everything stays on the disk. */
const address = "https://abc@127.0.0.1:9/7"

for (const { name, play, seed } of ScenarioAll)
  it.skipIf(!stage).concurrent(
    `Edge counts and times what the main line does: ${name}`,
    async () => {
      const option = { report: true, ...(seed ? { seed } : {}) }
      const [main, edge] = await Promise.all([
        Play(MainCore(address), play, option),
        Play(EdgeCore(stage ?? "")(address), play, option)
      ])
      expect(main.report).toContain("app.start: 1")
      expect(edge.report).toEqual(main.report)
    },
    120_000
  )
