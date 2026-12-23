import { existsSync, readdirSync, readFileSync } from "node:fs"
import { posix } from "node:path"

import { expect, it } from "@effect/vitest"
import { createCoverageMap } from "@vitest/istanbul-lib-coverage"
import { Effect } from "effect"

import {
  BuildImportGraph,
  CheckVersionChange,
  CiError,
  IsReleaseInput,
  IsSemverAbove,
  NeedsVersionTrial,
  PlanScope,
  ShardFile,
  VerifyCoverageMap,
  VerifyShardUnion
} from "./ci"

const readRepoFile = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8") : undefined)

const walkFiles = (folder: string): ReadonlyArray<string> => {
  if (!existsSync(folder)) return []
  const out: string[] = []
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const full = posix.join(folder, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else out.push(full)
  }
  return out
}

const buildRepoGraph = () => BuildImportGraph(readRepoFile)

const allSlow = { test: true, smoke: true, server: true, mac: true }
const noSlow = { test: false, smoke: false, server: false, mac: false }

it("skips slow jobs only for plain prose docs and changesets when main's Gate is verified", () => {
  const graph = buildRepoGraph()
  expect(
    PlanScope({
      changed: [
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
        "app/desktop/gpui/README.md",
        "app/desktop/gpui/RULES.md"
      ],
      baseVerified: true,
      graph
    })
  ).toEqual(noSlow)
})

it("runs every slow job when main's base commit has no verified Gate", () => {
  const graph = buildRepoGraph()
  expect(PlanScope({ changed: ["README.md"], baseVerified: false, graph })).toEqual(allSlow)
  expect(PlanScope({ changed: ["app/web/main.ts"], baseVerified: false, graph })).toEqual(allSlow)
})

it("runs everything for empty diff, workflows, .gitignore, manifests, code/config under docs/plan, or unknown paths", () => {
  const graph = buildRepoGraph()
  for (const path of [
    ".github/workflows/ci.yml",
    ".github/actions/prepare/action.yml",
    ".gitignore",
    "package.json",
    "bun.lock",
    "tsconfig.json",
    "LICENSE",
    "cmd/release.ts",
    "cmd/ci.ts",
    "docs/example.json",
    "docs/config.yaml",
    "plan/sample.ts",
    "unknown-file.txt",
    "brand-new-folder/a.ts"
  ]) {
    expect(PlanScope({ changed: [path], baseVerified: true, graph }), path).toEqual(allSlow)
  }
  expect(PlanScope({ changed: [], baseVerified: true, graph })).toEqual(allSlow)
})

it("derives cmd/fence.ts as affecting smoke via cmd/origin.bun.ts and deploy/notice as affecting unit tests", () => {
  const graph = buildRepoGraph()
  expect(PlanScope({ changed: ["cmd/fence.ts"], baseVerified: true, graph })).toEqual({
    test: true,
    smoke: true,
    server: false,
    mac: false
  })
  expect(PlanScope({ changed: ["deploy/notice/crate/lyon.txt"], baseVerified: true, graph })).toEqual({
    test: true,
    smoke: true,
    server: false,
    mac: true
  })
  expect(PlanScope({ changed: ["deploy/notice/bun-1.5.0.txt"], baseVerified: true, graph })).toEqual({
    test: true,
    smoke: true,
    server: true,
    mac: true
  })
})

it("skips Mac for web/client/api/Docker changes and skips server/smoke for Rust-only changes", () => {
  const graph = buildRepoGraph()
  expect(
    PlanScope({
      changed: ["app/web/main.ts", "client/usecase/finder.usecase.ts", "app/api/main.bun.ts"],
      baseVerified: true,
      graph
    })
  ).toEqual({ test: true, smoke: true, server: true, mac: false })

  expect(
    PlanScope({
      changed: ["app/desktop/gpui/src/finder.rs", "app/desktop/gpui/Cargo.toml", "deploy/gpui.sh", "deploy/mac.sh"],
      baseVerified: true,
      graph
    })
  ).toEqual({ test: false, smoke: false, server: false, mac: true })
})

it("has both apps judged when the parity check or what it plays changes", () => {
  const graph = buildRepoGraph()
  const parity = [...walkFiles("cmd").filter((path) => path.startsWith("cmd/parity")), ...walkFiles("app/parity")]
  expect(parity).toEqual(
    expect.arrayContaining(["cmd/parity-check.bun.ts", "cmd/parity-web.test.ts", "app/parity/scenario.json"])
  )
  for (const path of [...parity, "app/parity/new.json"]) {
    expect(PlanScope({ changed: [path], baseVerified: true, graph }), path).toEqual({
      test: true,
      smoke: false,
      server: false,
      mac: true
    })
  }
})

it("judges each half of the parity check in the job that can play it", () => {
  const build = readFileSync(".github/workflows/build.yml", "utf8")
  const job = (name: string) => new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z]+:\\n|$)`).exec(build)?.[1] ?? ""
  expect(job("test")).toContain("run: bun run check:parity web")
  expect(job("mac")).toMatch(/- run: cargo test .*\n\s+- run: bun run check:parity mac\n/)
})

it("lets no pull request from a fork ask for our own Mac", () => {
  const build = readFileSync(".github/workflows/build.yml", "utf8")
  const runner = /\n  mac:\n[\s\S]*?runs-on: ([^\n]*(?:\n {6,}[^\n]*)*)/.exec(build)?.[1]?.replace(/\s+/g, " ")
  expect(runner).toBe(
    ">- ${{ (github.event_name != 'pull_request' || " +
      "github.event.pull_request.head.repo.full_name == github.repository) && vars.FIND3R_MAC_RUNNER || 'macos-15' }}"
  )
})

it("classifies every file imported or read by real tests and scripts as affecting that job", () => {
  const graph = buildRepoGraph()
  const expectAffects = (path: string, job: keyof typeof allSlow) => {
    const scope = PlanScope({ changed: [path], baseVerified: true, graph })
    expect(scope[job], `${path} must trigger ${job}`).toBe(true)
  }

  // Every transitive import of smoke entrypoints and live tests must trigger smoke.
  for (const path of graph.smoke) expectAffects(path, "smoke")
  // Every file COPY'd into deploy/Dockerfile must trigger smoke.
  for (const path of [
    "package.json",
    "bun.lock",
    "tsconfig.json",
    "LICENSE",
    "cmd/build-web.bun.ts",
    "cmd/notice.bun.ts",
    "cmd/notice.ts",
    ...walkFiles("deploy/notice"),
    "deploy/Dockerfile",
    "deploy/smoke.sh",
    "deploy/remote.compose.yaml",
    ".dockerignore"
  ]) {
    expectAffects(path, "smoke")
  }

  // Every transitive import of server/web entrypoints and deploy/server.sh inputs must trigger server.
  for (const path of graph.server) expectAffects(path, "server")
  for (const path of [
    "deploy/server.sh",
    "LICENSE",
    "package.json",
    "bun.lock",
    "tsconfig.json",
    ...walkFiles("deploy/notice").filter((one) => /bun-[^/]+\.txt$/.test(one))
  ]) {
    expectAffects(path, "server")
  }

  // Every transitive import of Mac helper/notice and deploy/gpui.sh + mac.sh inputs must trigger mac.
  for (const path of graph.mac) expectAffects(path, "mac")
  for (const path of [
    "deploy/gpui.sh",
    "deploy/mac.sh",
    "deploy/icon.svg",
    "LICENSE",
    "package.json",
    "bun.lock",
    "tsconfig.json",
    "app/desktop/gpui/Cargo.toml",
    "app/desktop/gpui/Cargo.lock",
    ...walkFiles("app/desktop/frame"),
    ...walkFiles("deploy/notice")
  ]) {
    expectAffects(path, "mac")
  }

  // Every file read by unit tests (cmd/notice.test.ts, cmd/frame.test.ts, lint/cli.test.ts) must trigger test.
  for (const path of [
    "oxlint.config.ts",
    "tsconfig.json",
    "package.json",
    "vitest.config.ts",
    "lint/plugin.ts",
    "lint/policy.ts",
    ...walkFiles("app/desktop/frame"),
    ...walkFiles("deploy/notice")
  ]) {
    expectAffects(path, "test")
  }
})

it("retains deleted entrypoint roots in the import graph so deleting them still triggers their jobs", () => {
  const deletedGraph = BuildImportGraph(() => undefined)
  expect(PlanScope({ changed: ["cmd/seed.bun.ts"], baseVerified: true, graph: deletedGraph })).toEqual({
    test: true,
    smoke: true,
    server: false,
    mac: false
  })
  expect(PlanScope({ changed: ["cmd/smoke.bun.ts"], baseVerified: true, graph: deletedGraph })).toEqual({
    test: true,
    smoke: true,
    server: false,
    mac: false
  })
  expect(PlanScope({ changed: ["cmd/build-web.bun.ts"], baseVerified: true, graph: deletedGraph })).toEqual({
    test: true,
    smoke: true,
    server: true,
    mac: false
  })
  expect(PlanScope({ changed: ["app/desktop/main.bun.ts"], baseVerified: true, graph: deletedGraph })).toEqual({
    test: true,
    smoke: false,
    server: false,
    mac: true
  })
})

it("trials versioning for changesets, config and CHANGELOG.md without forcing a Mac build", () => {
  const graph = buildRepoGraph()
  for (const path of [".changeset/my-fix.md", ".changeset/config.json", "CHANGELOG.md", "package.json"]) {
    expect(NeedsVersionTrial([path]), path).toBe(true)
  }
  expect(NeedsVersionTrial(["README.md", "client/usecase/finder.usecase.ts"])).toBe(false)

  // Ordinary PR with code in client/ and a changeset trials versioning in plan, skips Mac and collect.
  const ordinary = ["client/usecase/finder.usecase.ts", ".changeset/my-fix.md"]
  expect(NeedsVersionTrial(ordinary)).toBe(true)
  expect(IsReleaseInput(ordinary)).toBe(false)
  expect(PlanScope({ changed: ordinary, baseVerified: true, graph })).toEqual({
    test: true,
    smoke: true,
    server: true,
    mac: false
  })
})

it("flags release inputs so PRs trial versioning and archive collection", () => {
  for (const path of [
    ".github/workflows/release.yml",
    ".github/workflows/build.yml",
    "cmd/release.ts",
    "cmd/release.bun.ts",
    "cmd/git.bun.ts",
    "cmd/notice.ts",
    "deploy/server.sh",
    "deploy/gpui.sh",
    "deploy/mac.sh",
    "deploy/notice/bun-1.5.0.txt",
    "package.json",
    "LICENSE"
  ]) {
    expect(IsReleaseInput([path]), path).toBe(true)
  }
  expect(IsReleaseInput(["README.md", "app/web/main.ts"])).toBe(false)
})

it("balances slowest test files across shards and verifies exact shard union", () => {
  const all = [
    "server/usecase/work.usecase.test.ts",
    "server/usecase/transfer.usecase.test.ts",
    "server/usecase/listing.usecase.test.ts",
    "cmd/run.test.ts",
    "cmd/reservation.test.ts",
    "cmd/wait.test.ts",
    "app/web/main.test.ts",
    "cmd/ci.test.ts",
    "cmd/release.test.ts"
  ]
  const shard = [1, 2, 3].map((index) => ShardFile(all, index, 3))
  expect(shard[0]).toContain("server/usecase/work.usecase.test.ts")
  expect(shard[1]).toContain("server/usecase/transfer.usecase.test.ts")
  expect(shard[2]).toContain("server/usecase/listing.usecase.test.ts")
  expect(shard[0]).not.toContain("server/usecase/transfer.usecase.test.ts")
  expect(shard[1]).not.toContain("server/usecase/listing.usecase.test.ts")
  expect(Effect.runSync(VerifyShardUnion(all, shard))).toBeUndefined()

  const missing = Effect.runSync(Effect.flip(VerifyShardUnion(all, [shard[0] ?? [], shard[1] ?? []])))
  expect(missing).toBeInstanceOf(CiError)
  expect(missing.message).toContain("missing")

  const duplicate = Effect.runSync(
    Effect.flip(VerifyShardUnion(all, [shard[0] ?? [], shard[1] ?? [], [...(shard[2] ?? []), all[0] ?? ""]]))
  )
  expect(duplicate).toBeInstanceOf(CiError)
  expect(duplicate.message).toContain("duplicate")

  const extra = Effect.runSync(Effect.flip(VerifyShardUnion(all, [[...all, "cmd/extra.test.ts"]])))
  expect(extra).toBeInstanceOf(CiError)
  expect(extra.message).toContain("unexpected")
})

it.effect("refuses any version decrease or non-generated version edit in package.json", () =>
  Effect.gen(function* () {
    // Unchanged version is allowed.
    expect(yield* CheckVersionChange("0.1.1", "0.1.1")).toBe("unchanged")
    // Strictly higher semver requires exact generated tree verification by caller.
    expect(yield* CheckVersionChange("0.1.1", "0.1.2")).toBe("increase")
    // Version decrease (e.g. 0.1.1 back to 0.1.0) or malformed version is always refused.
    const decrease = yield* Effect.flip(CheckVersionChange("0.1.1", "0.1.0"))
    expect(decrease).toBeInstanceOf(CiError)
    expect(decrease.message).toContain("0.1.1")
    expect(decrease.message).toContain("0.1.0")
    const malformed = yield* Effect.flip(CheckVersionChange("0.1.1", "0.1.1-beta.1"))
    expect(malformed).toBeInstanceOf(CiError)
  })
)

it("compares semantic versions numerically", () => {
  expect(IsSemverAbove("0.2.0", "0.1.1")).toBe(true)
  expect(IsSemverAbove("0.10.0", "0.2.0")).toBe(true)
  expect(IsSemverAbove("0.1.1", "0.1.1")).toBe(false)
  expect(IsSemverAbove("0.1.0", "0.1.1")).toBe(false)
  expect(IsSemverAbove("not-semver", "0.1.1")).toBe(false)
})

const makeStatements = (total: number, covered: number) => {
  const statementMap = Object.fromEntries(
    Array.from({ length: total }, (_, index) => [
      String(index),
      { start: { line: index + 1, column: 0 }, end: { line: index + 1, column: 5 } }
    ])
  )
  const s = Object.fromEntries(Array.from({ length: total }, (_, index) => [String(index), index < covered ? 1 : 0]))
  return {
    "/repo/a.ts": {
      path: "/repo/a.ts",
      statementMap,
      fnMap: {
        "0": {
          name: "f",
          decl: { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } },
          loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } },
          line: 1
        }
      },
      branchMap: {
        "0": {
          loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } },
          type: "if",
          locations: [{ start: { line: 1, column: 0 }, end: { line: 1, column: 5 } }],
          line: 1
        }
      },
      s,
      f: { "0": 1 },
      b: { "0": [1] }
    }
  }
}

it.effect("rejects 2699/2999 (89.9967%) and empty coverage maps using Istanbul and vitest.config.ts thresholds", () =>
  Effect.gen(function* () {
    // 2699 / 2999 = 89.9967% — Istanbul floors to 89.99%, which MUST fail the 90% threshold.
    const justUnder = createCoverageMap(makeStatements(2999, 2699))
    const underError = yield* Effect.flip(VerifyCoverageMap(justUnder))
    expect(underError).toBeInstanceOf(CiError)
    expect(underError.message).toContain("89.99%")

    // Exactly 2700 / 3000 = 90.00% passes.
    const exact = createCoverageMap(makeStatements(3000, 2700))
    const ok = yield* VerifyCoverageMap(exact)
    expect(ok.statements).toBe(90)

    // Empty coverage map (0 statements / "Unknown" pct) MUST fail, never pass as 100%.
    const empty = createCoverageMap({})
    const emptyError = yield* Effect.flip(VerifyCoverageMap(empty))
    expect(emptyError).toBeInstanceOf(CiError)
    expect(emptyError.message).toContain("empty")
  })
)
