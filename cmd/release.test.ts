import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Ref } from "effect"

import {
  ArchiveProblem,
  Forge,
  NoteOf,
  OpenVersion,
  Plan,
  Publish,
  ReleaseAction,
  ReleaseError,
  RunOutcome,
  RunState,
  SumOf,
  type Draft,
  type Tagged,
  type VerifiedRun
} from "./release"

interface Remote {
  readonly main: string
  readonly tag: Readonly<Record<string, Tagged>>
  readonly release: ReadonlyArray<Draft>
  readonly verified: Readonly<Record<string, VerifiedRun>>
  readonly outcome: Readonly<Record<number, RunOutcome>>
  readonly log: ReadonlyArray<string>
}

const empty: Remote = { main: "base", tag: {}, release: [], verified: {}, outcome: {}, log: [] }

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
      tag: (name) => Effect.map(Ref.get(state), ({ tag }) => Option.fromNullishOr(tag[name])),
      release: Effect.map(Ref.get(state), ({ release }) => release),
      verifiedRun: (tree) => Effect.map(Ref.get(state), ({ verified }) => Option.fromNullishOr(verified[tree])),
      awaitRun: (id) => Effect.map(Ref.get(state), ({ outcome }) => outcome[id] ?? RunOutcome.FAILED),
      openVersionPull: ({ branch, version }) => act(`open:${branch}:${version}`, () => ({})),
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

const tagged = { "v0.1.0": { commit: "base", version: "0.1.0" } }
const published = [{ id: 1, tag: "v0.1.0", draft: false }]

const plan = (
  start: Partial<Remote>,
  input: {
    readonly current?: string
    readonly hasNote?: boolean
    readonly cacheWarm?: boolean
    readonly next?: string | undefined
  } = {}
) =>
  Plan({
    base: "base",
    tree: "tree-hash",
    current: input.current ?? "0.1.0",
    hasNote: input.hasNote ?? true,
    cacheWarm: input.cacheWarm ?? true,
    next: Option.fromNullishOr(input.next)
  }).pipe(Effect.provide(make(start).layer))

it.effect("does nothing when the current version is already published and no changeset is waiting", () =>
  Effect.gen(function* () {
    expect(yield* plan({ release: published })).toEqual({
      action: ReleaseAction.NOTHING,
      version: "0.1.0",
      runId: Option.none(),
      followUp: false
    })
  })
)

it.effect("does nothing when no changelog entry exists yet and no changeset is waiting", () =>
  Effect.gen(function* () {
    expect(yield* plan({}, { hasNote: false })).toEqual({
      action: ReleaseAction.NOTHING,
      version: "0.1.0",
      runId: Option.none(),
      followUp: false
    })
  })
)

it.effect("plans a version pull request when pending changesets bump the version", () =>
  Effect.gen(function* () {
    expect(yield* plan({ release: published }, { next: "0.2.0" })).toEqual({
      action: ReleaseAction.VERSION,
      version: "0.2.0",
      runId: Option.none(),
      followUp: false
    })
  })
)

it.effect("yields cleanly when main has moved before opening a version pull request", () =>
  Effect.gen(function* () {
    expect(yield* plan({ main: "later", release: published }, { next: "0.2.0" })).toEqual({
      action: ReleaseAction.NOTHING,
      version: "0.1.0",
      runId: Option.none(),
      followUp: false
    })
  })
)

it.effect("refuses to plan a version pull request when the target tag already exists", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      plan({ release: published, tag: { "v0.2.0": { commit: "other", version: "0.2.0" } } }, { next: "0.2.0" })
    )
    expect(error.message).toContain("v0.2.0 already exists")
  })
)

it.effect("plans a full build and publish when main holds an unpublished version with no verified run", () =>
  Effect.gen(function* () {
    expect(yield* plan({ main: "later" })).toEqual({
      action: ReleaseAction.PUBLISH,
      version: "0.1.0",
      runId: Option.none(),
      followUp: false
    })
  })
)

it.effect("reuses a completed green merge_group run with an identical tree hash when main cache is warm", () =>
  Effect.gen(function* () {
    const verified = { "tree-hash": { id: 42, state: RunState.SUCCESS } }
    expect(yield* plan({ verified })).toEqual({
      action: ReleaseAction.PUBLISH,
      version: "0.1.0",
      runId: Option.some(42),
      followUp: false
    })
    // When main lacks the Cargo cache for this Cargo.lock, rebuild once on main to warm it for future PRs.
    expect(yield* plan({ verified }, { cacheWarm: false })).toEqual({
      action: ReleaseAction.PUBLISH,
      version: "0.1.0",
      runId: Option.none(),
      followUp: false
    })
  })
)

it.effect("awaits an active merge_group run and handles success, cancellation and failure", () =>
  Effect.gen(function* () {
    const verified = { "tree-hash": { id: 77, state: RunState.ACTIVE } }
    expect(yield* plan({ verified, outcome: { 77: RunOutcome.SUCCESS } })).toEqual({
      action: ReleaseAction.PUBLISH,
      version: "0.1.0",
      runId: Option.some(77),
      followUp: false
    })
    expect(yield* plan({ verified, outcome: { 77: RunOutcome.CANCELLED } })).toEqual({
      action: ReleaseAction.PUBLISH,
      version: "0.1.0",
      runId: Option.none(),
      followUp: false
    })
    const error = yield* Effect.flip(plan({ verified, outcome: { 77: RunOutcome.FAILED } }))
    expect(error.message).toContain("77")
  })
)

it.effect("signals followUp when main holds both an unpublished version and a batched changeset", () =>
  Effect.gen(function* () {
    const verified = { "tree-hash": { id: 42, state: RunState.SUCCESS } }
    expect(yield* plan({ verified }, { next: "0.2.0" })).toEqual({
      action: ReleaseAction.PUBLISH,
      version: "0.1.0",
      runId: Option.some(42),
      followUp: true
    })
  })
)

it.effect(
  "continues publishing on rerun when the tag already points to this commit and the release is missing or draft",
  () =>
    Effect.gen(function* () {
      const draft = [{ id: 1, tag: "v0.1.0", draft: true }]
      expect(yield* plan({ main: "later", tag: tagged, release: draft })).toEqual({
        action: ReleaseAction.PUBLISH,
        version: "0.1.0",
        runId: Option.none(),
        followUp: false
      })
    })
)

it.effect("refuses an unpublished version whose tag already points to other work", () =>
  Effect.gen(function* () {
    const other = { "v0.1.0": { commit: "other", version: "0.1.0" } }
    const error = yield* Effect.flip(plan({ tag: other }))
    expect(error.message).toContain("v0.1.0 already exists")

    const wrong = { "v0.1.0": { commit: "base", version: "0.0.9" } }
    const mismatch = yield* Effect.flip(plan({ tag: wrong }))
    expect(mismatch.message).toContain("v0.1.0 already exists")
  })
)

it.effect("opens a version pull request only while main has not moved and the tag is free", () =>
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

    const taken = make({ tag: { "v0.2.0": { commit: "other", version: "0.2.0" } } })
    const error = yield* Effect.flip(
      OpenVersion({ base: "base", branch: "release/version", version: "0.2.0", note: "notes" }).pipe(
        Effect.provide(taken.layer)
      )
    )
    expect(error.message).toContain("v0.2.0 already exists")
  })
)

const release = { commit: "base", version: "0.1.0", note: "note.md", file: ["a.zip"] }

it.effect("pushes only the tag first and publishes last without pushing to main", () =>
  Effect.gen(function* () {
    const { layer, state } = make({})
    yield* Publish(release).pipe(Effect.provide(layer))
    const { log, main, tag } = yield* state
    expect({ log, main, tag }).toEqual({ log: ["pushTag", "publish"], main: "base", tag: tagged })
  })
)

it.effect("publishes nothing when pushing the tag is refused", () =>
  Effect.gen(function* () {
    const { layer, state } = make({}, "pushTag")
    yield* Effect.flip(Publish(release).pipe(Effect.provide(layer)))
    expect((yield* state).log).toEqual([])
  })
)

it.effect("a second try continues after the tag push and removes the draft an earlier one left", () =>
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
  expect(ArchiveProblem("0.1.0", all)).toBeUndefined()
  expect(ArchiveProblem("0.1.0", all.slice(1))).toBe("Missing: Find3r-0.1.0-macos-arm64.zip.")
  expect(ArchiveProblem("0.1.0", [...all, "notes.txt"])).toBe("Unexpected: notes.txt.")
  expect(ArchiveProblem("0.2.0", all)).toContain("Missing")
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

it.effect("takes one version's notes from the changelog", () =>
  Effect.gen(function* () {
    expect(yield* NoteOf(changelog, "0.10.0")).toBe("### Minor Changes\n\n- abc1234: Newer.\n")
    expect(yield* NoteOf(changelog, "0.1.0")).toBe(
      "### Minor Changes\n\n- def5678: Older, with a line\n  ## that looks like a heading\n\n### Patch Changes\n\n- 1234567: Last.\n"
    )
    expect((yield* Effect.flip(NoteOf(changelog, "0.1"))).message).toContain("CHANGELOG.md")
  })
)
