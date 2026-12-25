import { resolve } from "node:path"

import { expect, it } from "vitest"

import { LossFault, LossWay, PlayLoss } from "./loss.bun"

/** The service that Edge ships. */
const service = process.env["FIND3R_EDGE"]
const command = [resolve(service ?? "")]
/** Each is a process and two servers. They mostly wait. */
const SIDE = 16

for (const way of Object.values(LossWay))
  it.skipIf(!service)(
    `no file is lost, whichever request of a job goes wrong and however: ${way}`,
    async () => {
      const whole = await PlayLoss(command, way, undefined, 0)
      expect(whole).toMatchObject({ state: "succeeded", problem: undefined })
      const problem: string[] = []
      const all = Object.values(LossFault)
        .flatMap((fault) => Array.from({ length: whole.count }, (_, after) => ({ fault, after })))
        .values()
      await Promise.all(
        Array.from({ length: SIDE }, async () => {
          for (const { after, fault } of all) {
            const one = await PlayLoss(command, way, fault, after)
            if (one.problem) problem.push(`${fault} at request ${after}: ${one.problem}`)
          }
        })
      )
      expect(problem).toEqual([])
    },
    180_000
  )
