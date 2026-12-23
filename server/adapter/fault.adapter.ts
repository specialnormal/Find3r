import { Predicate } from "effect"

import { ProviderReason } from "@/shared/config/error.config"

const ofCode = new Map<string, ProviderReason>([
  ["AccessDenied", ProviderReason.ACCESS_DENIED],
  ["AllAccessDisabled", ProviderReason.ACCESS_DENIED],
  ["AccountProblem", ProviderReason.ACCESS_DENIED],
  ["InvalidAccessKeyId", ProviderReason.INVALID_CREDENTIAL],
  ["SignatureDoesNotMatch", ProviderReason.INVALID_CREDENTIAL],
  ["InvalidToken", ProviderReason.INVALID_CREDENTIAL],
  ["ExpiredToken", ProviderReason.INVALID_CREDENTIAL],
  ["RequestTimeTooSkewed", ProviderReason.CLOCK_SKEW],
  ["NoSuchBucket", ProviderReason.NO_SUCH_BUCKET],
  ["NoSuchKey", ProviderReason.NO_SUCH_KEY],
  ["NoSuchUpload", ProviderReason.NO_SUCH_UPLOAD],
  ["AuthorizationHeaderMalformed", ProviderReason.WRONG_REGION],
  ["PermanentRedirect", ProviderReason.WRONG_REGION],
  ["TemporaryRedirect", ProviderReason.WRONG_REGION],
  ["IllegalLocationConstraintException", ProviderReason.WRONG_REGION],
  ["PreconditionFailed", ProviderReason.PRECONDITION_FAILED],
  // Another write to the key was under way, so the condition cannot be trusted to have held.
  ["ConditionalRequestConflict", ProviderReason.PRECONDITION_FAILED],
  ["MethodNotAllowed", ProviderReason.NOT_IMPLEMENTED],
  ["NotImplemented", ProviderReason.NOT_IMPLEMENTED],
  ["EntityTooLarge", ProviderReason.TOO_LARGE],
  ["InvalidPart", ProviderReason.INVALID_PART],
  ["InvalidPartOrder", ProviderReason.INVALID_PART],
  ["EntityTooSmall", ProviderReason.INVALID_PART],
  ["InvalidRange", ProviderReason.INVALID_RANGE],
  ["SlowDown", ProviderReason.THROTTLED],
  ["ServiceUnavailable", ProviderReason.THROTTLED],
  ["TooManyRequests", ProviderReason.THROTTLED],
  ["RequestTimeout", ProviderReason.TIMEOUT],
  ["InternalError", ProviderReason.INTERNAL]
])

const ofStatus = new Map<number, ProviderReason>([
  [401, ProviderReason.ACCESS_DENIED],
  [403, ProviderReason.ACCESS_DENIED],
  [405, ProviderReason.NOT_IMPLEMENTED],
  [408, ProviderReason.TIMEOUT],
  [412, ProviderReason.PRECONDITION_FAILED],
  [413, ProviderReason.TOO_LARGE],
  [416, ProviderReason.INVALID_RANGE],
  [429, ProviderReason.THROTTLED],
  [501, ProviderReason.NOT_IMPLEMENTED],
  [503, ProviderReason.THROTTLED]
])

export interface Fault {
  readonly status: number
  readonly code?: string
  /** Read here only, and never passed on, because it may quote a credential. */
  readonly message?: string
  /** What a 404 without a code means for this operation. */
  readonly missing: ProviderReason
  /** The request may have changed something. */
  readonly write: boolean
  /** The request carried a conditional header. */
  readonly conditional: boolean
}

/** Garage answers `AccessDenied` for a wrong secret and an unknown key too. Only its message tells them apart. */
const badCredential = /^(?:Forbidden: )?(?:Invalid signature$|No such key: )/

export const ReasonOf = ({ code, conditional, message, missing, status, write }: Fault): ProviderReason => {
  if (code === "AccessDenied" && badCredential.test(message ?? "")) return ProviderReason.INVALID_CREDENTIAL
  const known = code === undefined ? undefined : ofCode.get(code)
  const unexplained = status === 501 || (status === 400 && known === undefined)
  if (conditional && unexplained) return ProviderReason.CONDITION_UNSUPPORTED
  if (known !== undefined) return known
  if (status >= 300 && status < 400) return ProviderReason.WRONG_REGION
  if (status === 404) return missing
  // A gateway answered in place of the provider, which may have done the work.
  if (write && (status === 502 || status === 504)) return ProviderReason.TIMEOUT
  return ofStatus.get(status) ?? ProviderReason.INTERNAL
}

/** Codes of Bun and Node for a connection that never opened. */
const unopened = new Set([
  "ConnectionRefused",
  "FailedToOpenSocket",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID"
])

/** Whether the request certainly never reached the provider. */
export const IsUnopened = (cause: unknown): boolean =>
  Predicate.hasProperty(cause, "code") && typeof cause.code === "string" && unopened.has(cause.code)
    ? true
    : Predicate.hasProperty(cause, "cause") && cause.cause !== cause && IsUnopened(cause.cause)
