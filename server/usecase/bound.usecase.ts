import { Effect } from "effect"

import { ProviderReason } from "@/shared/config/error.config"
import { PreviewBound, PreviewKind, PreviewLimit } from "@/shared/config/preview.config"
import { ObjectChanged, ProviderError } from "@/shared/dto/error.dto"
import { DisplayName } from "@/shared/dto/key.dto"
import type { ObjectRef } from "@/shared/dto/object.dto"
import type { Preview } from "@/shared/dto/preview.dto"

import { VersionText, type ObjectHead } from "../entity/object.entity"
import { CompressionOf, InlineTypeOf, PreviewKindOf } from "./media.usecase"

const shapeOf = (name: string, { header, size }: ObjectHead) => {
  const contentType = InlineTypeOf(name, header.contentType)
  const kind = PreviewKindOf(contentType) ?? PreviewKind.NONE
  const long = kind === PreviewKind.TEXT && size > PreviewLimit.TEXT_BYTE
  const compressed = CompressionOf(header.contentEncoding) !== undefined
  // A compressed text cannot be cut, and a huge image would fill the client's memory.
  const hidden = (long && compressed) || (kind === PreviewKind.IMAGE && size > PreviewLimit.IMAGE_BYTE)
  if (contentType === undefined || hidden) {
    return { kind: PreviewKind.NONE, contentType: "application/octet-stream", previewSize: 0, automatic: false }
  }
  // Nobody knows what a compressed text unpacks to, so nobody gets one without asking.
  const automatic =
    kind === PreviewKind.IMAGE ? size <= PreviewLimit.AUTOMATIC_IMAGE_BYTE : kind === PreviewKind.TEXT && !compressed
  return { kind, contentType, previewSize: long ? PreviewLimit.TEXT_BYTE : size, automatic }
}

/** What can be shown of an object, from its HEAD alone. */
export const DescribePreview = (ref: ObjectRef, head: ObjectHead): Preview => {
  const name = DisplayName(ref.key)
  const shape = shapeOf(name, head)
  // The same bytes stored again with another type keep their ETag, and may do so within one second.
  const { automatic, contentType, previewSize } = shape
  const version = [VersionText(head), contentType, previewSize, automatic].join(" ")
  return { ref, name, size: head.size, ...shape, version }
}

/** Says only how the bytes were sent. Every other encoding, known or not, changes what they mean. */
const transport: ReadonlySet<string> = new Set(["", "identity", "aws-chunked"])
const encodingOf = (encoding = "") =>
  encoding
    .toLowerCase()
    .split(",")
    .map((one) => one.trim())
    .filter((one) => !transport.has(one))
    .join()

const meaningOf = ({ header, key }: ObjectHead) =>
  `${InlineTypeOf(DisplayName(key), header.contentType)} ${encodingOf(header.contentEncoding)}`

/**
 * Fails when a body is not what the HEAD before it said, before any of it is read. Both may be the same version all the
 * same: a weak ETag, the length and the second of the time can stay while an image takes the place of a text.
 */
export const SameMeaning = <A extends { readonly head: ObjectHead }>(head: ObjectHead, found: A) =>
  meaningOf(head) === meaningOf(found.head) ? Effect.succeed(found) : Effect.fail(new ObjectChanged({ key: head.key }))

interface BoundRequest {
  readonly bound: PreviewBound
  readonly version?: string
}

/**
 * The most bytes an answer within this bound may hold. RPC and HTTP both ask here after the HEAD and before any read,
 * and then read that many bytes and no more. Fails when the bound allows no preview of this object, or when the object
 * is not the one that the client was shown.
 */
export const BoundSize = (
  { bound, version }: BoundRequest,
  preview: Preview
): Effect.Effect<number, ProviderError | ObjectChanged> => {
  const { automatic, kind, previewSize, ref, size } = preview
  if (bound === PreviewBound.NONE) return Effect.succeed(size)
  if (version !== preview.version) return Effect.fail(new ObjectChanged({ key: ref.key }))
  if (bound === PreviewBound.LOOK && kind !== PreviewKind.NONE) return Effect.succeed(previewSize)
  if (bound === PreviewBound.GALLERY && automatic) {
    return Effect.succeed(kind === PreviewKind.TEXT ? Math.min(size, PreviewLimit.AUTOMATIC_TEXT_BYTE) : size)
  }
  const detail = "This object is too large, or not of a kind that a preview can show."
  return Effect.fail(new ProviderError({ reason: ProviderReason.TOO_LARGE, detail, status: null }))
}
