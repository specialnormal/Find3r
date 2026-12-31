import { ProviderReason } from "./error.config"

/**
 * One bounded retry policy for provider traffic. A logical request never sends more than `ATTEMPTS` requests and
 * never waits longer than its budget, so an outer loop cannot multiply an inner one.
 */
export const RetryConfig = {
  /** Total attempts of one request, the first included. */
  ATTEMPTS: 2,
  /** Base pause before another attempt. */
  BACKOFF_MILLIS: 200,
  /** One read or HEAD waits this long for its answer. */
  READ_DEADLINE: "30 seconds",
  /** Every try of one read shares this budget, so a dropped connection cannot multiply deadlines. */
  READ_BUDGET: "45 seconds"
} as const

/** A clear refusal: the provider did nothing. */
export const IsRefusalReason = (reason: ProviderReason, status?: number | null): boolean =>
  reason === ProviderReason.THROTTLED ||
  (reason === ProviderReason.INTERNAL && (status === 200 || (status ?? 0) >= 500))

/** A read may be repeated freely after any unclear outcome. */
export const IsTransientReason = (reason: ProviderReason, status?: number | null): boolean =>
  IsRefusalReason(reason, status) || reason === ProviderReason.UNREACHABLE || reason === ProviderReason.TIMEOUT
