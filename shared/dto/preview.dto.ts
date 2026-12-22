import { Schema } from "effect"

import { PreviewKind } from "@/shared/config/preview.config"

import { Count } from "./number.dto"
import { ObjectRef } from "./object.dto"

export const Preview = Schema.Struct({
  ref: ObjectRef,
  name: Schema.String,
  /** `none` means offer a download, or opening in another app on the Mac. */
  kind: Schema.Enum(PreviewKind),
  /** The allow-listed type that will be served. Never the raw provider value when `kind` is `none`. */
  contentType: Schema.String,
  size: Count,
  /** Bytes to fetch. Smaller than `size` when a long text is cut. */
  previewSize: Count
})
export interface Preview extends Schema.Schema.Type<typeof Preview> {}

/** A private temporary copy on the Mac. The helper deletes it when it exits. */
export const PreviewFile = Schema.Struct({ path: Schema.String, preview: Preview })
export interface PreviewFile extends Schema.Schema.Type<typeof PreviewFile> {}
