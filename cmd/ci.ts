import { posix } from "node:path"

import type { CoverageMap } from "@vitest/istanbul-lib-coverage"
import { Effect, Schema } from "effect"

import type { ValueOf } from "@/shared/config/value.config"
import vitestConfig from "@/vitest.config"

export class CiError extends Schema.TaggedError<CiError>()("CiError", { message: Schema.String }) {}

export interface SlowScope {
  readonly test: boolean
  readonly smoke: boolean
  readonly server: boolean
  readonly mac: boolean
}

export interface ImportGraph {
  readonly smoke: ReadonlySet<string>
  readonly server: ReadonlySet<string>
  readonly mac: ReadonlySet<string>
}

const AllSlow: SlowScope = { test: true, smoke: true, server: true, mac: true }
const NoSlow: SlowScope = { test: false, smoke: false, server: false, mac: false }

const InertExact: ReadonlySet<string> = new Set([
  "README.md",
  "RULES.md",
  "PROJECT.md",
  "AGENTS.md",
  "CLAUDE.md",
  "CHANGELOG.md",
  "app/desktop/gpui/README.md",
  "app/desktop/gpui/RULES.md",
  "deploy/compose.yaml",
  "deploy/drive.sh",
  "deploy/large.compose.yaml",
  "deploy/large.sh",
  "deploy/live.sh",
  "deploy/page.sh"
])

const ImportPattern = /(?:from|import)\s*\(?["']([^"']+)["']\)?/g

const resolveModule = (from: string, specifier: string, readFile: (path: string) => string | undefined) => {
  let base: string | undefined
  if (specifier.startsWith("@/")) base = posix.normalize(specifier.slice(2))
  else if (specifier.startsWith("./") || specifier.startsWith("../")) base = posix.join(posix.dirname(from), specifier)
  else return
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}/index.ts`]) {
    if (readFile(candidate) !== undefined) return candidate
  }
}

/**
 * Walks static local imports from `root` files and returns every reachable repository-relative path. Roots are always
 * included even when deleted on disk so deleting an entrypoint still triggers its job.
 */
export const TraceImport = (
  root: ReadonlyArray<string>,
  readFile: (path: string) => string | undefined
): ReadonlySet<string> => {
  const seen = new Set<string>()
  const queue = [...root]
  while (queue.length > 0) {
    const current = queue.pop()
    if (!current || seen.has(current)) continue
    seen.add(current)
    const source = readFile(current)
    if (source === undefined) continue
    for (const match of source.matchAll(ImportPattern)) {
      const specifier = match[1]
      if (!specifier) continue
      const target = resolveModule(current, specifier, readFile)
      if (target && !seen.has(target)) queue.push(target)
    }
  }
  return seen
}

/** Entrypoints whose transitive local imports determine which slow CI jobs a `cmd/` or app file affects. */
export const BuildImportGraph = (readFile: (path: string) => string | undefined): ImportGraph => ({
  smoke: TraceImport(
    [
      "cmd/smoke.bun.ts",
      "cmd/seed.bun.ts",
      "cmd/adapter.bun.test.ts",
      "cmd/stop.bun.test.ts",
      "cmd/build-web.bun.ts",
      "cmd/notice.bun.ts",
      "app/api/main.bun.ts",
      "app/web/main.ts"
    ],
    readFile
  ),
  server: TraceImport(
    ["app/api/main.bun.ts", "app/web/main.ts", "cmd/build-web.bun.ts", "cmd/notice.bun.ts"],
    readFile
  ),
  mac: TraceImport(["app/desktop/main.bun.ts", "cmd/notice.bun.ts"], readFile)
})

const scopeOfPath = (path: string, graph: ImportGraph): SlowScope => {
  if (InertExact.has(path)) return NoSlow
  // Each app is judged in a job of its own, against the same scenarios and by the same rules.
  if (path.startsWith("cmd/parity") || path.startsWith("app/parity/")) {
    return { test: true, smoke: false, server: false, mac: true }
  }
  if (/^(?:docs|plan|\.agents|\.claude|\.changeset)\/.+\.(?:md|png|svg)$/.test(path)) return NoSlow

  if (
    path === "oxlint.config.ts" ||
    path === "oxfmt.config.ts" ||
    path === "vitest.config.ts" ||
    path.startsWith("lint/")
  ) {
    return { test: true, smoke: false, server: false, mac: false }
  }
  if (path === "vitest.live.config.ts" || /^cmd\/.+\.bun\.test\.ts$/.test(path)) {
    return { test: true, smoke: true, server: false, mac: false }
  }
  if (
    path === ".dockerignore" ||
    path === "deploy/Dockerfile" ||
    path === "deploy/smoke.sh" ||
    path === "deploy/remote.compose.yaml"
  ) {
    return { test: false, smoke: true, server: false, mac: false }
  }
  if (path === "deploy/server.sh") return { test: false, smoke: false, server: true, mac: false }
  if (path === "deploy/gpui.sh" || path === "deploy/mac.sh" || path === "deploy/icon.svg") {
    return { test: false, smoke: false, server: false, mac: true }
  }
  if (path.startsWith("deploy/notice/crate/")) return { test: true, smoke: true, server: false, mac: true }
  if (/^deploy\/notice\/bun-[^/]+\.txt$/.test(path)) return AllSlow

  // Test modules and memory doubles are forbidden from production imports by lint/policy.ts.
  if (
    /^(?:shared|server|client|app|cmd|lint)\/.+\.test\.tsx?$/.test(path) &&
    !path.endsWith(".bun.test.ts") &&
    !path.startsWith("app/desktop/gpui/")
  ) {
    return { test: true, smoke: false, server: false, mac: false }
  }
  if (/^(?:server|client)\/.+\.memory\.[^/]+\.ts$/.test(path)) {
    return { test: true, smoke: false, server: false, mac: false }
  }
  if (/^(?:server|client)\/.+\.suite\.[^/]+\.ts$/.test(path)) {
    return { test: true, smoke: true, server: false, mac: false }
  }

  // Browser and web-server code never enters the Mac app (enforced by lint/policy.ts and deploy/gpui.sh).
  if (path.startsWith("client/") || path.startsWith("app/web/") || path.startsWith("app/api/")) {
    return { test: true, smoke: true, server: true, mac: false }
  }

  if (path.startsWith("app/desktop/gpui/")) return { test: false, smoke: false, server: false, mac: true }
  if (path === "app/desktop/main.bun.ts" || path.startsWith("app/desktop/frame/")) {
    return { test: true, smoke: false, server: false, mac: true }
  }

  if (path.startsWith("cmd/")) {
    if (/^cmd\/(?:ci|git|release)(?:\.bun)?\.ts$/.test(path)) return AllSlow
    return {
      test: true,
      smoke: graph.smoke.has(path),
      server: graph.server.has(path),
      mac: graph.mac.has(path)
    }
  }

  // Core shared/server code, .gitignore, workflows, manifests, code under docs/plan and any unknown path run all.
  return AllSlow
}

/**
 * Computes which slow CI jobs (`test`, `smoke`, `server`, `mac`) must run. `lint`, `format` and `typecheck` always run
 * unconditionally. If the event base commit has no successful CI workflow run, or `changed` is empty, every slow job runs.
 */
export const PlanScope = (input: {
  readonly changed: ReadonlyArray<string>
  readonly baseVerified: boolean
  readonly graph: ImportGraph
}): SlowScope => {
  if (!input.baseVerified || input.changed.length === 0) return AllSlow
  let test = false
  let smoke = false
  let server = false
  let mac = false
  for (const one of input.changed) {
    const part = scopeOfPath(one, input.graph)
    test = test || part.test
    smoke = smoke || part.smoke
    server = server || part.server
    mac = mac || part.mac
    if (test && smoke && server && mac) return AllSlow
  }
  return { test, smoke, server, mac }
}

/** Whether any changed path affects archive building, notices or release workflows (forces archive collection trial). */
export const IsReleaseInput = (changed: ReadonlyArray<string>): boolean =>
  changed.some(
    (path) =>
      path.startsWith(".github/workflows/") ||
      path.startsWith(".github/actions/") ||
      /^cmd\/(?:ci|git|notice|release)(?:\.bun)?\.ts$/.test(path) ||
      path === "deploy/server.sh" ||
      path === "deploy/gpui.sh" ||
      path === "deploy/mac.sh" ||
      path.startsWith("deploy/notice/") ||
      path === "package.json" ||
      path === "LICENSE"
  )

/**
 * Whether any changed path affects `changeset version`, release notes, or archive names. Runs fast inside `plan` on
 * Linux without forcing a Mac build for ordinary PR changesets.
 */
export const NeedsVersionTrial = (changed: ReadonlyArray<string>): boolean =>
  IsReleaseInput(changed) || changed.some((path) => path.startsWith(".changeset/") || path === "CHANGELOG.md")

/** Recorded relative durations (ms) of the slowest unit test files so shards stay balanced. */
const SlowTestWeight: Readonly<Record<string, number>> = {
  "server/usecase/work.usecase.test.ts": 35_000,
  "server/usecase/transfer.usecase.test.ts": 26_000,
  "server/usecase/listing.usecase.test.ts": 8_000,
  "cmd/run.test.ts": 3_600,
  "cmd/reservation.test.ts": 3_500,
  "cmd/wait.test.ts": 2_800,
  "app/web/main.test.ts": 2_400,
  "server/adapter/s3.adapter.test.ts": 1_100,
  "server/usecase/plan.usecase.test.ts": 950,
  "cmd/metadata.test.ts": 950,
  "server/usecase/job.usecase.test.ts": 870,
  "client/usecase/reduce.usecase.test.ts": 650,
  "server/usecase/spelling.usecase.test.ts": 525
}
const DefaultTestWeight = 200

/** Greedy bin-packing of Vitest test files across `total` shards (1-indexed `index`), descending by recorded duration. */
export const ShardFile = (file: ReadonlyArray<string>, index: number, total: number): ReadonlyArray<string> => {
  const ordered = [...file].sort((left, right) => {
    const diff = (SlowTestWeight[right] ?? DefaultTestWeight) - (SlowTestWeight[left] ?? DefaultTestWeight)
    return diff !== 0 ? diff : left < right ? -1 : left > right ? 1 : 0
  })
  const bucket: Array<{ weight: number; path: string[] }> = Array.from({ length: total }, () => ({
    weight: 0,
    path: []
  }))
  for (const one of ordered) {
    let best = 0
    for (let cursor = 1; cursor < bucket.length; cursor++) {
      if ((bucket[cursor]?.weight ?? 0) < (bucket[best]?.weight ?? 0)) best = cursor
    }
    const target = bucket[best]
    if (target) {
      target.weight += SlowTestWeight[one] ?? DefaultTestWeight
      target.path.push(one)
    }
  }
  return bucket[index - 1]?.path ?? []
}

/** Verifies that the union of all shards equals `expected` with no missing, extra or duplicate test files. */
export const VerifyShardUnion = Effect.fn("Ci.verifyShardUnion")(function* (
  expected: ReadonlyArray<string>,
  shard: ReadonlyArray<ReadonlyArray<string>>
) {
  const seen = new Set<string>()
  const duplicate: string[] = []
  for (const list of shard) {
    for (const one of list) {
      if (seen.has(one)) duplicate.push(one)
      seen.add(one)
    }
  }
  if (duplicate.length > 0) {
    return yield* new CiError({ message: `Shard assignment has duplicate test files: ${duplicate.join(", ")}.` })
  }
  const expectedSet = new Set(expected)
  const missing = expected.filter((one) => !seen.has(one))
  if (missing.length > 0) {
    return yield* new CiError({ message: `Shard coverage is missing test files: ${missing.join(", ")}.` })
  }
  const extra = [...seen].filter((one) => !expectedSet.has(one))
  if (extra.length > 0) {
    return yield* new CiError({ message: `Shard coverage has unexpected test files: ${extra.join(", ")}.` })
  }
})

const Semver = /^\d+\.\d+\.\d+$/

export const IsSemverAbove = (candidate: string, base: string): boolean => {
  if (!Semver.test(candidate) || !Semver.test(base)) return false
  return candidate.localeCompare(base, "en", { numeric: true }) > 0
}

export const VersionChange = {
  UNCHANGED: "unchanged",
  INCREASE: "increase"
} as const
export type VersionChange = ValueOf<typeof VersionChange>

/**
 * Classifies a `package.json` version change between base and head. Any change that is not a strict semver increase
 * (such as a version decrease or malformed version) fails immediately.
 */
export const CheckVersionChange = Effect.fn("Ci.checkVersionChange")(function* (
  baseVersion: string,
  headVersion: string
) {
  if (headVersion === baseVersion) return VersionChange.UNCHANGED
  if (IsSemverAbove(headVersion, baseVersion)) return VersionChange.INCREASE
  return yield* new CiError({
    message: `package.json version changed from ${baseVersion} to ${headVersion}, which is not a valid semver increase.`
  })
})

const MetricKey = ["statements", "branches", "functions", "lines"] as const

const MetricTotals = Schema.Struct({
  total: Schema.Finite,
  covered: Schema.Finite,
  pct: Schema.Union([Schema.Finite, Schema.String])
})

export const CoverageSummaryFile = Schema.fromJsonString(
  Schema.Struct({
    total: Schema.Struct({
      statements: MetricTotals,
      branches: MetricTotals,
      functions: MetricTotals,
      lines: MetricTotals
    })
  })
)

/**
 * Verifies an Istanbul summary object against the thresholds declared in `vitest.config.ts`, rejecting empty reports
 * (`total === 0` or `"Unknown"`) and any metric below threshold.
 */
export const VerifyCoverageSummary = Effect.fn("Ci.verifyCoverageSummary")(function* (
  summary: Readonly<
    Record<
      (typeof MetricKey)[number],
      { readonly total: number; readonly covered: number; readonly pct: number | string }
    >
  >
) {
  const threshold = vitestConfig.test?.coverage?.thresholds
  if (!threshold) return yield* new CiError({ message: "vitest.config.ts defines no coverage thresholds." })
  const missed: string[] = []
  const result = { statements: 0, branches: 0, functions: 0, lines: 0 }
  for (const key of MetricKey) {
    const minimum = threshold[key]
    if (minimum === undefined) continue
    const metric = summary[key]
    if (metric.total === 0 || typeof metric.pct !== "number") {
      return yield* new CiError({ message: `Merged coverage report is empty for ${key}.` })
    }
    result[key] = metric.pct
    if (metric.pct < minimum) missed.push(`${key} ${metric.pct}% < ${minimum}%`)
  }
  if (missed.length > 0) {
    return yield* new CiError({ message: `Merged coverage below threshold: ${missed.join(", ")}.` })
  }
  return result
})

/**
 * Verifies an Istanbul `CoverageMap` against the thresholds declared in `vitest.config.ts`, rejecting empty reports
 * (`total === 0` or `"Unknown"`) and any metric below threshold (Istanbul floors percentages, so 2699/2999 = 89.99%).
 */
export const VerifyCoverageMap = Effect.fn("Ci.verifyCoverageMap")(function* (map: CoverageMap) {
  if (map.files().length === 0) return yield* new CiError({ message: "Merged coverage report is empty." })
  return yield* VerifyCoverageSummary(map.getCoverageSummary())
})
