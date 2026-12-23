import type { UiRpc } from "effect/ui"

import { ProviderReason } from "@/shared/config/error.config"
import type * as Failure from "@/shared/dto/error.dto"
import { DisplayName } from "@/shared/dto/key.dto"

/** Everything a call can answer with instead of a result. */
export type FinderFailure =
  | UiRpc.UiRpcError
  | Failure.ProviderError
  | Failure.RemoteNotFound
  | Failure.RemoteInvalid
  | Failure.ObjectNotFound
  | Failure.ObjectConflict
  | Failure.ObjectChanged
  | Failure.ObjectUnaddressable
  | Failure.ListingExpired
  | Failure.RevisionStale
  | Failure.ManifestExpired
  | Failure.JobNotFound
  | Failure.JobRejected
  | Failure.UploadNotFound
  | Failure.UploadRejected
  | Failure.StateError
  | Failure.SessionExpired

/** Advice for failures the user can do something about. The provider's own words follow for the rest. */
const advice: Partial<Record<ProviderReason, string>> = {
  [ProviderReason.ACCESS_DENIED]: "This access key may not do that.",
  [ProviderReason.INVALID_CREDENTIAL]: "The provider did not accept the access key. Edit the remote to enter it again.",
  [ProviderReason.CLOCK_SKEW]: "The server's clock is wrong, so the provider refuses its requests.",
  [ProviderReason.NO_SUCH_BUCKET]: "This bucket no longer exists.",
  [ProviderReason.WRONG_REGION]: "This bucket is in another region. Edit the remote to change it.",
  [ProviderReason.THROTTLED]: "The provider asks for fewer requests. Try again in a moment.",
  [ProviderReason.TIMEOUT]: "The provider took too long to answer.",
  [ProviderReason.UNREACHABLE]: "The provider cannot be reached."
}

/** One sentence for the user. Every `detail` is already free of secrets. */
export const FailureText = (failure: FinderFailure): string => {
  switch (failure._tag) {
    case "UiRpcError":
      return "The connection to Find3r was lost."
    case "ProviderError":
      return advice[failure.reason] ?? failure.detail
    case "RemoteNotFound":
      return "This remote was removed."
    case "ObjectNotFound":
      return `“${DisplayName(failure.key)}” no longer exists.`
    case "ObjectConflict":
      return `“${DisplayName(failure.key)}” already exists. Choose another name.`
    case "ObjectChanged":
      return `“${DisplayName(failure.key)}” was changed by someone else, so nothing was done.`
    case "ObjectUnaddressable":
      return "This name has a “.” or “..” part, which cannot be reached safely."
    case "ListingExpired":
    case "RevisionStale":
      return "The folder has changed. Try again."
    case "ManifestExpired":
      return "This selection is too old. Select the items again."
    case "JobNotFound":
      return "This job is gone."
    case "UploadNotFound":
      return "This upload is gone. Choose the file again."
    case "SessionExpired":
      return "Your session has ended. Sign in again."
    case "RemoteInvalid":
    case "JobRejected":
    case "UploadRejected":
    case "StateError":
      return failure.detail
  }
}

/** The provider's own words, when the sentence above replaced them. */
export const FailureDetail = (failure: FinderFailure): string | null =>
  failure._tag === "ProviderError" && advice[failure.reason] !== undefined && failure.detail !== ""
    ? failure.detail
    : null
