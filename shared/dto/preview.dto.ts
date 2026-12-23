import { Effect, Schema } from "effect"

import { PreviewBound, PreviewKind } from "@/shared/config/preview.config"

import { Count } from "./number.dto"
import { ObjectRef, PreviewVersion } from "./object.dto"

export const PreviewRequest = Schema.Struct({
  ...ObjectRef.fields,
  /** Without one the whole object is copied, which Open in App needs. */
  bound: Schema.Enum(PreviewBound).pipe(Schema.withDecodingDefaultKey(Effect.succeed(PreviewBound.NONE))),
  version: PreviewVersion
})
export interface PreviewRequest extends Schema.Schema.Type<typeof PreviewRequest> {}

export const Preview = Schema.Struct({
  ref: ObjectRef,
  name: Schema.String,
  /** `none` means offer a download, or opening in another app on the Mac. */
  kind: Schema.Enum(PreviewKind),
  /** The allow-listed type that will be served. Never the raw provider value when `kind` is `none`. */
  contentType: Schema.String,
  size: Count,
  /** Bytes to fetch. Smaller than `size` when a long text is cut. */
  previewSize: Count,
  /** The gallery may load it without being asked: an inline image or a text within the smaller limits. */
  automatic: Schema.Boolean,
  /** Names this description. Opaque, and only for sending back as `PreviewVersion`. */
  version: Schema.String
})
export interface Preview extends Schema.Schema.Type<typeof Preview> {}

/**
 * A private copy on the Mac. The helper deletes it when it exits, unless it was meant for another app and has changed.
 */
export const PreviewFile = Schema.Struct({ path: Schema.String, preview: Preview })
export interface PreviewFile extends Schema.Schema.Type<typeof PreviewFile> {}
