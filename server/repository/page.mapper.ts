import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping"
import { Option, Schema } from "effect"

import type { PageFault } from "@/shared/dto/report.dto"

import type { CrashFrame } from "../entity/report.entity"

/** `cmd/page.ts` writes it. */
const PageMap = Schema.fromJsonString(
  Schema.Struct({
    build: Schema.String,
    version: Schema.Literal(3),
    names: Schema.mutable(Schema.Array(Schema.String)),
    sources: Schema.mutable(Schema.Array(Schema.String)),
    mappings: Schema.String
  })
)

/** Turns places in the bundle into places in the source. Those of another bundle and those of no file are left out. */
export type FindFrame = (fault: Pick<PageFault, "build" | "place">) => ReadonlyArray<CrashFrame>

/** None for a file that is no such map. */
export const TextToFind = (text: string): Option.Option<FindFrame> =>
  Option.map(Schema.decodeOption(PageMap)(text), ({ build: own, ...raw }) => {
    const map = new TraceMap(raw)
    return ({ build, place }) =>
      build !== own
        ? []
        : place.flatMap(({ column, line }) => {
            // A browser counts columns from one, and a source map from zero.
            const found = originalPositionFor(map, { line, column: column - 1 })
            return found.source === null ? [] : [{ path: found.source, line: found.line, column: found.column + 1 }]
          })
  })
