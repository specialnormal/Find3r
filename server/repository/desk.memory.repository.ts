import { Effect, Layer, Option } from "effect"

import type { Desk } from "@/shared/dto/desk.dto"
import type { StateError } from "@/shared/dto/error.dto"

import { DeskRepository } from "./desk.repository"

export interface DeskMemoryOption {
  readonly desk?: Desk
  /** Every read fails with it, as on a disk that cannot be read. */
  readonly failure?: StateError
}

export const DeskMemoryFrom = ({ desk, failure }: DeskMemoryOption) =>
  Layer.sync(DeskRepository, () => {
    let saved = Option.fromUndefinedOr(desk)
    return DeskRepository.of({
      recall: Effect.suspend(() => (failure ? Effect.fail(failure) : Effect.succeed(saved))),
      save: (next) => Effect.sync(() => void (saved = Option.some(next)))
    })
  })

export const DeskMemoryLayer = DeskMemoryFrom({})
