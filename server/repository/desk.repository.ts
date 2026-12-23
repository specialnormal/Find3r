import { Context, Effect, Layer, Option, Schema } from "effect"

import { DataPath } from "@/shared/config/app.config"
import type { Desk } from "@/shared/dto/desk.dto"
import type { StateError } from "@/shared/dto/error.dto"

import { File } from "../adapter/file.adapter"
import { DeskText, TextToDesk } from "./desk.mapper"
import { FileToState } from "./state.mapper"

/** `DATA_DIR/desk.json`: what the Mac window last showed. */
export interface DeskRepositoryInterface {
  /** None when nothing was saved, or nothing of it can be read. A part this version does not know is left at its default. */
  readonly recall: Effect.Effect<Option.Option<Desk>, StateError>
  readonly save: (desk: Desk) => Effect.Effect<void, StateError>
}

export class DeskRepository extends Context.Service<DeskRepository, DeskRepositoryInterface>()(
  "find3r/DeskRepository"
) {}

export const DeskLayer = Layer.effect(
  DeskRepository,
  Effect.map(File, (file) =>
    DeskRepository.of({
      recall: file.read(DataPath.DESK).pipe(Effect.mapError(FileToState), Effect.map(Option.flatMap(TextToDesk))),
      save: Effect.fn("DeskRepository.save")(function* (desk) {
        const text = yield* Effect.orDie(Schema.encodeEffect(DeskText)(desk))
        yield* Effect.mapError(file.write(DataPath.DESK, text), FileToState)
      })
    })
  )
)
