import { Schema } from "effect"

import { ConflictPolicy, TransferLimit } from "@/shared/config/transfer.config"

import { JobId } from "./job.dto"
import { EntryName } from "./key.dto"
import { Count } from "./number.dto"
import { Location } from "./object.dto"
import { QuestionId } from "./question.dto"

/** An upload is a job of kind `upload`, so its id is a job id. */
export const UploadId = JobId
export type UploadId = typeof UploadId.Type

export const PartNumber = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: TransferLimit.PART_COUNT }))

export const UploadRequest = Schema.Struct({
  uploadId: UploadId,
  location: Location,
  /** Folders below `location` for a dropped folder, outermost first. */
  folder: Schema.Array(EntryName).check(Schema.isMaxLength(64)),
  name: EntryName,
  size: Count.check(Schema.isLessThanOrEqualTo(TransferLimit.OBJECT)),
  contentType: Schema.String.check(Schema.isMaxLength(255)),
  conflict: Schema.Enum(ConflictPolicy),
  /** With Replace: the question from `ObjectConflict` that the user said yes to. It counts once. */
  replace: Schema.optionalKey(QuestionId),
  /** `File.lastModified`. It tells a file chosen again from another one of the same name and size. */
  modifiedEpoch: Schema.optionalKey(Schema.Int)
})
export interface UploadRequest extends Schema.Schema.Type<typeof UploadRequest> {}

export const UploadTicket = Schema.Union([
  /** Send part n as the bytes from (n - 1) * partSize, to `PUT /content/upload/:id/:n`. */
  Schema.TaggedStruct("Send", {
    uploadId: UploadId,
    /** Bytes per part. Only the last part is smaller. */
    partSize: Count,
    /** Zero for an empty file: send nothing and call `UploadFinish`. */
    partCount: Count,
    /** Parts the server already holds, after a repeated start. */
    received: Schema.Array(PartNumber)
  }),
  /** The destination exists and the policy was Skip. */
  Schema.TaggedStruct("Skip", { uploadId: UploadId })
])
export type UploadTicket = typeof UploadTicket.Type

/** Path parameters of the part route. */
export const UploadPart = Schema.Struct({
  id: UploadId,
  part: Schema.FiniteFromString.pipe(Schema.decodeTo(PartNumber))
})
export interface UploadPart extends Schema.Schema.Type<typeof UploadPart> {}
