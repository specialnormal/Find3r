import { Effect, Schema } from "effect"

export class CiError extends Schema.TaggedError<CiError>()("CiError", { message: Schema.String }) {}

export interface Scope {
  readonly check: boolean
  readonly smoke: boolean
  readonly server: boolean
  readonly mac: boolean
}

const All: Scope = { check: true, smoke: true, server: true, mac: true }
const None: Scope = { check: false, smoke: false, server: false, mac: false }

const InertExact: ReadonlySet<string> = new Set([
  "README.md",
  "RULES.md",
  "PROJECT.md",
  "AGENTS.md",
  "CLAUDE.md",
  "CHANGELOG.md",
  ".gitignore",
  "app/desktop/gpui/README.md",
  "app/desktop/gpui/RULES.md",
  "app/desktop/gpui/.gitignore",
  "deploy/compose.yaml",
  "deploy/drive.sh",
  "deploy/large.compose.yaml",
  "deploy/large.sh",
  "deploy/live.sh",
  "deploy/page.sh"
])

const CheckOnlyExact: ReadonlySet<string> = new Set([
  "oxlint.config.ts",
  "oxfmt.config.ts",
  "vitest.config.ts",
  "cmd/frame.ts",
  "cmd/frame.bun.ts",
  "cmd/fence.ts",
  "cmd/live.ts",
  "cmd/live.bun.ts",
  "cmd/run.ts",
  "cmd/large.bun.ts",
  "cmd/page.bun.ts",
  "cmd/drive.bun.ts",
  "cmd/helper.bun.ts"
])

const SmokeCheckExact: ReadonlySet<string> = new Set([
  "vitest.live.config.ts",
  "cmd/smoke.bun.ts",
  "cmd/seed.bun.ts",
  "cmd/sample.bun.ts",
  "cmd/origin.bun.ts",
  "cmd/origin.ts",
  "cmd/wait.ts"
])

const SmokeOnlyExact: ReadonlySet<string> = new Set([
  ".dockerignore",
  "deploy/Dockerfile",
  "deploy/smoke.sh",
  "deploy/remote.compose.yaml"
])

const MacOnlyExact: ReadonlySet<string> = new Set(["deploy/gpui.sh", "deploy/mac.sh", "deploy/icon.svg"])

const scopeOfPath = (path: string): Scope => {
  if (InertExact.has(path)) return None
  if (/^(?:docs|plan|\.agents|\.claude|\.changeset)\//.test(path)) return None

  if (CheckOnlyExact.has(path) || path.startsWith("lint/")) {
    return { check: true, smoke: false, server: false, mac: false }
  }
  if (SmokeCheckExact.has(path) || /^cmd\/.+\.bun\.test\.ts$/.test(path)) {
    return { check: true, smoke: true, server: false, mac: false }
  }
  if (SmokeOnlyExact.has(path)) return { check: false, smoke: true, server: false, mac: false }
  if (path === "deploy/server.sh") return { check: false, smoke: false, server: true, mac: false }
  if (MacOnlyExact.has(path) || path.startsWith("deploy/notice/crate/")) {
    return { check: false, smoke: false, server: false, mac: true }
  }
  if (/^deploy\/notice\/bun-[^/]+\.txt$/.test(path)) {
    return { check: false, smoke: true, server: true, mac: true }
  }

  // Test modules and memory doubles are forbidden from production imports by lint/policy.ts.
  if (
    /^(?:shared|server|client|app|cmd|lint)\/.+\.test\.tsx?$/.test(path) &&
    !path.endsWith(".bun.test.ts") &&
    !path.startsWith("app/desktop/gpui/")
  ) {
    return { check: true, smoke: false, server: false, mac: false }
  }
  if (/^(?:server|client)\/.+\.memory\.[^/]+\.ts$/.test(path)) {
    return { check: true, smoke: false, server: false, mac: false }
  }
  if (/^(?:server|client)\/.+\.suite\.[^/]+\.ts$/.test(path)) {
    return { check: true, smoke: true, server: false, mac: false }
  }

  // Browser and web-server code never enters the Mac app (enforced by lint/policy.ts and deploy/gpui.sh).
  if (
    path === "cmd/build-web.bun.ts" ||
    path.startsWith("client/") ||
    path.startsWith("app/web/") ||
    path.startsWith("app/api/")
  ) {
    return { check: true, smoke: true, server: true, mac: false }
  }

  if (path.startsWith("app/desktop/gpui/")) return { check: false, smoke: false, server: false, mac: true }
  if (path === "app/desktop/main.bun.ts" || path.startsWith("app/desktop/frame/")) {
    return { check: true, smoke: false, server: false, mac: true }
  }

  // Shared core, shared notice collector, workflows, manifests and any unknown path run everything.
  return All
}

/**
 * Computes the minimal set of CI jobs affected by `path`. An empty list or any unknown path conservatively enables
 * every job.
 */
export const ScopeOf = (path: ReadonlyArray<string>): Scope => {
  if (path.length === 0) return All
  let check = false
  let smoke = false
  let server = false
  let mac = false
  for (const one of path) {
    const part = scopeOfPath(one)
    check = check || part.check
    smoke = smoke || part.smoke
    server = server || part.server
    mac = mac || part.mac
    if (check && smoke && server && mac) return All
  }
  return { check, smoke, server, mac }
}

/** Greedy bin-packing of test files across `total` shards (1-indexed `index`), descending by weight. */
export const ShardFile = (
  item: ReadonlyArray<{ readonly path: string; readonly weight: number }>,
  index: number,
  total: number
): ReadonlyArray<string> => {
  const ordered = [...item].sort((left, right) => right.weight - left.weight || (left.path < right.path ? -1 : 1))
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
      target.weight += one.weight
      target.path.push(one.path)
    }
  }
  return bucket[index - 1]?.path ?? []
}

const Semver = /^\d+\.\d+\.\d+$/

export const IsSemverAbove = (candidate: string, base: string): boolean => {
  if (!Semver.test(candidate) || !Semver.test(base)) return false
  return candidate.localeCompare(base, "en", { numeric: true }) > 0
}

/**
 * Recognises a pure version pull request (created by `changeset version`) so the PR changeset check does not require
 * a dummy empty changeset while still refusing any code change without a changeset.
 */
export const IsVersionPull = (input: {
  readonly file: ReadonlyArray<{ readonly status: string; readonly path: string }>
  readonly baseVersion: string
  readonly headVersion: string
  readonly hasNote: boolean
}): boolean => {
  if (input.file.length === 0 || !input.hasNote) return false
  if (!IsSemverAbove(input.headVersion, input.baseVersion)) return false
  let packageChanged = false
  let changelogChanged = false
  let changesetDeleted = false
  for (const { path, status } of input.file) {
    if (path === "package.json") {
      if (status !== "M") return false
      packageChanged = true
    } else if (path === "CHANGELOG.md") {
      if (status !== "A" && status !== "M") return false
      changelogChanged = true
    } else if (/^\.changeset\/[^/]+\.md$/.test(path) && path !== ".changeset/README.md") {
      if (status !== "D") return false
      changesetDeleted = true
    } else {
      return false
    }
  }
  return packageChanged && changelogChanged && changesetDeleted
}

const Position = Schema.Struct({ line: Schema.Finite, column: Schema.NullOr(Schema.Finite) })
const Range = Schema.Struct({ start: Position, end: Position })

export const CoverageFile = Schema.Struct({
  path: Schema.String,
  statementMap: Schema.Record(Schema.String, Range),
  fnMap: Schema.Record(Schema.String, Schema.Unknown),
  branchMap: Schema.Record(Schema.String, Schema.Unknown),
  s: Schema.Record(Schema.String, Schema.Finite),
  f: Schema.Record(Schema.String, Schema.Finite),
  b: Schema.Record(Schema.String, Schema.Array(Schema.Finite))
})
export type CoverageFile = typeof CoverageFile.Type

export const CoverageReport = Schema.Record(Schema.String, CoverageFile)
export type CoverageReport = typeof CoverageReport.Type

export interface CoverageSummary {
  readonly statement: number
  readonly branch: number
  readonly function: number
  readonly line: number
}

const mergeCounter = (left: Readonly<Record<string, number>>, right: Readonly<Record<string, number>>) => {
  const out: Record<string, number> = { ...left }
  for (const [key, value] of Object.entries(right)) out[key] = (out[key] ?? 0) + value
  return out
}

const mergeBranch = (
  left: Readonly<Record<string, ReadonlyArray<number>>>,
  right: Readonly<Record<string, ReadonlyArray<number>>>
) => {
  const out: Record<string, ReadonlyArray<number>> = { ...left }
  for (const [key, list] of Object.entries(right)) {
    const existing = out[key]
    if (!existing) {
      out[key] = list
    } else {
      const length = Math.max(existing.length, list.length)
      out[key] = Array.from({ length }, (_, index) => (existing[index] ?? 0) + (list[index] ?? 0))
    }
  }
  return out
}

const mergeFile = (left: CoverageFile, right: CoverageFile): CoverageFile => ({
  path: left.path,
  statementMap: { ...left.statementMap, ...right.statementMap },
  fnMap: { ...left.fnMap, ...right.fnMap },
  branchMap: { ...left.branchMap, ...right.branchMap },
  s: mergeCounter(left.s, right.s),
  f: mergeCounter(left.f, right.f),
  b: mergeBranch(left.b, right.b)
})

/** Combines Istanbul coverage JSON reports emitted by Vitest shards into one report. */
export const MergeCoverage = Effect.fn("Ci.mergeCoverage")(function* (report: ReadonlyArray<CoverageReport>) {
  if (report.length === 0) return yield* new CiError({ message: "No coverage reports found to merge." })
  const merged: Record<string, CoverageFile> = {}
  for (const one of report) {
    for (const [file, data] of Object.entries(one)) {
      const existing = merged[file]
      merged[file] = existing ? mergeFile(existing, data) : data
    }
  }
  return merged
})

const percent = (covered: number, total: number) => (total === 0 ? 100 : Math.round((covered / total) * 10_000) / 100)

/** Computes Istanbul-compatible totals and enforces one combined percentage threshold across all four metrics. */
export const CheckThreshold = Effect.fn("Ci.checkThreshold")(function* (report: CoverageReport, minimum: number) {
  let statementTotal = 0
  let statementCovered = 0
  let functionTotal = 0
  let functionCovered = 0
  let branchTotal = 0
  let branchCovered = 0
  let lineTotal = 0
  let lineCovered = 0

  for (const data of Object.values(report)) {
    for (const count of Object.values(data.s)) {
      statementTotal++
      if (count > 0) statementCovered++
    }
    for (const count of Object.values(data.f)) {
      functionTotal++
      if (count > 0) functionCovered++
    }
    for (const branch of Object.values(data.b)) {
      for (const count of branch) {
        branchTotal++
        if (count > 0) branchCovered++
      }
    }
    const line = new Map<number, number>()
    for (const [id, range] of Object.entries(data.statementMap)) {
      const number = range.start.line
      const count = data.s[id] ?? 0
      line.set(number, Math.max(line.get(number) ?? 0, count))
    }
    for (const count of line.values()) {
      lineTotal++
      if (count > 0) lineCovered++
    }
  }

  const summary: CoverageSummary = {
    statement: percent(statementCovered, statementTotal),
    branch: percent(branchCovered, branchTotal),
    function: percent(functionCovered, functionTotal),
    line: percent(lineCovered, lineTotal)
  }
  const missed = [
    ["statements", summary.statement],
    ["branches", summary.branch],
    ["functions", summary.function],
    ["lines", summary.line]
  ].filter(([, value]) => Number(value) < minimum)
  if (missed.length > 0) {
    const detail = missed.map(([name, value]) => `${name} ${value}% < ${minimum}%`).join(", ")
    return yield* new CiError({ message: `Merged coverage below ${minimum}%: ${detail}.` })
  }
  return summary
})
