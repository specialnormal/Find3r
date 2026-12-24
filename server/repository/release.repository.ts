import { Context, Effect, Layer, Schema } from "effect"

import { ArchiveName, ReleaseUrl, type Archive } from "@/shared/config/update.config"

import { Link, type LinkError } from "../adapter/link.adapter"
import { VersionOf } from "./release.mapper"

/** Nobody can tell now. It says nothing about whether there is a newer version. */
export class ReleaseError extends Schema.TaggedError<ReleaseError>()("ReleaseError", { detail: Schema.String }) {}

const unknown = ({ detail }: Pick<LinkError, "detail">) => new ReleaseError({ detail })

/** What is published on GitHub. The addresses of its pages are asked, not its API, which counts requests by address. */
export interface ReleaseRepositoryInterface {
  /** The newest version. Previews are never the newest. */
  readonly latest: Effect.Effect<string, ReleaseError>
  /** Whether a version has this package. A release may come without one of them. */
  readonly has: (version: string, archive: Archive) => Effect.Effect<boolean, ReleaseError>
}

export class ReleaseRepository extends Context.Service<ReleaseRepository, ReleaseRepositoryInterface>()(
  "find3r/ReleaseRepository"
) {}

const Status = { FOUND: 302, ABSENT: 404 } as const

export const ReleaseLayer = Layer.effect(
  ReleaseRepository,
  Effect.map(Link, (link) => {
    const ask = (address: string) => Effect.mapError(link.ask(address), unknown)
    return ReleaseRepository.of({
      latest: Effect.flatMap(ask(ReleaseUrl.LATEST), ({ location, status }) => {
        const version = status === Status.FOUND ? VersionOf(location) : undefined
        return version === undefined
          ? Effect.fail(new ReleaseError({ detail: `The newest version is not named (${status}).` }))
          : Effect.succeed(version)
      }),
      has: (version, archive) =>
        Effect.flatMap(ask(`${ReleaseUrl.FILE}${version}/${ArchiveName[archive](version)}`), ({ status }) =>
          status === Status.FOUND || status === Status.ABSENT
            ? Effect.succeed(status === Status.FOUND)
            : Effect.fail(new ReleaseError({ detail: `Nobody knows of the package (${status}).` }))
        )
    })
  })
)
