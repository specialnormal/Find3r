import { Context, Effect, Option, Schema } from "effect"

import type { ValueOf } from "@/shared/config/value.config"

export const ReleaseAction = {
  NOTHING: "nothing",
  /** Main holds pending changesets: open or update the version pull request so it lands via the merge queue. */
  VERSION: "version",
  /** Main holds an unpublished version: build (or reuse a verified merge_group run), tag and publish. */
  PUBLISH: "publish"
} as const
export type ReleaseAction = ValueOf<typeof ReleaseAction>

export const RunState = {
  SUCCESS: "success",
  ACTIVE: "active"
} as const
export type RunState = ValueOf<typeof RunState>

export const RunOutcome = {
  SUCCESS: "success",
  CANCELLED: "cancelled",
  FAILED: "failed"
} as const
export type RunOutcome = ValueOf<typeof RunOutcome>

export class ReleaseError extends Schema.TaggedError<ReleaseError>()("ReleaseError", { message: Schema.String }) {}

export interface Tagged {
  readonly commit: string
  /** What the commit's own package.json says. */
  readonly version: string
}

export interface Draft {
  readonly id: number
  readonly tag: string
  readonly draft: boolean
}

export interface VerifiedRun {
  readonly id: number
  readonly state: RunState
}

export interface PlanResult {
  readonly action: ReleaseAction
  readonly version: string
  /** A verified merge_group CI run whose release artifact matches HEAD^{tree}. */
  readonly runId: Option.Option<number>
  /** True when main holds both an unpublished version and a batched pending changeset. */
  readonly followUp: boolean
}

export interface ForgeInterface {
  /** Where the remote's main is now. */
  readonly main: Effect.Effect<string, ReleaseError>
  readonly tag: (name: string) => Effect.Effect<Option.Option<Tagged>, ReleaseError>
  /** Every release. Drafts are visible only to a token that may write. */
  readonly release: Effect.Effect<ReadonlyArray<Draft>, ReleaseError>
  /**
   * A trusted merge_group CI run for this exact Git tree hash, either already green with its release artifact or
   * currently active. Never returns pull_request runs.
   */
  readonly verifiedRun: (tree: string) => Effect.Effect<Option.Option<VerifiedRun>, ReleaseError>
  /** Waits for an active merge_group CI run to finish and verifies its release artifact. */
  readonly awaitRun: (id: number) => Effect.Effect<RunOutcome, ReleaseError>
  /** Pushes the version branch and opens or updates its pull request to main. Never pushes directly to main. */
  readonly openVersionPull: (target: {
    readonly branch: string
    readonly version: string
    readonly note: string
  }) => Effect.Effect<void, ReleaseError>
  /** Creates the release tag on a commit that is already on main. Never pushes to main. */
  readonly pushTag: (target: { readonly commit: string; readonly tag: string }) => Effect.Effect<void, ReleaseError>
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
 * Decides what a release run on `main` at `base` must do:
 * 1. If `current` has changelog notes and no published release yet, publish it (reusing a verified merge_group CI run
 *    for the exact same Git tree when available, otherwise building fresh on `main`).
 * 2. Otherwise, if pending changesets bump the version and `main` has not moved, open or update the version PR so the
 *    version commit reaches `main` through the merge queue.
 */
export const Plan = Effect.fn("Release.plan")(function* (from: {
  readonly base: string
  readonly tree: string
  readonly current: string
  readonly hasNote: boolean
  readonly cacheWarm: boolean
  readonly next: Option.Option<string>
}) {
  const forge = yield* Forge
  const nothing: PlanResult = {
    action: ReleaseAction.NOTHING,
    version: from.current,
    runId: Option.none(),
    followUp: false
  }

  if (from.hasNote) {
    const currentTag = tagOf(from.current)
    const published = (yield* forge.release).some((one) => one.tag === currentTag && !one.draft)
    if (!published) {
      const found = yield* forge.tag(currentTag)
      if (Option.isSome(found) && (found.value.commit !== from.base || found.value.version !== from.current)) {
        return yield* new ReleaseError({ message: `${currentTag} already exists and was made from other work.` })
      }
      let runId = Option.none<number>()
      if (from.cacheWarm) {
        const verified = yield* forge.verifiedRun(from.tree)
        if (Option.isSome(verified)) {
          if (verified.value.state === RunState.SUCCESS) {
            runId = Option.some(verified.value.id)
          } else {
            const outcome = yield* forge.awaitRun(verified.value.id)
            if (outcome === RunOutcome.SUCCESS) {
              runId = Option.some(verified.value.id)
            } else if (outcome === RunOutcome.FAILED) {
              return yield* new ReleaseError({
                message: `Merge queue CI run #${verified.value.id} failed for this tree. Fix or rerun to rebuild on main.`
              })
            }
          }
        }
      }
      return {
        action: ReleaseAction.PUBLISH,
        version: from.current,
        runId,
        followUp: Option.isSome(from.next)
      }
    }
  }

  if (Option.isNone(from.next)) return nothing
  if ((yield* forge.main) !== from.base) return nothing
  const nextTag = tagOf(from.next.value)
  if (Option.isSome(yield* forge.tag(nextTag))) {
    return yield* new ReleaseError({ message: `${nextTag} already exists and was made from other work.` })
  }
  return {
    action: ReleaseAction.VERSION,
    version: from.next.value,
    runId: Option.none(),
    followUp: false
  }
})

/**
 * Opens or updates the version PR only while `main` is still at `base` and the target tag is unused, so a rerun of an
 * older run never overwrites the release branch with stale changesets.
 */
export const OpenVersion = Effect.fn("Release.openVersion")(function* (target: {
  readonly base: string
  readonly branch: string
  readonly version: string
  readonly note: string
}) {
  const forge = yield* Forge
  if ((yield* forge.main) !== target.base) return false
  const tag = tagOf(target.version)
  if (Option.isSome(yield* forge.tag(tag))) {
    return yield* new ReleaseError({ message: `${tag} already exists and was made from other work.` })
  }
  yield* forge.openVersionPull({ branch: target.branch, version: target.version, note: target.note })
  return true
})

/** Every step looks first, so a second try continues where the first one stopped. Never pushes to `main`. */
export const Publish = Effect.fn("Release.publish")(function* (release: {
  readonly commit: string
  readonly version: string
  readonly note: string
  readonly file: ReadonlyArray<string>
}) {
  const forge = yield* Forge
  const tag = tagOf(release.version)
  const found = yield* forge.tag(tag)
  if (Option.isNone(found)) yield* forge.pushTag({ commit: release.commit, tag })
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
