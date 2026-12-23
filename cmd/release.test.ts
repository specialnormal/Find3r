import { readFileSync } from "node:fs"

import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Ref } from "effect"

import {
  ArchiveProblem,
  CloseObsolete,
  FindIntroducing,
  Forge,
  NoteOf,
  OpenVersion,
  Plan,
  Publish,
  ReadSwitch,
  ReleaseAction,
  ReleaseError,
  SortNote,
  SumOf,
  SwitchFile,
  type Draft,
  type Introduced,
  type Tagged
} from "./release"

interface Remote {
  readonly main: string
  readonly mainFirstParent: ReadonlyArray<string>
  readonly tag: Readonly<Record<string, Tagged>>
  readonly release: ReadonlyArray<Draft>
  readonly log: ReadonlyArray<string>
}

const empty: Remote = { main: "base", mainFirstParent: ["base", "A", "B", "M"], tag: {}, release: [], log: [] }

/** A repository host in memory. `broken` names the one call that fails. */
const make = (start: Partial<Remote>, broken?: string) => {
  const state = Ref.makeUnsafe<Remote>({ ...empty, ...start })
  const act = (name: string, change: (remote: Remote) => Partial<Remote>) =>
    broken === name
      ? Effect.fail(new ReleaseError({ message: `${name} broke` }))
      : Ref.update(state, (remote) => ({ ...remote, ...change(remote), log: [...remote.log, name] }))
  const layer = Layer.succeed(
    Forge,
    Forge.of({
      main: Effect.map(Ref.get(state), ({ main }) => main),
      onMainFirstParent: (commit) =>
        Effect.map(Ref.get(state), ({ mainFirstParent }) => mainFirstParent.includes(commit)),
      tag: (name) => Effect.map(Ref.get(state), ({ tag }) => Option.fromNullishOr(tag[name])),
      release: Effect.map(Ref.get(state), ({ release }) => release),
      openVersionPull: ({ branch, version }) => act(`open:${branch}:${version}`, () => ({})),
      closeVersionPull: (branch) => act(`close:${branch}`, () => ({})),
      pushTag: ({ commit, tag }) =>
        act("pushTag", (remote) => ({
          tag: { ...remote.tag, [tag]: { commit, version: tag.slice(1) } }
        })),
      discard: (id) => act("discard", ({ release }) => ({ release: release.filter((one) => one.id !== id) })),
      publish: ({ latest, tag }) =>
        act(latest ? "publish" : "publish as older", ({ release }) => ({
          release: [...release, { id: 9, tag, draft: false }]
        }))
    })
  )
  return { layer, state: Ref.get(state) }
}

const published011 = [{ id: 1, tag: "v0.1.1", draft: false }]
const pureIntro = (commit: string): Introduced => ({ commit, pure: true })

const plan = (
  start: Partial<Remote>,
  input: {
    readonly base?: string
    readonly current?: string
    readonly hasNote?: boolean
    readonly introduced?: Introduced | undefined
    readonly next?: string | undefined
    readonly skipUnpublished?: boolean
  } = {}
) =>
  Plan({
    base: input.base ?? "base",
    current: input.current ?? "0.1.2",
    hasNote: input.hasNote ?? true,
    introduced: Option.fromNullishOr("introduced" in input ? input.introduced : pureIntro(input.base ?? "base")),
    next: Option.fromNullishOr(input.next),
    skipUnpublished: input.skipUnpublished ?? false
  }).pipe(Effect.provide(make(start).layer))

it("walks first-parent history to find the oldest contiguous commit that introduced a version", () => {
  expect(
    FindIntroducing(
      [
        { commit: "B", version: "0.1.2", pure: false },
        { commit: "A", version: "0.1.2", pure: true },
        { commit: "prev", version: "0.1.1", pure: true }
      ],
      "0.1.2"
    )
  ).toEqual(Option.some({ commit: "A", pure: true }))

  expect(
    FindIntroducing(
      [
        { commit: "M", version: "0.1.2", pure: false },
        { commit: "prev", version: "0.1.1", pure: true }
      ],
      "0.1.2"
    )
  ).toEqual(Option.some({ commit: "M", pure: false }))

  expect(FindIntroducing([], "0.1.2")).toEqual(Option.none())
})

it.effect(
  "first run after this change (v0.1.1 published, only empty changesets) does nothing and closes obsolete PR",
  () =>
    Effect.gen(function* () {
      expect(yield* plan({ release: published011 }, { current: "0.1.1", next: undefined })).toEqual({
        action: ReleaseAction.NOTHING,
        version: "0.1.1",
        targetCommit: Option.none(),
        followUp: false,
        closeObsolete: true,
        skippedImpure: Option.none()
      })
    })
)

it.effect("does nothing without closing when main has already moved", () =>
  Effect.gen(function* () {
    expect(yield* plan({ main: "later", release: published011 }, { current: "0.1.1", next: undefined })).toEqual({
      action: ReleaseAction.NOTHING,
      version: "0.1.1",
      targetCommit: Option.none(),
      followUp: false,
      closeObsolete: false,
      skippedImpure: Option.none()
    })
  })
)

it.effect("plans a version PR when pending changesets bump the version and main has not moved", () =>
  Effect.gen(function* () {
    expect(yield* plan({ release: published011 }, { current: "0.1.1", next: "0.1.2" })).toEqual({
      action: ReleaseAction.VERSION,
      version: "0.1.2",
      targetCommit: Option.none(),
      followUp: false,
      closeObsolete: false,
      skippedImpure: Option.none()
    })
    // Yields cleanly if main moved before opening.
    expect(yield* plan({ main: "later", release: published011 }, { current: "0.1.1", next: "0.1.2" })).toEqual({
      action: ReleaseAction.NOTHING,
      version: "0.1.1",
      targetCommit: Option.none(),
      followUp: false,
      closeObsolete: false,
      skippedImpure: Option.none()
    })
  })
)

it.effect("publishes exactly commit A when 0.1.2 landed at A, failed, and a fix with changeset landed at B", () =>
  Effect.gen(function* () {
    // Even if tag v0.1.2 was already pushed to A by an earlier attempt, B recovers A and then opens 0.1.3.
    const tagOnA = { "v0.1.2": { commit: "A", version: "0.1.2" } }
    expect(
      yield* plan(
        { main: "B", tag: tagOnA, release: published011 },
        { base: "B", current: "0.1.2", introduced: pureIntro("A"), next: "0.1.3" }
      )
    ).toEqual({
      action: ReleaseAction.PUBLISH,
      version: "0.1.2",
      targetCommit: Option.some("A"),
      followUp: true,
      closeObsolete: false,
      skippedImpure: Option.none()
    })
  })
)

it.effect(
  "never publishes an impure commit: opens next version PR automatically when changesets wait, and errors when none wait",
  () =>
    Effect.gen(function* () {
      // Impure unpublished version with pending changesets (e.g. [feature, version]) moves forward automatically.
      expect(
        yield* plan(
          { main: "M", release: published011 },
          { base: "M", current: "0.1.2", introduced: { commit: "M", pure: false }, next: "0.1.3" }
        )
      ).toEqual({
        action: ReleaseAction.VERSION,
        version: "0.1.3",
        targetCommit: Option.none(),
        followUp: false,
        closeObsolete: false,
        skippedImpure: Option.some("M")
      })

      // Impure unpublished version with NO pending changesets refuses to publish.
      const error = yield* Effect.flip(
        plan(
          { main: "M", release: published011 },
          { base: "M", current: "0.1.2", introduced: { commit: "M", pure: false }, next: undefined }
        )
      )
      expect(error.message).toContain("does not match")
    })
)

it.effect("refuses to plan or publish a commit that is not on origin/main first-parent history", () =>
  Effect.gen(function* () {
    const planErr = yield* Effect.flip(
      plan(
        { main: "base", mainFirstParent: ["base"], release: published011 },
        { base: "unmerged", current: "0.1.2", introduced: pureIntro("unmerged") }
      )
    )
    expect(planErr.message).toContain("origin/main")

    const { layer, state } = make({ main: "base", mainFirstParent: ["base"] })
    const pubErr = yield* Effect.flip(
      Publish({ commit: "unmerged", version: "0.1.2", note: "note.md", file: ["a.zip"] }).pipe(Effect.provide(layer))
    )
    expect(pubErr.message).toContain("origin/main")
    expect((yield* state).log).toEqual([])
  })
)

it.effect("provides a way forward over a broken pure unpublished version via skipUnpublished", () =>
  Effect.gen(function* () {
    expect(
      yield* plan(
        { main: "B", release: published011 },
        { base: "B", current: "0.1.2", introduced: pureIntro("A"), next: "0.1.3", skipUnpublished: true }
      )
    ).toEqual({
      action: ReleaseAction.VERSION,
      version: "0.1.3",
      targetCommit: Option.none(),
      followUp: false,
      closeObsolete: false,
      skippedImpure: Option.none()
    })

    // Without a pending changeset to advance to, skipUnpublished fails clearly instead of doing nothing silently.
    const error = yield* Effect.flip(
      plan(
        { main: "A", release: published011 },
        { base: "A", current: "0.1.2", introduced: pureIntro("A"), next: undefined, skipUnpublished: true }
      )
    )
    expect(error.message).toContain("no pending changesets")
  })
)

it.effect("refuses an unpublished version whose tag already points to a different commit or version", () =>
  Effect.gen(function* () {
    const other = { "v0.1.2": { commit: "other", version: "0.1.2" } }
    const error = yield* Effect.flip(plan({ tag: other }, { introduced: pureIntro("A") }))
    expect(error.message).toContain("v0.1.2 already exists")

    const wrong = { "v0.1.2": { commit: "A", version: "0.0.9" } }
    const mismatch = yield* Effect.flip(plan({ tag: wrong }, { introduced: pureIntro("A") }))
    expect(mismatch.message).toContain("v0.1.2 already exists")

    const missingIntro = yield* Effect.flip(plan({}, { introduced: undefined }))
    expect(missingIntro.message).toContain("Could not locate")
  })
)

it.effect("opens a version PR only while main has not moved and closes obsolete version PRs only at HEAD", () =>
  Effect.gen(function* () {
    const first = make({})
    expect(
      yield* OpenVersion({ base: "base", branch: "release/version", version: "0.2.0", note: "notes" }).pipe(
        Effect.provide(first.layer)
      )
    ).toBe(true)
    expect((yield* first.state).log).toEqual(["open:release/version:0.2.0"])

    const moved = make({ main: "later" })
    expect(
      yield* OpenVersion({ base: "base", branch: "release/version", version: "0.2.0", note: "notes" }).pipe(
        Effect.provide(moved.layer)
      )
    ).toBe(false)
    expect((yield* moved.state).log).toEqual([])

    const obsolete = make({})
    expect(yield* CloseObsolete({ base: "base", branch: "release/version" }).pipe(Effect.provide(obsolete.layer))).toBe(
      true
    )
    expect((yield* obsolete.state).log).toEqual(["close:release/version"])

    const staleClose = make({ main: "later" })
    expect(
      yield* CloseObsolete({ base: "base", branch: "release/version" }).pipe(Effect.provide(staleClose.layer))
    ).toBe(false)
    expect((yield* staleClose.state).log).toEqual([])
  })
)

const tagged = { "v0.1.0": { commit: "A", version: "0.1.0" } }
const release = { commit: "A", version: "0.1.0", note: "note.md", file: ["a.zip"] }

it.effect("pushes only the tag on commit A and publishes last without pushing to main", () =>
  Effect.gen(function* () {
    const { layer, state } = make({ main: "B" })
    yield* Publish(release).pipe(Effect.provide(layer))
    const { log, main, tag } = yield* state
    expect({ log, main, tag }).toEqual({ log: ["pushTag", "publish"], main: "B", tag: tagged })
  })
)

it.effect("publishes nothing when pushing the tag is refused", () =>
  Effect.gen(function* () {
    const { layer, state } = make({}, "pushTag")
    yield* Effect.flip(Publish(release).pipe(Effect.provide(layer)))
    expect((yield* state).log).toEqual([])
  })
)

it.effect("a second try continues after the tag push and removes only drafts of that tag", () =>
  Effect.gen(function* () {
    const { layer, state } = make({
      main: "later",
      tag: tagged,
      release: [
        { id: 7, tag: "v0.1.0", draft: true },
        { id: 8, tag: "v0.0.9", draft: true }
      ]
    })
    yield* Publish(release).pipe(Effect.provide(layer))
    yield* Publish(release).pipe(Effect.provide(layer))
    const { log, release: left } = yield* state
    expect(log).toEqual(["discard", "publish"])
    expect(left.map(({ id }) => id)).toEqual([8, 9])
  })
)

it.effect("an older release recovered late does not become the latest", () =>
  Effect.gen(function* () {
    const recover = (...other: ReadonlyArray<Draft>) => {
      const { layer, state } = make({ main: "later", tag: tagged, release: other })
      return Publish(release).pipe(
        Effect.provide(layer),
        Effect.andThen(state),
        Effect.map(({ log }) => log)
      )
    }
    expect(yield* recover({ id: 3, tag: "v0.2.0", draft: false })).toEqual(["publish as older"])
    expect(yield* recover({ id: 3, tag: "v0.10.0", draft: false })).toEqual(["publish as older"])
    expect(yield* recover({ id: 3, tag: "v0.0.10", draft: false })).toEqual(["publish"])
    expect(yield* recover({ id: 3, tag: "v0.2.0", draft: true })).toEqual(["publish"])
    expect(yield* recover({ id: 3, tag: "nightly", draft: false })).toEqual(["publish"])
  })
)

it.effect("never publishes files that were built from another commit than the tag's", () =>
  Effect.gen(function* () {
    const { layer, state } = make({ tag: { "v0.1.0": { commit: "other", version: "0.1.0" } } })
    const error = yield* Effect.flip(Publish(release).pipe(Effect.provide(layer)))
    expect(error.message).toContain("another commit")
    expect((yield* state).log).toEqual([])
  })
)

it("accepts exactly the files of a release", () => {
  const all = [
    "Find3r-0.1.0-macos-arm64.zip",
    "find3r-server-0.1.0-linux-arm64.tar.gz",
    "find3r-server-0.1.0-linux-x64.tar.gz"
  ]
  const problem = (version: string, name: ReadonlyArray<string>) => ArchiveProblem(version, name, { windows: false })
  expect(problem("0.1.0", all)).toBeUndefined()
  expect(problem("0.1.0", all.slice(1))).toBe("Missing: Find3r-0.1.0-macos-arm64.zip.")
  expect(problem("0.1.0", [...all, "notes.txt"])).toBe("Unexpected: notes.txt.")
  expect(problem("0.2.0", all)).toContain("Missing")

  const windows = "Find3r-0.1.0-windows-x64.zip"
  expect(problem("0.1.0", [...all, windows])).toBe(`Unexpected: ${windows}.`)
  expect(ArchiveProblem("0.1.0", all, { windows: true })).toBe(`Missing: ${windows}.`)
  expect(ArchiveProblem("0.1.0", [...all, windows], { windows: true })).toBeUndefined()
})

it.effect("reads the switch of the Windows archive, and refuses one it does not understand", () =>
  Effect.gen(function* () {
    expect(yield* ReadSwitch('{ "windows": true }')).toEqual({ windows: true })
    for (const text of ["{}", '{ "windows": "yes" }', "windows"]) {
      expect(yield* Effect.flip(ReadSwitch(text))).toBeInstanceOf(ReleaseError)
    }
  })
)

it("says in one place whether Windows is released, and the workflows and the README follow it", () => {
  const { windows } = Effect.runSync(ReadSwitch(readFileSync(SwitchFile, "utf8")))
  const release = readFileSync(".github/workflows/release.yml", "utf8")
  expect(release).toContain("windows: ${{ needs.plan.outputs.windows == 'true' }}")
  expect(release).toContain("windows_archive: ${{ needs.plan.outputs.windows == 'true' }}")
  const build = readFileSync(".github/workflows/build.yml", "utf8")
  expect(build).toContain("(needs.windows.result == 'success' || !inputs.windows_archive)")

  const readme = readFileSync("README.md", "utf8")
  expect(readme.includes("| `Find3r-<version>-windows-x64.zip` |")).toBe(windows)
  expect(readme.includes("Not in a release yet")).toBe(!windows)
})

it("writes sums in the format sha256sum reads", () => {
  expect(
    SumOf([
      { name: "b.zip", sum: "22" },
      { name: "a.zip", sum: "11" }
    ])
  ).toBe("11  a.zip\n22  b.zip\n")
})

const changelog = `# @homelab/find3r

## 0.10.0

### Minor Changes

- abc1234: Newer.

## 0.1.0

### Minor Changes

- def5678: Older, with a line
  ## that looks like a heading

### Patch Changes

- 1234567: Last.
`

const multiChangelog = `# @homelab/find3r

## 0.1.4

### Patch Changes

- d444444: Fourth.

## 0.1.3

### Patch Changes

- c333333: Third.

## 0.1.2

### Minor Changes

- b222222: Second.

## 0.1.1

### Patch Changes

- a111111: First.
`

it.effect(
  "takes one version's notes when the version before was published, and rolls in all skipped sections otherwise",
  () =>
    Effect.gen(function* () {
      // When the version immediately before (0.1.0) was published, output equals today's single-section body.
      expect(yield* NoteOf(changelog, "0.10.0", ["v0.1.0"])).toBe("### Minor Changes\n\n- abc1234: Newer.\n")
      expect(yield* NoteOf(changelog, "0.1.0", [])).toBe(
        "### Minor Changes\n\n- def5678: Older, with a line\n  ## that looks like a heading\n\n### Patch Changes\n\n- 1234567: Last.\n"
      )
      expect((yield* Effect.flip(NoteOf(changelog, "0.1", []))).message).toContain("CHANGELOG.md")

      // One skipped version (0.1.2 skipped, 0.1.1 published -> 0.1.3 includes 0.1.3 and 0.1.2, stops before 0.1.1).
      expect(yield* NoteOf(multiChangelog, "0.1.3", ["v0.1.1"])).toBe(
        "### Patch Changes\n\n- c333333: Third.\n\n## 0.1.2\n\n### Minor Changes\n\n- b222222: Second.\n"
      )

      // Multiple skipped versions (0.1.2 and 0.1.3 skipped, 0.1.1 published -> 0.1.4 includes 0.1.4, 0.1.3, 0.1.2).
      expect(yield* NoteOf(multiChangelog, "0.1.4", ["v0.1.1"])).toBe(
        "### Patch Changes\n\n- d444444: Fourth.\n\n## 0.1.3\n\n### Patch Changes\n\n- c333333: Third.\n\n## 0.1.2\n\n### Minor Changes\n\n- b222222: Second.\n"
      )

      // When 0.1.3 was published, 0.1.4 includes only 0.1.4 (identical to today); non-semver tags are ignored.
      expect(yield* NoteOf(multiChangelog, "0.1.4", ["nightly", "vbad", "v0.1.1", "v0.1.3", "v0.1.0"])).toBe(
        "### Patch Changes\n\n- d444444: Fourth.\n"
      )

      // Recovering an older release (0.1.2) when a higher one (0.1.4) is already published ignores higher tags.
      expect(yield* NoteOf(multiChangelog, "0.1.2", ["v0.1.1", "v0.1.4"])).toBe(
        "### Minor Changes\n\n- b222222: Second.\n"
      )
    })
)

it("lists the notes of the newest version in one order on every machine", () => {
  const first = "- f1ce4d1: Open in App keeps your work.\n  It says so.\n\n  A second paragraph."
  const second = "- bc14e79: Weak ETags work."
  const old = "## 0.1.1\n\n### Patch Changes\n\n- zzzzzzz: Last.\n- aaaaaaa: First.\n"
  const one = `# find3r\n\n## 0.2.0\n\n### Minor Changes\n\n- a9386a9: Views.\n\n### Patch Changes\n\n${first}\n${second}\n\n${old}`
  const other = `# find3r\n\n## 0.2.0\n\n### Minor Changes\n\n- a9386a9: Views.\n\n### Patch Changes\n\n${second}\n${first}\n\n${old}`

  // Whatever order the files were read in, the text is the same, and an older version keeps its own order.
  expect(SortNote(one)).toBe(other)
  expect(SortNote(other)).toBe(other)
  expect(SortNote("# find3r\n")).toBe("# find3r\n")
  expect(SortNote("## 0.1.0\n\n### Patch Changes\n\n- b: Two.\n- a: One.")).toBe(
    "## 0.1.0\n\n### Patch Changes\n\n- a: One.\n- b: Two."
  )
})
