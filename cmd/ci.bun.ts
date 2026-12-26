import { existsSync, readFileSync } from "node:fs"
import { relative, resolve } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, Console, Effect, FileSystem, Option, Path, Schema } from "effect"

import {
  BuildImportGraph,
  CheckEdgeVersion,
  CheckVersionChange,
  CiError,
  CoverageSummaryFile,
  IsReleaseInput,
  NeedsVersionTrial,
  PlanJob,
  ShardFile,
  VerifyCoverageSummary,
  VerifyShardUnion,
  VersionChange
} from "./ci"
import { Git, PackageSchema, ReadVersion, Run, RunInherit, SimulateChangesetVersion } from "./git.bun"
import { NoteOf, ReadSwitch, SwitchFile } from "./release"

/**
 * CI helpers called by `.github/workflows/ci.yml` and `build.yml`.
 *
 *   plan      enforces changeset and version rules (rejecting any non-generated version edit or decrease), trials
 *             versioning on changeset/release changes, checks base CI run, computes slow-job scopes and `trial_version`
 *   shard     lists tests from Vitest, runs one balanced shard with blob + V8 coverage output
 *   coverage  verifies all shard blobs, merges via `vitest run --merge-reports --coverage`, confirms union + Istanbul totals
 */

const WorkflowRuns = Schema.fromJsonString(
  Schema.Struct({
    workflow_runs: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        head_sha: Schema.String,
        status: Schema.NullOr(Schema.String),
        conclusion: Schema.NullOr(Schema.String)
      })
    )
  })
)
const MergedTestReport = Schema.fromJsonString(
  Schema.Struct({
    numTotalTests: Schema.Finite,
    numFailedTests: Schema.Finite,
    testResults: Schema.Array(Schema.Struct({ name: Schema.String }))
  })
)

const readRepoFile = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8") : undefined)

/** Returns true only when `.github/workflows/ci.yml` has a completed successful run for `sha`. Never fails open. */
const isBaseCiGreen = (sha: string) =>
  Effect.gen(function* () {
    if (sha === "") return false
    const text = yield* Run(
      "gh",
      "api",
      `repos/{owner}/{repo}/actions/workflows/ci.yml/runs?head_sha=${sha}&status=completed&per_page=100`
    )
    const { workflow_runs } = yield* Schema.decodeEffect(WorkflowRuns)(text)
    return workflow_runs.some(
      (one) =>
        one.path === ".github/workflows/ci.yml" &&
        one.head_sha === sha &&
        one.status === "completed" &&
        one.conclusion === "success"
    )
  }).pipe(Effect.orElseSucceed(() => false))

/**
 * In a merge group that raises `package.json`'s version, finds the first-parent commit that introduced that version
 * and requires it to equal `changeset version` run on its first parent. Rejects `[feature, version]` and tampered bumps.
 */
const verifyGroupVersionPurity = (baseSha: string, headVersion: string) =>
  Effect.gen(function* () {
    const revText = yield* Git("rev-list", "--first-parent", `${baseSha}..HEAD`)
    const commits = revText.split("\n").filter((line) => line.length > 0)
    let introducing: string | undefined
    for (const commit of commits) {
      const version = yield* Git("show", `${commit}:package.json`).pipe(
        Effect.flatMap((text) => Schema.decodeEffect(PackageSchema)(text)),
        Effect.map((pkg) => pkg.version),
        Effect.option
      )
      if (Option.isNone(version) || version.value !== headVersion) break
      introducing = commit
    }
    if (!introducing) {
      return yield* new CiError({ message: `Could not locate introducing commit for v${headVersion} in merge group.` })
    }
    const parent = yield* Git("rev-parse", "--verify", `${introducing}^1`)
    const actualTree = yield* Git("rev-parse", `${introducing}^{tree}`)
    const expected = yield* SimulateChangesetVersion(parent)
    if (expected.tree !== actualTree || expected.after !== headVersion) {
      return yield* new CiError({
        message:
          `Commit ${introducing} introduces v${headVersion} in this merge group but does not match ` +
          `\`changeset version\` run on its first parent (e.g. another PR was queued ahead of the version PR, ` +
          `or package.json was edited). Re-queue after the version PR updates.`
      })
    }
    yield* Console.log(`Verified exact merge_group version commit ${introducing.slice(0, 12)} for v${headVersion}.`)
  })

/** Missing commits may be newer than this PR. Report them even when the version did not change. */
const checkEdge = Effect.fn("Ci.checkEdge")(function* (base: string, version: string, change: VersionChange) {
  const main = yield* Git("rev-parse", "origin/main")
  const behind = yield* Git("rev-list", "--count", `HEAD..${main}`)
  if (behind !== "0") {
    yield* Console.log(`::warning::Commits on main missing from Edge: ${behind}. Include them in the next sync.`)
  }
  const merged = yield* Git("merge-base", "HEAD", main)
  const pkg = yield* Schema.decodeEffect(PackageSchema)(yield* Git("show", `${merged}:package.json`))
  const incoming = yield* Git("rev-list", "--count", "--max-count=1", `${base}..${merged}`)
  yield* CheckEdgeVersion({ version, mergedVersion: pkg.version, change, imported: incoming !== "0" })
})

const plan = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const event = yield* Config.String("GITHUB_EVENT_NAME").pipe(Config.withDefault("pull_request"))
  const output = yield* Config.String("GITHUB_OUTPUT")
  const eventBaseSha = yield* Config.String("BASE_SHA").pipe(Config.withDefault(""))
  const headVersion = yield* ReadVersion()

  let changed: ReadonlyArray<string> = []
  let baseSha = eventBaseSha
  let versionPull = false

  if (event === "pull_request") {
    const baseRef = yield* Config.String("GITHUB_BASE_REF")
    const diffBase = baseSha !== "" ? baseSha : `origin/${baseRef}`
    const diffText = yield* Git("diff", "--no-renames", "--name-only", `${diffBase}...HEAD`)
    changed = diffText.split("\n").filter((line) => line.length > 0)

    const basePackage = yield* Git("show", `${diffBase}:package.json`)
    const baseVersion = (yield* Schema.decodeEffect(PackageSchema)(basePackage)).version
    const change = yield* CheckVersionChange(baseVersion, headVersion)

    const edge = baseRef === "edge"
    if (change === VersionChange.INCREASE && !edge) {
      const headTree = yield* Git("rev-parse", "HEAD^{tree}")
      const expected = yield* SimulateChangesetVersion(diffBase)
      if (expected.tree !== headTree || expected.after !== headVersion) {
        return yield* new CiError({
          message:
            `package.json version changed from ${baseVersion} to ${headVersion}, but the tree does not match ` +
            `\`changeset version\` run on base ${diffBase}. Do not edit package.json version by hand.`
        })
      }
      versionPull = true
      yield* Console.log(`Verified exact changeset version pull request for v${headVersion}.`)
    } else {
      if (edge) yield* checkEdge(diffBase, headVersion, change)
      yield* RunInherit("bun", "./node_modules/.bin/changeset", "status", `--since=${diffBase}`)
    }
  } else if (event === "merge_group") {
    if (baseSha === "") baseSha = yield* Git("rev-parse", "HEAD^1")
    const diffText = yield* Git("diff", "--no-renames", "--name-only", `${baseSha}..HEAD`)
    changed = diffText.split("\n").filter((line) => line.length > 0)

    const baseVersion = (yield* Schema.decodeEffect(PackageSchema)(yield* Git("show", `${baseSha}:package.json`)))
      .version
    const change = yield* CheckVersionChange(baseVersion, headVersion)
    if (change === VersionChange.INCREASE) {
      yield* verifyGroupVersionPurity(baseSha, headVersion)
      versionPull = true
    }
  }

  // Trial versioning and changelog notes on changeset/release changes without forcing a Mac build for ordinary PRs.
  // When release inputs changed and a bump is pending, tell build jobs to run `changeset version` before packing.
  let trialVersion = false
  if (NeedsVersionTrial(changed) && !versionPull) {
    const trial = yield* SimulateChangesetVersion("HEAD")
    if (trial.after !== trial.before) {
      yield* NoteOf(trial.changelog, trial.after).pipe(Effect.mapError(({ message }) => new CiError({ message })))
      trialVersion = IsReleaseInput(changed)
    }
    yield* Console.log(
      `Versioning trial passed (${trial.before} -> ${trial.after}${trialVersion ? ", trial_version=true" : ""}).`
    )
  }

  const baseVerified = yield* isBaseCiGreen(baseSha)
  if (!baseVerified) {
    yield* Console.log(`Base commit ${baseSha || "(unknown)"} has no successful ci.yml run; running all slow jobs.`)
  }
  const release = yield* ReadSwitch(yield* file.readFileString(SwitchFile))
  const job = PlanJob({
    changed,
    baseVerified,
    graph: BuildImportGraph(readRepoFile),
    versionPull,
    windowsArchive: release.windows
  })
  const line = Object.entries({ ...job, trial_version: trialVersion, windows_archive: release.windows }).map(
    ([name, value]) => `${name}=${value}`
  )
  yield* file.writeFileString(output, `${line.join("\n")}\n`, { flag: "a" })
  yield* Console.log(`scope ${line.join(" ")} (baseVerified=${baseVerified}, ${changed.length} changed)`)
})

const listVitestFiles = Effect.gen(function* () {
  const text = yield* Run("bunx", "vitest", "list", "--filesOnly")
  const list = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (list.length === 0) return yield* new CiError({ message: "Vitest listed zero test files." })
  return list
})

const shard = Effect.fnUntraced(function* (indexText: string | undefined, totalText: string | undefined) {
  const index = Number(indexText)
  const total = Number(totalText)
  if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || total < 1 || index > total) {
    return yield* new CiError({ message: "Usage: bun cmd/ci.bun.ts shard <index> <total>" })
  }
  const all = yield* listVitestFiles
  const every = Array.from({ length: total }, (_, offset) => ShardFile(all, offset + 1, total))
  yield* VerifyShardUnion(all, every)
  const selected = every[index - 1] ?? []
  yield* Console.log(`Shard ${index}/${total}: ${selected.length}/${all.length} test files`)
  if (selected.length === 0) return yield* new CiError({ message: `Shard ${index}/${total} received zero test files.` })
  yield* RunInherit(
    "bunx",
    "vitest",
    "run",
    "--reporter=blob",
    `--outputFile=.eval/blob/shard-${index}.json`,
    "--coverage",
    "--coverage.reporter=json",
    `--coverage.reportsDirectory=.eval/coverage-shard-${index}`,
    "--coverage.thresholds.statements=0",
    "--coverage.thresholds.branches=0",
    "--coverage.thresholds.functions=0",
    "--coverage.thresholds.lines=0",
    ...selected
  )
})

const coverage = Effect.fnUntraced(function* (blobDir: string | undefined, totalText: string | undefined) {
  const file = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const total = Number(totalText)
  if (!blobDir || !Number.isInteger(total) || total < 1) {
    return yield* new CiError({ message: "Usage: bun cmd/ci.bun.ts coverage <blob-dir> <total-shards>" })
  }

  for (let index = 1; index <= total; index++) {
    const target = path.join(blobDir, `shard-${index}.json`)
    if (!(yield* file.exists(target))) {
      return yield* new CiError({ message: `Missing shard blob report: ${target}.` })
    }
    const info = yield* file.stat(target)
    if (Number(info.size) === 0) {
      return yield* new CiError({ message: `Empty shard blob report: ${target}.` })
    }
  }

  const testReportFile = ".eval/merged-test.json"
  yield* RunInherit(
    "bunx",
    "vitest",
    "run",
    `--merge-reports=${blobDir}`,
    "--reporter=default",
    "--reporter=json",
    `--outputFile=${testReportFile}`,
    "--coverage",
    "--coverage.reporter=json-summary",
    "--coverage.reporter=text-summary",
    "--coverage.reportsDirectory=.eval/coverage"
  )

  const expected = yield* listVitestFiles
  const mergedReport = yield* Schema.decodeEffect(MergedTestReport)(yield* file.readFileString(testReportFile))
  if (mergedReport.numTotalTests <= 0 || mergedReport.numFailedTests > 0) {
    return yield* new CiError({
      message: `Merged test report invalid (total=${mergedReport.numTotalTests}, failed=${mergedReport.numFailedTests}).`
    })
  }
  const root = resolve(".")
  const executed = mergedReport.testResults.map(({ name }) => relative(root, name).replaceAll("\\", "/"))
  yield* VerifyShardUnion(expected, [executed])

  const parsed = yield* Schema.decodeEffect(CoverageSummaryFile)(
    yield* file.readFileString(".eval/coverage/coverage-summary.json")
  )
  const summary = yield* VerifyCoverageSummary(parsed.total)
  yield* Console.log(
    `Verified merged coverage (${executed.length} test files): statements ${summary.statements}%, branches ${summary.branches}%, functions ${summary.functions}%, lines ${summary.lines}%`
  )
})

const usage = new CiError({ message: "Name a step: plan, shard or coverage." })
const program = Effect.gen(function* () {
  const name = Bun.argv[2]
  if (name === "plan") yield* plan
  else if (name === "shard") yield* shard(Bun.argv[3], Bun.argv[4])
  else if (name === "coverage") yield* coverage(Bun.argv[3], Bun.argv[4])
  else return yield* usage
})

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
