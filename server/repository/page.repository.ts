import { Context, Effect, Layer, Option } from "effect"

import type { PageFault } from "@/shared/dto/report.dto"

import { Page } from "../adapter/page.adapter"
import type { CrashFrame } from "../entity/report.entity"
import { TextToFind } from "./page.mapper"

/** Knows the web bundle that this server serves. */
export interface PageRepositoryInterface {
  /** Where in the source a defect of the page happened. Empty for another bundle, and when nobody can tell. */
  readonly find: (fault: Pick<PageFault, "build" | "place">) => Effect.Effect<ReadonlyArray<CrashFrame>>
}

export class PageRepository extends Context.Service<PageRepository, PageRepositoryInterface>()(
  "find3r/PageRepository"
) {}

/** Reads the map at the first defect, because it is large and most servers never need it. */
export const PageRepositoryLayer = Layer.effect(
  PageRepository,
  Effect.gen(function* () {
    const { map } = yield* Page
    const known = yield* Effect.cached(
      map.pipe(
        Effect.map((text) => Option.getOrUndefined(TextToFind(text))),
        Effect.orElseSucceed(() => undefined)
      )
    )
    return PageRepository.of({ find: (fault) => Effect.map(known, (find) => find?.(fault) ?? []) })
  })
)

/** For the desktop, which has no page. */
export const PageAbsentLayer = Layer.succeed(PageRepository, PageRepository.of({ find: () => Effect.succeed([]) }))
