import { Layer } from "effect"
import { FetchHttpClient } from "effect/http"

/** Where an address leads is the answer, so it is not followed. */
export const LinkHttpLayer = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual", credentials: "omit" }))
)
