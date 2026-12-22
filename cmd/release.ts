import { Context, Effect, Option, Schema } from "effect"

import type { ValueOf } from "@/shared/config/value.config"

export const ReleaseAction = {
  BUILD: "build",
  NOTHING: "nothing"
} as const
export type ReleaseAction = ValueOf<typeof ReleaseAction>

export class ReleaseError extends Schema.TaggedError<ReleaseError>()("ReleaseError", { message: Schema.String }) {}

export interface Tagged {
  readonly commit: string
  /** The commit whose changesets became this version. */
  readonly parent: string
  /** What the commit's own package.json says. */
  readonly version: string
}
export interface Draft {
  readonly id: number
  readonly tag: string
  readonly draft: boolean
}

export interface ForgeInterface {
  /** Where the remote's main is now. */
  readonly main: Effect.Effect<string, ReleaseError>
  readonly tag: (name: string) => Effect.Effect<Option.Option<Tagged>, ReleaseError>
  /** Every release. Drafts are visible only to a token that may write. */
  readonly release: Effect.Effect<ReadonlyArray<Draft>, ReleaseError>
  /** Moves main and creates the tag together, or neither. */
  readonly push: (target: { readonly commit: string; readonly tag: string }) => Effect.Effect<void, ReleaseError>
  readonly discard: (id: number) => Effect.Effect<void, ReleaseError>
  /** The release becomes public only after its last file. */
  readonly publish: (target: {
    readonly tag: string
    readonly note: string
    readonly file: ReadonlyArray<string>
    /** Whether GitHub shows it as the newest one. */
    readonly latest: boolean
  }) => Effect.Effect<void, ReleaseError>
}

/** The remote repository and its releases. */
export class Forge extends Context.Service<Forge, ForgeInterface>()("find3r/Forge") {}

const tagOf = (version: string) => `v${version}`

const isAbove = (tag: string, version: string) => {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) return false
  return tag.slice(1).localeCompare(version, "en", { numeric: true }) > 0
}

/**
 * What a run that began at `base` must do. A commit means that an earlier try has already pushed the version, so the
 * files must be built from exactly that commit.
 */
export const Plan = Effect.fn("Release.plan")(function* (from: {
  readonly base: string
  readonly next: Option.Option<string>
}) {
  const nothing = { action: ReleaseAction.NOTHING, commit: Option.none<string>() }
  if (Option.isNone(from.next)) return nothing
  const forge = yield* Forge
  const tag = tagOf(from.next.value)
  const found = yield* forge.tag(tag)
  if (Option.isSome(found)) {
    if (found.value.parent !== from.base || found.value.version !== from.next.value) {
      return yield* new ReleaseError({ message: `${tag} already exists and was made from other work.` })
    }
    if ((yield* forge.release).some((one) => one.tag === tag && !one.draft)) return nothing
    return { action: ReleaseAction.BUILD, commit: Option.some(found.value.commit) }
  }
  if ((yield* forge.main) !== from.base) {
    return yield* new ReleaseError({ message: "main has moved. The run for the newer commit releases this work." })
  }
  return { action: ReleaseAction.BUILD, commit: Option.none<string>() }
})

/** Every step looks first, so a second try continues where the first one stopped. */
export const Publish = Effect.fn("Release.publish")(function* (release: {
  readonly commit: string
  readonly version: string
  readonly note: string
  readonly file: ReadonlyArray<string>
}) {
  const forge = yield* Forge
  const tag = tagOf(release.version)
  const found = yield* forge.tag(tag)
  if (Option.isNone(found)) yield* forge.push({ commit: release.commit, tag })
  else if (found.value.commit !== release.commit) {
    return yield* new ReleaseError({ message: `${tag} names another commit than these files were built from.` })
  }
  const all = yield* forge.release
  const old = all.filter((one) => one.tag === tag)
  if (old.some(({ draft }) => !draft)) return
  yield* Effect.forEach(old, ({ id }) => forge.discard(id), { discard: true })
  // A version recovered late must not replace a newer one on the front page.
  const latest = !all.some((one) => !one.draft && isAbove(one.tag, release.version))
  yield* forge.publish({ tag, note: release.note, file: release.file, latest })
})

export const ArchiveProblem = (version: string, name: ReadonlyArray<string>): string | undefined => {
  const expected = [
    `Find3r-${version}-macos-arm64.zip`,
    `find3r-server-${version}-linux-arm64.tar.gz`,
    `find3r-server-${version}-linux-x64.tar.gz`
  ]
  const missing = expected.filter((one) => !name.includes(one))
  if (missing.length > 0) return `Missing: ${missing.join(", ")}.`
  const extra = name.filter((one) => !expected.includes(one))
  if (extra.length > 0) return `Unexpected: ${extra.join(", ")}.`
}

export const SumOf = (file: ReadonlyArray<{ readonly name: string; readonly sum: string }>) =>
  [...file]
    .sort((left, right) => (left.name < right.name ? -1 : 1))
    .map(({ name, sum }) => `${sum}  ${name}\n`)
    .join("")

export const NoteOf = Effect.fnUntraced(function* (changelog: string, version: string) {
  const line = changelog.split("\n")
  const start = line.indexOf(`## ${version}`)
  if (start < 0) return yield* new ReleaseError({ message: `CHANGELOG.md has no entry for ${version}.` })
  const rest = line.slice(start + 1)
  const end = rest.findIndex((text) => text.startsWith("## "))
  return `${(end < 0 ? rest : rest.slice(0, end)).join("\n").trim()}\n`
})
