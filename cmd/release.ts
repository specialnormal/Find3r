import { Context, Effect, Option, Schema } from "effect"

import type { ValueOf } from "@/shared/config/value.config"

export const ReleaseAction = {
  NOTHING: "nothing",
  /** Main holds pending changesets: open or update the version pull request so it lands via the merge queue. */
  VERSION: "version",
  /** Main holds an unpublished version: build, tag and publish the exact commit that introduced it. */
  PUBLISH: "publish"
} as const
export type ReleaseAction = ValueOf<typeof ReleaseAction>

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

export interface Introduced {
  /** First-parent commit on main where `package.json` first held this version. */
  readonly commit: string
  /** True only when `commit^1..commit` changed strictly `package.json`, `CHANGELOG.md` and deleted changesets. */
  readonly pure: boolean
}

export interface HistoryEntry {
  readonly commit: string
  readonly version: string
  readonly pure: boolean
}

export interface PlanResult {
  readonly action: ReleaseAction
  readonly version: string
  /** Exact first-parent commit on main to build, tag and publish when `action === PUBLISH`. */
  readonly targetCommit: Option.Option<string>
  /** True when `action === PUBLISH` and current `main` also has pending changesets for a follow-up version PR. */
  readonly followUp: boolean
  /** True when `action === NOTHING` at current `main` and any open version PR should be closed as obsolete. */
  readonly closeObsolete: boolean
}

export interface ForgeInterface {
  /** Where the remote's main is now. */
  readonly main: Effect.Effect<string, ReleaseError>
  readonly tag: (name: string) => Effect.Effect<Option.Option<Tagged>, ReleaseError>
  /** Every release. Drafts are visible only to a token that may write. */
  readonly release: Effect.Effect<ReadonlyArray<Draft>, ReleaseError>
  /** Pushes the version branch with a lease and opens or updates this repository's pull request to main. */
  readonly openVersionPull: (target: {
    readonly branch: string
    readonly version: string
    readonly note: string
  }) => Effect.Effect<void, ReleaseError>
  /** Closes any obsolete open version pull request owned by this repository. */
  readonly closeVersionPull: (branch: string) => Effect.Effect<void, ReleaseError>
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
 * Walks main's first-parent commits (newest first) to find the oldest contiguous commit holding `version` — the exact
 * commit that introduced `version` onto main.
 */
export const FindIntroducing = (history: ReadonlyArray<HistoryEntry>, version: string): Option.Option<Introduced> => {
  let found: HistoryEntry | undefined
  for (const entry of history) {
    if (entry.version !== version) break
    found = entry
  }
  return found ? Option.some({ commit: found.commit, pure: found.pure }) : Option.none()
}

/**
 * Decides what a release run on `main` at `base` must do:
 * 1. Unless `skipUnpublished` is set, if `current` has changelog notes and no published release yet, verify the exact
 *    first-parent commit that introduced `current` is a pure version bump and publish that commit (never absorbing
 *    later commits on `main`).
 * 2. Otherwise, if pending changesets bump the version and `main` has not moved, open or update the version PR so the
 *    version commit reaches `main` through the merge queue.
 * 3. When nothing is pending and `main` is still at `base`, signal closing any obsolete open version PR.
 */
export const Plan = Effect.fn("Release.plan")(function* (from: {
  readonly base: string
  readonly current: string
  readonly hasNote: boolean
  readonly introduced: Option.Option<Introduced>
  readonly next: Option.Option<string>
  readonly skipUnpublished: boolean
}) {
  const forge = yield* Forge

  if (!from.skipUnpublished && from.hasNote) {
    const currentTag = tagOf(from.current)
    const published = (yield* forge.release).some((one) => one.tag === currentTag && !one.draft)
    if (!published) {
      if (Option.isNone(from.introduced)) {
        return yield* new ReleaseError({
          message: `Could not locate the first-parent commit on main that introduced v${from.current}.`
        })
      }
      const { commit, pure } = from.introduced.value
      if (!pure) {
        return yield* new ReleaseError({
          message:
            `Commit ${commit} introduced v${from.current} alongside non-version changes, so CHANGELOG.md does not ` +
            `describe its tree. Dispatch Release with skip_unpublished=true (with a pending changeset) or merge a ` +
            `next version pull request to move forward.`
        })
      }
      const found = yield* forge.tag(currentTag)
      if (Option.isSome(found) && (found.value.commit !== commit || found.value.version !== from.current)) {
        return yield* new ReleaseError({ message: `${currentTag} already exists and was made from other work.` })
      }
      return {
        action: ReleaseAction.PUBLISH,
        version: from.current,
        targetCommit: Option.some(commit),
        followUp: Option.isSome(from.next),
        closeObsolete: false
      }
    }
  }

  if (Option.isNone(from.next)) {
    if (from.skipUnpublished) {
      return yield* new ReleaseError({
        message: "skip_unpublished was set, but no pending changesets exist on main to create a next version."
      })
    }
    const atHead = (yield* forge.main) === from.base
    return {
      action: ReleaseAction.NOTHING,
      version: from.current,
      targetCommit: Option.none(),
      followUp: false,
      closeObsolete: atHead
    }
  }

  if ((yield* forge.main) !== from.base) {
    return {
      action: ReleaseAction.NOTHING,
      version: from.current,
      targetCommit: Option.none(),
      followUp: false,
      closeObsolete: false
    }
  }
  const nextTag = tagOf(from.next.value)
  if (Option.isSome(yield* forge.tag(nextTag))) {
    return yield* new ReleaseError({ message: `${nextTag} already exists and was made from other work.` })
  }
  return {
    action: ReleaseAction.VERSION,
    version: from.next.value,
    targetCommit: Option.none(),
    followUp: false,
    closeObsolete: false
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

/** Closes an obsolete open version PR only while `main` is still at `base`. */
export const CloseObsolete = Effect.fn("Release.closeObsolete")(function* (target: {
  readonly base: string
  readonly branch: string
}) {
  const forge = yield* Forge
  if ((yield* forge.main) !== target.base) return false
  yield* forge.closeVersionPull(target.branch)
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
