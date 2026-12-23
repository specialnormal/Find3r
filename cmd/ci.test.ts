import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

import {
  CheckThreshold,
  CiError,
  IsVersionPull,
  MergeCoverage,
  ScopeOf,
  ShardFile,
  type CoverageFile,
  type CoverageReport
} from "./ci"

const all = { check: true, smoke: true, server: true, mac: true }
const none = { check: false, smoke: false, server: false, mac: false }

it("skips every build job for documentation, plans and changesets", () => {
  expect(
    ScopeOf([
      "README.md",
      "RULES.md",
      "PROJECT.md",
      "AGENTS.md",
      "CLAUDE.md",
      "CHANGELOG.md",
      "docs/screenshot/column.png",
      "plan/spec/finder/spec.md",
      ".agents/skills/tdd/SKILL.md",
      ".claude/skills/foo.md",
      ".changeset/fix-something.md",
      ".gitignore",
      "app/desktop/gpui/README.md",
      "app/desktop/gpui/RULES.md",
      "app/desktop/gpui/.gitignore"
    ])
  ).toEqual(none)
})

it("runs everything for an empty diff, workflows, root manifests or any unknown path", () => {
  expect(ScopeOf([])).toEqual(all)
  expect(ScopeOf(["README.md", "unknown-file.txt"])).toEqual(all)
  expect(ScopeOf(["brand-new-folder/a.ts"])).toEqual(all)
  expect(ScopeOf([".github/workflows/ci.yml"])).toEqual(all)
  expect(ScopeOf([".github/actions/prepare/action.yml"])).toEqual(all)
  expect(ScopeOf(["package.json"])).toEqual(all)
  expect(ScopeOf(["bun.lock"])).toEqual(all)
  expect(ScopeOf(["tsconfig.json"])).toEqual(all)
  expect(ScopeOf(["LICENSE"])).toEqual(all)
  expect(ScopeOf(["cmd/release.ts"])).toEqual(all)
  expect(ScopeOf(["cmd/ci.ts"])).toEqual(all)
})

it("skips Mac when only web, client, api or Docker files change", () => {
  expect(ScopeOf(["app/web/main.ts", "client/usecase/finder.usecase.ts", "app/api/main.bun.ts"])).toEqual({
    check: true,
    smoke: true,
    server: true,
    mac: false
  })
  expect(ScopeOf(["deploy/Dockerfile", "deploy/smoke.sh", "deploy/remote.compose.yaml", ".dockerignore"])).toEqual({
    check: false,
    smoke: true,
    server: false,
    mac: false
  })
  expect(ScopeOf(["cmd/smoke.bun.ts"])).toEqual({
    check: true,
    smoke: true,
    server: false,
    mac: false
  })
  expect(ScopeOf(["deploy/server.sh"])).toEqual({
    check: false,
    smoke: false,
    server: true,
    mac: false
  })
})

it("runs only Mac when Rust desktop or Mac packaging files change", () => {
  expect(
    ScopeOf([
      "app/desktop/gpui/src/finder.rs",
      "app/desktop/gpui/Cargo.toml",
      "deploy/gpui.sh",
      "deploy/mac.sh",
      "deploy/icon.svg",
      "deploy/notice/crate/blade.txt"
    ])
  ).toEqual({ check: false, smoke: false, server: false, mac: true })
  expect(ScopeOf(["app/desktop/main.bun.ts", "app/desktop/frame/app-status.in.ndjson"])).toEqual({
    check: true,
    smoke: false,
    server: false,
    mac: true
  })
})

it("runs everything when shared, server or shared notice files change", () => {
  expect(ScopeOf(["server/usecase/job.usecase.ts"])).toEqual(all)
  expect(ScopeOf(["shared/dto/finder.dto.ts"])).toEqual(all)
  expect(ScopeOf(["cmd/notice.ts"])).toEqual(all)
  expect(ScopeOf(["deploy/notice/bun-1.5.0.txt"])).toEqual({ check: false, smoke: true, server: true, mac: true })
})

it("runs only check for unit tests, memory doubles and lint rules", () => {
  expect(
    ScopeOf([
      "server/usecase/work.usecase.test.ts",
      "server/adapter/s3.memory.adapter.ts",
      "lint/policy.ts",
      "oxlint.config.ts",
      "oxfmt.config.ts",
      "vitest.config.ts"
    ])
  ).toEqual({ check: true, smoke: false, server: false, mac: false })
  expect(ScopeOf(["server/adapter/file.suite.adapter.ts"])).toEqual({
    check: true,
    smoke: true,
    server: false,
    mac: false
  })
  expect(ScopeOf(["cmd/adapter.bun.test.ts"])).toEqual({
    check: true,
    smoke: true,
    server: false,
    mac: false
  })
})

it("unions scopes across mixed paths", () => {
  expect(ScopeOf(["app/web/main.ts", "app/desktop/gpui/src/window.rs"])).toEqual(all)
  expect(ScopeOf(["README.md", "deploy/server.sh"])).toEqual({
    check: false,
    smoke: false,
    server: true,
    mac: false
  })
})

it("distributes heavy test files across distinct shards and covers every file once", () => {
  const input = [
    { path: "a.test.ts", weight: 100 },
    { path: "work.test.ts", weight: 60_000 },
    { path: "transfer.test.ts", weight: 40_000 },
    { path: "listing.test.ts", weight: 28_000 },
    { path: "b.test.ts", weight: 5_000 },
    { path: "c.test.ts", weight: 5_000 }
  ]
  const shard = [1, 2, 3].map((index) => ShardFile(input, index, 3))
  expect(shard.flat().toSorted()).toEqual(input.map(({ path }) => path).toSorted())
  expect(shard[0]).toContain("work.test.ts")
  expect(shard[1]).toContain("transfer.test.ts")
  expect(shard[2]).toContain("listing.test.ts")
  expect(shard[0]).not.toContain("transfer.test.ts")
  expect(shard[1]).not.toContain("listing.test.ts")
  expect(ShardFile([], 1, 3)).toEqual([])
})

it("recognises a genuine version pull request and rejects anything else", () => {
  const valid = {
    file: [
      { status: "M", path: "package.json" },
      { status: "M", path: "CHANGELOG.md" },
      { status: "D", path: ".changeset/feat-one.md" }
    ],
    baseVersion: "0.1.1",
    headVersion: "0.2.0",
    hasNote: true
  }
  expect(IsVersionPull(valid)).toBe(true)
  expect(
    IsVersionPull({
      ...valid,
      file: [
        { status: "M", path: "package.json" },
        { status: "A", path: "CHANGELOG.md" },
        { status: "D", path: ".changeset/feat-one.md" }
      ]
    })
  ).toBe(true)
  expect(IsVersionPull({ ...valid, file: [] })).toBe(false)
  expect(IsVersionPull({ ...valid, file: [...valid.file, { status: "M", path: "server/a.ts" }] })).toBe(false)
  expect(
    IsVersionPull({
      ...valid,
      file: [
        { status: "A", path: "package.json" },
        { status: "M", path: "CHANGELOG.md" },
        { status: "D", path: ".changeset/feat-one.md" }
      ]
    })
  ).toBe(false)
  expect(
    IsVersionPull({
      ...valid,
      file: [
        { status: "M", path: "package.json" },
        { status: "D", path: "CHANGELOG.md" },
        { status: "D", path: ".changeset/feat-one.md" }
      ]
    })
  ).toBe(false)
  expect(IsVersionPull({ ...valid, headVersion: "0.1.1" })).toBe(false)
  expect(IsVersionPull({ ...valid, headVersion: "0.1.0" })).toBe(false)
  expect(IsVersionPull({ ...valid, headVersion: "not-semver" })).toBe(false)
  expect(IsVersionPull({ ...valid, headVersion: "0.10.0", baseVersion: "0.2.0" })).toBe(true)
  expect(IsVersionPull({ ...valid, hasNote: false })).toBe(false)
  // Adding a changeset instead of consuming one is not a version PR.
  expect(
    IsVersionPull({
      ...valid,
      file: [
        { status: "M", path: "package.json" },
        { status: "M", path: "CHANGELOG.md" },
        { status: "A", path: ".changeset/new.md" }
      ]
    })
  ).toBe(false)
  expect(
    IsVersionPull({
      ...valid,
      file: [
        { status: "M", path: "package.json" },
        { status: "M", path: "CHANGELOG.md" }
      ]
    })
  ).toBe(false)
})

const file = (
  s: Record<string, number>,
  f: Record<string, number>,
  b: Record<string, ReadonlyArray<number>>
): CoverageFile => ({
  path: "/repo/a.ts",
  statementMap: {
    "0": { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } },
    "1": { start: { line: 2, column: 0 }, end: { line: 2, column: 10 } },
    "2": { start: { line: 2, column: 11 }, end: { line: 2, column: 20 } }
  },
  fnMap: { "0": { name: "fn", line: 1 } },
  branchMap: { "0": { line: 2 } },
  s,
  f,
  b
})

it.effect("merges shard coverage reports and checks one combined 90% gate", () =>
  Effect.gen(function* () {
    const emptyFile: CoverageFile = {
      path: "/repo/empty.ts",
      statementMap: {},
      fnMap: {},
      branchMap: {},
      s: {},
      f: {},
      b: {}
    }
    const first: CoverageReport = {
      "/repo/a.ts": file({ "0": 1, "1": 0, "2": 0 }, { "0": 1 }, { "0": [1, 0] }),
      "/repo/empty.ts": emptyFile
    }
    const second: CoverageReport = {
      "/repo/a.ts": file({ "0": 0, "1": 2, "2": 1 }, { "0": 0 }, { "0": [0, 3], "1": [1] })
    }
    const merged = yield* MergeCoverage([first, second])
    const summary = yield* CheckThreshold(merged, 90)
    expect(summary).toEqual({
      statement: 100,
      branch: 100,
      function: 100,
      line: 100
    })

    const emptyOnly = yield* MergeCoverage([{ "/repo/empty.ts": emptyFile }])
    expect(yield* CheckThreshold(emptyOnly, 90)).toEqual({
      statement: 100,
      branch: 100,
      function: 100,
      line: 100
    })

    const partial = yield* MergeCoverage([first])
    const error = yield* Effect.flip(CheckThreshold(partial, 90))
    expect(error).toBeInstanceOf(CiError)
    expect(error.message).toContain("statements")
    expect(error.message).toContain("branches")
    expect(error.message).toContain("lines")
  })
)

it.effect("fails when merging zero coverage reports", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(MergeCoverage([]))
    expect(error.message).toContain("No coverage")
  })
)
