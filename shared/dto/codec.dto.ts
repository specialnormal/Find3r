import { Effect, Schema, SchemaParser } from "effect"

const UuidSchema = Schema.String.check(Schema.isUUID())

/** The same UUID rule as `ListingId` and `ManifestId`, without constructing a brand per call. */
export const IsUuid = Schema.is(UuidSchema)

/** A schema-shaped object whose keys are all own enumerable properties, in plain JavaScript. */
export const IsPlainObject = (input: unknown): input is Record<string, unknown> =>
  typeof input === "object" && input !== null && !Array.isArray(input)

/**
 * Builds a schema whose JSON codec validates the common, already canonical shape in one plain JavaScript pass.
 * Anything unusual or invalid is handed to the original schema's JSON codec, so its errors, defaults,
 * field stripping and transformations stay exactly the same. The encoded and decoded types must be the
 * same JSON shape; the schema is declared in canonical JSON form, so no Schema traversal runs for a fast value.
 */
export const FastJson = <
  S extends Schema.Constraint & { readonly DecodingServices: never; readonly EncodingServices: never }
>(
  original: S,
  is: (input: unknown) => input is S["Type"]
): S => {
  const slow = Schema.toCodecJson(original)
  const slowDecode = SchemaParser.decodeUnknownEffect(slow)
  const fast = Schema.declareConstructor<S["Type"]>()(
    [],
    () => (input, _self, options) => (is(input) ? Effect.succeed(input) : slowDecode(input, options)),
    { toCodecJson: () => undefined }
  )
  return Schema.make<S>(fast.ast, { ...original })
}
