import { join } from "node:path"

import { expect, it } from "vitest"

import { HELPER, Play } from "./twin.bun"
import { ScenarioAll } from "./twin.scenario.bun"

/** The service that Edge ships. `deploy/edge.sh` names it. */
const service = process.env["FIND3R_EDGE"]

for (const { name, play, seed } of ScenarioAll)
  it.skipIf(!service).concurrent(
    `the Edge service answers and does as the helper of the main line: ${name}`,
    async () => {
      const option = seed ? { seed } : {}
      const [main, edge] = await Promise.all([Play(HELPER, play, option), Play([join(service ?? "")], play, option)])
      expect(edge.dead).toBeNull()
      expect(edge.note).toEqual(main.note)
      expect(edge.content).toEqual(main.content)
      expect(edge.request).toEqual(main.request)
    },
    // A slow Windows runner has needed more than 120 seconds.
    300_000
  )
