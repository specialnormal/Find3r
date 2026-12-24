import { Context, Effect, Layer, Option, Schema } from "effect"
import { Headers, HttpClient } from "effect/http"

import { UpdateLimit } from "@/shared/config/update.config"

/** Nobody answered in time, or not in a way that can be read. */
export class LinkError extends Schema.TaggedError<LinkError>()("LinkError", { detail: Schema.String }) {}

export interface LinkAnswer {
  readonly status: number
  /** Where it leads, which is never followed. */
  readonly location: string | null
}

/** Public addresses, of which only the head of the answer is of interest. */
export interface LinkInterface {
  readonly ask: (address: string) => Effect.Effect<LinkAnswer, LinkError>
}

export class Link extends Context.Service<Link, LinkInterface>()("find3r/Link") {}

/** Says no more than any request does: no version, no name, no cookie and no trace. */
export const LinkLayer = Layer.effect(
  Link,
  Effect.map(HttpClient.HttpClient, (client) =>
    Link.of({
      ask: (address) =>
        client.head(address).pipe(
          Effect.map(({ headers, status }) => ({
            status,
            location: Option.getOrNull(Headers.get(headers, "location"))
          })),
          Effect.timeout(UpdateLimit.ANSWER),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.mapError(({ _tag }) => new LinkError({ detail: _tag }))
        )
    })
  )
)
