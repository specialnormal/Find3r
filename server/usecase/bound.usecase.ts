import { Effect } from "effect"

import { ProviderReason } from "@/shared/config/error.config"
import { PreviewBound, PreviewKind, PreviewLimit } from "@/shared/config/preview.config"
import { ProviderError } from "@/shared/dto/error.dto"
import { DisplayName } from "@/shared/dto/key.dto"
import type { ObjectRef } from "@/shared/dto/object.dto"
import type { Preview } from "@/shared/dto/preview.dto"

import type { ObjectHead } from "../entity/object.entity"
import { CompressionOf, InlineTypeOf, PreviewKindOf } from "./media.usecase"

/** What can be shown of an object, from its HEAD alone. */
export const DescribePreview = (ref: ObjectRef, { header, size }: ObjectHead): Preview => {
  const name = DisplayName(ref.key)
  const contentType = InlineTypeOf(name, header.contentType)
  const kind = PreviewKindOf(contentType) ?? PreviewKind.NONE
  const long = kind === PreviewKind.TEXT && size > PreviewLimit.TEXT_BYTE
  const compressed = CompressionOf(header.contentEncoding) !== undefined
  // A compressed text cannot be cut, and a huge image would fill the client's memory.
  const hidden = (long && compressed) || (kind === PreviewKind.IMAGE && size > PreviewLimit.IMAGE_BYTE)
  if (contentType === undefined || hidden) {
    const none = { kind: PreviewKind.NONE, contentType: "application/octet-stream", previewSize: 0, automatic: false }
    return { ref, name, size, ...none }
  }
  // Nobody knows what a compressed text unpacks to, so nobody gets one without asking.
  const automatic =
    kind === PreviewKind.IMAGE ? size <= PreviewLimit.AUTOMATIC_IMAGE_BYTE : kind === PreviewKind.TEXT && !compressed
  return { ref, name, kind, contentType, size, previewSize: long ? PreviewLimit.TEXT_BYTE : size, automatic }
}

/**
 * The most bytes an answer within this bound may hold. RPC and HTTP both ask here after the HEAD and before any read,
 * and then read that many bytes and no more. Fails when the bound allows no preview of this object.
 */
export const BoundSize = (bound: PreviewBound, preview: Preview): Effect.Effect<number, ProviderError> => {
  const { automatic, kind, previewSize, size } = preview
  if (bound === PreviewBound.NONE) return Effect.succeed(size)
  if (bound === PreviewBound.LOOK && kind !== PreviewKind.NONE) return Effect.succeed(previewSize)
  if (bound === PreviewBound.GALLERY && automatic) {
    return Effect.succeed(kind === PreviewKind.TEXT ? Math.min(size, PreviewLimit.AUTOMATIC_TEXT_BYTE) : size)
  }
  const detail = "This object is too large, or not of a kind that a preview can show."
  return Effect.fail(new ProviderError({ reason: ProviderReason.TOO_LARGE, detail, status: null }))
}
