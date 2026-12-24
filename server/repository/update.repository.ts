import { Context, Effect, Layer, Option, Schema } from "effect"

import { DataPath } from "@/shared/config/app.config"
import type { StateError } from "@/shared/dto/error.dto"

import { File } from "../adapter/file.adapter"
import { UpdateNothing, type UpdateRecord } from "../entity/update.entity"
import { FileToState } from "./state.mapper"
import { TextToUpdate, UpdateText } from "./update.mapper"

/** `DATA_DIR/update.json`. */
export interface UpdateRepositoryInterface {
  /** Never fails: what cannot be read was never said. */
  readonly recall: Effect.Effect<UpdateRecord>
  readonly save: (record: UpdateRecord) => Effect.Effect<void, StateError>
}

export class UpdateRepository extends Context.Service<UpdateRepository, UpdateRepositoryInterface>()(
  "find3r/UpdateRepository"
) {}

export const UpdateLayer = Layer.effect(
  UpdateRepository,
  Effect.map(File, (file) =>
    UpdateRepository.of({
      recall: file.read(DataPath.UPDATE).pipe(
        Effect.tapError(({ detail }) => Effect.logWarning(`What is known of updates cannot be read: ${detail}`)),
        Effect.orElseSucceed(() => Option.none<string>()),
        Effect.map(Option.match({ onNone: () => UpdateNothing, onSome: TextToUpdate }))
      ),
      save: Effect.fn("UpdateRepository.save")(function* (record) {
        const text = yield* Effect.orDie(Schema.encodeEffect(UpdateText)(record))
        yield* Effect.mapError(file.write(DataPath.UPDATE, text), FileToState)
      })
    })
  )
)
