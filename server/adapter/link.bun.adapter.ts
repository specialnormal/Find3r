import { Layer } from "effect"
import { FetchHttpClient } from "effect/http"

/** Where an address leads is the answer, so it is not followed. Fresh for the reason in `s3.bun.adapter.ts`. */
export const LinkHttpLayer = Layer.fresh(FetchHttpClient.layer).pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual", credentials: "omit" }))
)
