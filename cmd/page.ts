import { Data, Effect, Schema } from "effect"
import { Digest } from "effect/crypto"

export class PageError extends Data.TaggedError("PageError")<{ readonly message: string }> {}

/** Stands in the bundle for its number, which is known only when the bundle is done. As long as that, so no column moves. */
export const PageMark = "find3r-page-mark"

const Raw = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(3), sources: Schema.Array(Schema.String), mappings: Schema.String })
)
const Map = Schema.fromJsonString(
  Schema.Struct({
    build: Schema.String,
    version: Schema.Literal(3),
    names: Schema.Array(Schema.String),
    sources: Schema.Array(Schema.String),
    mappings: Schema.String
  })
)

/** Gives the bundle its number, and leaves of its map only what tells a place: no source text and no names. */
export const PageOf = Effect.fnUntraced(function* (
  script: string,
  map: string,
  asset: ReadonlyArray<{ readonly name: string; readonly body: Uint8Array }> = []
) {
  if (!script.includes(PageMark)) return yield* new PageError({ message: "The bundle has no place for its number." })
  const { mappings, sources, version } = yield* Schema.decodeEffect(Raw)(map)
  const digest = yield* Digest.Digest
  const extra = yield* Effect.forEach(asset, ({ name, body }) =>
    Effect.map(digest.digestHex(Digest.sha256, body), (value) => [name, value])
  )
  const hash = yield* digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode(script + mappings + JSON.stringify(extra))
  )
  const build = hash.slice(0, PageMark.length)
  return {
    build,
    script: script.replaceAll(PageMark, build),
    map: yield* Schema.encodeEffect(Map)({ build, version, names: [], sources, mappings })
  }
})
