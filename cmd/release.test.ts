import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Ref } from "effect"

import {
  ArchiveProblem,
  Forge,
  NoteOf,
  Plan,
  Publish,
  ReleaseAction,
  ReleaseError,
  SumOf,
  type Draft,
  type Tagged
} from "./release"

interface Remote {
  readonly main: string
  readonly tag: Readonly<Record<string, Tagged>>
  readonly release: ReadonlyArray<Draft>
  readonly log: ReadonlyArray<string>
}

const empty: Remote = { main: "base", tag: {}, release: [], log: [] }

/** A repository host in memory. `break` names the one call that fails. */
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
      push: ({ commit, tag }) =>
        act("push", (remote) => ({
          main: commit,
          tag: { ...remote.tag, [tag]: { commit, parent: remote.main, version: tag.slice(1) } }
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

const tagged = { "v0.1.0": { commit: "made", parent: "base", version: "0.1.0" } }
const done = [{ id: 1, tag: "v0.1.0", draft: false }]
const plan = (start: Partial<Remote>, next: string | undefined) =>
  Plan({ base: "base", next: Option.fromNullishOr(next) }).pipe(Effect.provide(make(start).layer))

it.effect("does nothing without a new version", () =>
  Effect.gen(function* () {
    expect(yield* plan({}, undefined)).toEqual({ action: ReleaseAction.NOTHING, commit: Option.none() })
  })
)

it.effect("builds a new version when main is still where the run began", () =>
  Effect.gen(function* () {
    expect(yield* plan({}, "0.1.0")).toEqual({ action: ReleaseAction.BUILD, commit: Option.none() })
  })
)

it.effect("stops when main has moved, so that the newer run releases", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(plan({ main: "later" }, "0.1.0"))
    expect(error.message).toContain("main has moved")
  })
)

it.effect("a rerun rebuilds the tagged commit while its release is missing or only a draft", () =>
  Effect.gen(function* () {
    const again = { action: ReleaseAction.BUILD, commit: Option.some("made") }
    expect(yield* plan({ main: "made", tag: tagged }, "0.1.0")).toEqual(again)
    // Later work on main does not matter any more: this version is already tagged.
    expect(yield* plan({ main: "later", tag: tagged }, "0.1.0")).toEqual(again)
    const draft = [{ id: 1, tag: "v0.1.0", draft: true }]
    expect(yield* plan({ main: "made", tag: tagged, release: draft }, "0.1.0")).toEqual(again)
  })
)

it.effect("a rerun of a finished release does nothing", () =>
  Effect.gen(function* () {
    const result = yield* plan({ main: "made", tag: tagged, release: done }, "0.1.0")
    expect(result.action).toBe(ReleaseAction.NOTHING)
  })
)

it.effect("refuses a version whose tag was made from other work", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      plan({ tag: { "v0.1.0": { commit: "other", parent: "older", version: "0.1.0" } } }, "0.1.0")
    )
    expect(error.message).toContain("v0.1.0 already exists")
  })
)

const release = { commit: "made", version: "0.1.0", note: "note.md", file: ["a.zip"] }

it.effect("pushes first and publishes last", () =>
  Effect.gen(function* () {
    const { layer, state } = make({})
    yield* Publish(release).pipe(Effect.provide(layer))
    const { log, main, tag } = yield* state
    expect({ log, main, tag }).toEqual({ log: ["push", "publish"], main: "made", tag: tagged })
  })
)

it.effect("publishes nothing when the push is refused", () =>
  Effect.gen(function* () {
    const { layer, state } = make({}, "push")
    yield* Effect.flip(Publish(release).pipe(Effect.provide(layer)))
    expect((yield* state).log).toEqual([])
  })
)

it.effect("a second try continues after the push and removes the draft an earlier one left", () =>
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

it.effect("refuses a tag whose commit holds another version", () =>
  Effect.gen(function* () {
    const wrong = { "v0.1.0": { commit: "made", parent: "base", version: "0.0.9" } }
    const error = yield* Effect.flip(plan({ main: "made", tag: wrong }, "0.1.0"))
    expect(error.message).toContain("v0.1.0 already exists")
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
    // Compared as numbers: 0.10.0 is above 0.1.0 and 0.0.10 is below it.
    expect(yield* recover({ id: 3, tag: "v0.10.0", draft: false })).toEqual(["publish as older"])
    expect(yield* recover({ id: 3, tag: "v0.0.10", draft: false })).toEqual(["publish"])
    expect(yield* recover({ id: 3, tag: "v0.2.0", draft: true })).toEqual(["publish"])
    expect(yield* recover({ id: 3, tag: "nightly", draft: false })).toEqual(["publish"])
  })
)

it.effect("never publishes files that were built from another commit than the tag's", () =>
  Effect.gen(function* () {
    const { layer, state } = make({ tag: { "v0.1.0": { commit: "other", parent: "base", version: "0.1.0" } } })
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
