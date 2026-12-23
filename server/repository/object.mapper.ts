import { ProviderReason } from "@/shared/config/error.config"
import { ObjectChanged, ObjectNotFound, ProviderError } from "@/shared/dto/error.dto"
import type { ObjectKey } from "@/shared/dto/key.dto"

import type { S3Error } from "../adapter/s3.adapter"

export const ToProviderError = ({ detail, reason, status }: S3Error) =>
  new ProviderError({ reason, detail, status: status ?? null })

/** For reads, where a missing key or a failed `if-match` is an answer about the object. */
export const ToReadError = (key: ObjectKey) => (error: S3Error) => {
  if (error.reason === ProviderReason.NO_SUCH_KEY) return new ObjectNotFound({ key })
  if (error.reason === ProviderReason.PRECONDITION_FAILED) return new ObjectChanged({ key })
  return ToProviderError(error)
}
