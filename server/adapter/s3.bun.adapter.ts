import { Layer } from "effect"
import { FetchHttpClient } from "effect/http"

/**
 * Required for correctness. A followed redirect would replay a signed request at an address the provider chose, and
 * Bun inflates gzip objects unless told not to. Deadlines belong to `S3Layer`, so Bun's own five minutes are off.
 */
const option = { redirect: "manual", decompress: false, timeout: false } as const

export const S3HttpLayer = FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, option)))
