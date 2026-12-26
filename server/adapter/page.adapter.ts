import { Context, Effect, FileSystem, Layer, Schema } from "effect"

/** The file is not there or cannot be read. */
export class PageError extends Schema.TaggedError<PageError>()("PageError", { detail: Schema.String }) {}

/** What the build left beside the web bundle: from where in our source each place of it comes. It is never served. */
export interface PageInterface {
  readonly map: Effect.Effect<string, PageError>
}

export class Page extends Context.Service<Page, PageInterface>()("find3r/Page") {}

export const PageFrom = (path: string) =>
  Layer.effect(
    Page,
    Effect.map(FileSystem.FileSystem, (file) =>
      Page.of({
        map: file.readFileString(path).pipe(Effect.mapError(({ _tag }) => new PageError({ detail: _tag })))
      })
    )
  )
