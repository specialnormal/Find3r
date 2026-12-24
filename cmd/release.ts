import { Context, Effect, Option, Schema } from "effect"

import { Archive, ArchiveName } from "@/shared/config/update.config"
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
  /** True only when `changeset version` run on `commit^1` produces the exact Git tree of `commit`. */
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
  /** Set when an impure unpublished version commit was skipped automatically to open a clean next version PR. */
  readonly skippedImpure: Option.Option<string>
}

export interface ForgeInterface {
  /** Where the remote's main is now. */
  readonly main: Effect.Effect<string, ReleaseError>
  /** True only when `commit` lies on `origin/main`'s first-parent history. */
  readonly onMainFirstParent: (commit: string) => Effect.Effect<boolean, ReleaseError>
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

const parseSemver = (value: string): readonly [number, number, number] | undefined => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value)
  if (!match) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

const compareSemver = (left: readonly [number, number, number], right: readonly [number, number, number]) =>
  left[0] - right[0] || left[1] - right[1] || left[2] - right[2]

const isAbove = (tag: string, version: string) => {
  if (!tag.startsWith("v")) return false
  const left = parseSemver(tag.slice(1))
  const right = parseSemver(version)
  return left !== undefined && right !== undefined && compareSemver(left, right) > 0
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
 * 1. Unless `skipUnpublished` is set, if `current` has changelog notes and no published release yet:
 *    - If its introducing commit `A` is pure (exact `changeset version` tree on `A^1`) and on `origin/main`
 *      first-parent history, build, tag and publish `A` (never absorbing later commits).
 *    - If `A` is impure, never publish it; if pending changesets wait on `main`, automatically proceed to open the
 *      next version PR so the pipeline does not dead-end.
 * 2. Otherwise, if pending changesets bump the version and `main` has not moved, open or update the version PR.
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
  let skippedImpure = Option.none<string>()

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
        if (Option.isNone(from.next)) {
          return yield* new ReleaseError({
            message:
              `Commit ${commit} introduced v${from.current} but does not match \`changeset version\` on its first ` +
              `parent, so it will not be published. Add a changeset to cut a clean next version.`
          })
        }
        skippedImpure = Option.some(commit)
      } else {
        if (!(yield* forge.onMainFirstParent(commit))) {
          return yield* new ReleaseError({
            message: `Commit ${commit} is not on origin/main first-parent history; refusing to release an unmerged commit.`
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
          closeObsolete: false,
          skippedImpure: Option.none()
        }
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
      closeObsolete: atHead,
      skippedImpure: Option.none()
    }
  }

  if ((yield* forge.main) !== from.base) {
    return {
      action: ReleaseAction.NOTHING,
      version: from.current,
      targetCommit: Option.none(),
      followUp: false,
      closeObsolete: false,
      skippedImpure: Option.none()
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
    closeObsolete: false,
    skippedImpure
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
  if (!(yield* forge.onMainFirstParent(release.commit))) {
    return yield* new ReleaseError({
      message: `Commit ${release.commit} is not on origin/main first-parent history; refusing to tag or publish.`
    })
  }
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

/**
 * The one switch that makes the Windows archive part of a release. While it is off, a release neither builds nor waits
 * for Windows. It is a file, so that a commit released late is judged by its own.
 */
export const SwitchFile = "deploy/release.json"
const Switch = Schema.Struct({ windows: Schema.Boolean })
export type Switch = typeof Switch.Type
export const NoSwitch: Switch = { windows: false }

export const ReadSwitch = (text: string) =>
  Schema.decodeEffect(Schema.fromJsonString(Switch))(text).pipe(
    Effect.mapError(({ message }) => new ReleaseError({ message: `${SwitchFile} is not readable. ${message}` }))
  )

export const ArchiveProblem = (
  version: string,
  name: ReadonlyArray<string>,
  { windows }: Switch
): string | undefined => {
  const expected = [
    ArchiveName[Archive.MAC](version),
    ...(windows ? [ArchiveName[Archive.WINDOWS](version)] : []),
    ArchiveName[Archive.SERVER_ARM64](version),
    ArchiveName[Archive.SERVER_X64](version)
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

/**
 * `changeset version` lists the notes of one kind in the order it read their files, which differs from machine to
 * machine. Sorting the notes of the newest version makes the generated tree the same everywhere, so a version commit can
 * be recognised by its exact tree. Older versions keep the order they were published with.
 */
export const SortNote = (changelog: string): string => {
  const line = changelog.split("\n")
  const start = line.findIndex((text) => text.startsWith("## "))
  if (start < 0) return changelog
  const next = line.findIndex((text, at) => at > start && text.startsWith("## "))
  const end = next < 0 ? line.length : next
  const sorted: Array<string> = []
  let item: Array<Array<string>> = []
  const flush = () => {
    const last = item.at(-1) ?? []
    const blank = last.length - last.findLastIndex((text) => text !== "") - 1
    if (blank > 0) last.splice(last.length - blank, blank)
    const text = item.map((one) => one.join("\n")).toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    sorted.push(...text, ...Array.from({ length: blank }, () => ""))
    item = []
  }
  for (const text of line.slice(start + 1, end)) {
    if (text.startsWith("- ")) item.push([text])
    else if (text.startsWith("### ") || item.length === 0) {
      flush()
      sorted.push(text)
    } else item.at(-1)?.push(text)
  }
  flush()
  return [...line.slice(0, start + 1), ...sorted, ...line.slice(end)].join("\n")
}

/**
 * Returns all CHANGELOG.md sections starting at `## <version>` down to (excluding) the newest published version
 * strictly lower than `version`. When the version immediately before was published, this equals that single section;
 * when one or more versions were skipped, their notes are included here.
 */
export const NoteOf = Effect.fnUntraced(function* (
  changelog: string,
  version: string,
  published: ReadonlyArray<string> = []
) {
  const line = changelog.split("\n")
  const start = line.indexOf(`## ${version}`)
  if (start < 0) return yield* new ReleaseError({ message: `CHANGELOG.md has no entry for ${version}.` })
  const target = parseSemver(version)
  let boundary: readonly [number, number, number] | undefined
  if (target) {
    for (const tag of published) {
      if (!tag.startsWith("v")) continue
      const parsed = parseSemver(tag.slice(1))
      if (!parsed || compareSemver(target, parsed) <= 0) continue
      if (!boundary || compareSemver(parsed, boundary) > 0) boundary = parsed
    }
  }
  const rest = line.slice(start + 1)
  const end = boundary
    ? rest.findIndex((text) => {
        if (!text.startsWith("## ")) return false
        const heading = parseSemver(text.slice(3))
        return heading !== undefined && compareSemver(heading, boundary) <= 0
      })
    : -1
  return `${(end < 0 ? rest : rest.slice(0, end)).join("\n").trim()}\n`
})
