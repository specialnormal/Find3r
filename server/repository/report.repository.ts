import { Context, Effect, Layer, Option, Schema } from "effect"

import { DataPath } from "@/shared/config/app.config"
import type { StateError } from "@/shared/dto/error.dto"

import { File } from "../adapter/file.adapter"
import { ReportNothing, type ReportRecord } from "../entity/report.entity"
import { ReportText, ReportUnreadable, TextToReport } from "./report.mapper"
import { FileToState } from "./state.mapper"

/** `DATA_DIR/report.json`. */
export interface ReportRepositoryInterface {
  /** Never fails: what cannot be read is a no. */
  readonly recall: Effect.Effect<ReportRecord>
  readonly save: (record: ReportRecord) => Effect.Effect<void, StateError>
  /** As if the notice had never been shown. */
  readonly forget: Effect.Effect<void, StateError>
  /** Ends as soon as the next Find3r wants the directory, which it may from now on. See `File.wanted`. */
  readonly wanted: Effect.Effect<void>
}

export class ReportRepository extends Context.Service<ReportRepository, ReportRepositoryInterface>()(
  "find3r/ReportRepository"
) {}

export const ReportRepositoryLayer = Layer.effect(
  ReportRepository,
  Effect.map(File, (file) =>
    ReportRepository.of({
      recall: file.read(DataPath.REPORT).pipe(
        Effect.map(Option.match({ onNone: () => ReportNothing, onSome: TextToReport })),
        Effect.tapError(({ detail }) =>
          Effect.logWarning(`Whether to report cannot be read, so nothing is: ${detail}`)
        ),
        Effect.orElseSucceed(() => ReportUnreadable)
      ),
      save: Effect.fn("ReportRepository.save")(function* (record) {
        const text = yield* Effect.orDie(Schema.encodeEffect(ReportText)(record))
        yield* Effect.mapError(file.write(DataPath.REPORT, text), FileToState)
      }),
      forget: Effect.mapError(file.remove(DataPath.REPORT), FileToState),
      wanted: file.wanted
    })
  )
)
