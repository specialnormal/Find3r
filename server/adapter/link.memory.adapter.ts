import { Effect, Layer } from "effect"

import { Link, LinkError, type LinkAnswer } from "./link.adapter"

export interface LinkMemory {
  /** What answers at an address. Nothing answers anywhere else. */
  readonly answer: Map<string, LinkAnswer>
  /** Every address that was asked. */
  readonly asked: Array<string>
}
export const MakeLinkMemory = (): LinkMemory => ({ answer: new Map(), asked: [] })

export const LinkMemoryFrom = ({ answer, asked }: LinkMemory) =>
  Layer.succeed(Link, {
    ask: (address) =>
      Effect.suspend(() => {
        asked.push(address)
        const found = answer.get(address)
        return found ? Effect.succeed(found) : Effect.fail(new LinkError({ detail: "Unreachable" }))
      })
  })
