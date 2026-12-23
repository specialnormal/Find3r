import { existsSync, readFileSync } from "node:fs"
import { relative, resolve } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, Console, Effect, FileSystem, Option, Path, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"

import {
  BuildImportGraph,
  CiError,
  CoverageSummaryFile,
  IsReleaseInput,
  IsSemverAbove,
  NeedsVersionTrial,
  PlanScope,
  ShardFile,
  VerifyCoverageSummary,
  VerifyShardUnion
} from "./ci"
import { ArchiveProblem, ExpectedArchive, NoteOf } from "./release"

/**
 * CI helpers called by `.github/workflows/ci.yml` and `build.yml`.
 *
 *   plan      verifies changeset rules (and exact `changeset version` tree equality for version PRs / merge groups),
 *             trials versioning + notes + archive names on changeset/release changes, checks base CI run, computes scopes
 *   shard     lists tests from Vitest, runs one balanced shard with blob + V8 coverage output
 *   coverage  verifies all shard blobs, merges via `vitest run --merge-reports --coverage`, confirms union + Istanbul totals
 */

const Package = Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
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

const run = Effect.fnUntraced(
  function* (command: string, ...argument: ReadonlyArray<string>) {
    const child = yield* ChildProcess.make(command, argument, { stdin: "ignore", stderr: "inherit" })
    const [output, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], {
      concurrency: 2
    })
    if (code !== 0) {
      return yield* new CiError({ message: `${command} ${argument.join(" ")} ended with ${code}.` })
    }
    return output.trim()
  },
  Effect.scoped,
  Effect.catchTag("PlatformError", (cause) => Effect.fail(new CiError({ message: cause.message })))
)

const runIn = Effect.fnUntraced(
  function* (cwd: string, command: string, ...argument: ReadonlyArray<string>) {
    const child = yield* ChildProcess.make(command, argument, { cwd, stdin: "ignore", stderr: "inherit" })
    const [output, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], {
      concurrency: 2
    })
    if (code !== 0) {
      return yield* new CiError({ message: `${command} ${argument.join(" ")} ended with ${code}.` })
    }
    return output.trim()
  },
  Effect.scoped,
  Effect.catchTag("PlatformError", (cause) => Effect.fail(new CiError({ message: cause.message })))
)

const runInherit = Effect.fnUntraced(
  function* (command: string, ...argument: ReadonlyArray<string>) {
    const child = yield* ChildProcess.make(command, argument, {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit"
    })
    const code = yield* child.exitCode
    if (code !== 0) {
      return yield* new CiError({ message: `${command} ${argument.join(" ")} ended with ${code}.` })
    }
  },
  Effect.scoped,
  Effect.catchTag("PlatformError", (cause) => Effect.fail(new CiError({ message: cause.message })))
)

const git = (...argument: ReadonlyArray<string>) => run("git", ...argument)
const readRepoFile = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8") : undefined)

/** Returns true only when `.github/workflows/ci.yml` has a completed successful run for `sha`. Never fails open. */
const isBaseCiGreen = (sha: string) =>
  Effect.gen(function* () {
    if (sha === "") return false
    const text = yield* run(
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
 * Runs `bunx changeset version` in a scratch detached git worktree at `ref`, verifies generated changelog notes and
 * expected archive names when the version bumped, and returns the resulting Git tree SHA.
 */
const simulateChangesetVersion = (ref: string) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const file = yield* FileSystem.FileSystem
      yield* file.makeDirectory(".eval", { recursive: true })
      const work = yield* file.makeTempDirectory({ directory: ".eval", prefix: "version-check-" })
      yield* git("worktree", "add", "--detach", "--quiet", work, ref)
      return work
    }),
    (work) =>
      Effect.gen(function* () {
        const file = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const before = (yield* Schema.decodeEffect(Package)(
          yield* file.readFileString(path.join(work, "package.json"))
        )).version
        const changesetDir = path.join(work, ".changeset")
        const waiting = (yield* file.readDirectory(changesetDir)).some(
          (name) => name.endsWith(".md") && name !== "README.md"
        )
        if (waiting) yield* runIn(work, "bunx", "changeset", "version")
        const after = (yield* Schema.decodeEffect(Package)(yield* file.readFileString(path.join(work, "package.json"))))
          .version
        if (after !== before) {
          const changelog = yield* file.readFileString(path.join(work, "CHANGELOG.md"))
          yield* NoteOf(changelog, after).pipe(Effect.mapError(({ message }) => new CiError({ message })))
          const problem = ArchiveProblem(after, ExpectedArchive(after))
          if (problem !== undefined) return yield* new CiError({ message: problem })
        }
        yield* runIn(work, "git", "add", "--all")
        const tree = yield* runIn(work, "git", "write-tree")
        return { before, after, tree }
      }),
    (work) =>
      git("worktree", "remove", "--force", work).pipe(
        Effect.andThen(
          Effect.flatMap(FileSystem.FileSystem, (file) => file.remove(work, { recursive: true, force: true }))
        ),
        Effect.ignore
      )
  )

/**
 * In a merge group that raises `package.json`'s version, finds the first-parent commit that introduced that version
 * and requires it to equal `changeset version` run on its first parent. Rejects `[feature, version]` and tampered bumps.
 */
const verifyGroupVersionPurity = (baseSha: string, headVersion: string) =>
  Effect.gen(function* () {
    const revText = yield* git("rev-list", "--first-parent", `${baseSha}..HEAD`)
    const commits = revText.split("\n").filter((line) => line.length > 0)
    let introducing: string | undefined
    for (const commit of commits) {
      const version = yield* git("show", `${commit}:package.json`).pipe(
        Effect.flatMap((text) => Schema.decodeEffect(Package)(text)),
        Effect.map((pkg) => pkg.version),
        Effect.option
      )
      if (Option.isNone(version) || version.value !== headVersion) break
      introducing = commit
    }
    if (!introducing) {
      return yield* new CiError({ message: `Could not locate introducing commit for v${headVersion} in merge group.` })
    }
    const parent = yield* git("rev-parse", "--verify", `${introducing}^1`)
    const actualTree = yield* git("rev-parse", `${introducing}^{tree}`)
    const expected = yield* simulateChangesetVersion(parent)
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

const plan = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const event = yield* Config.String("GITHUB_EVENT_NAME").pipe(Config.withDefault("pull_request"))
  const output = yield* Config.String("GITHUB_OUTPUT")
  const eventBaseSha = yield* Config.String("BASE_SHA").pipe(Config.withDefault(""))
  const headVersion = (yield* Schema.decodeEffect(Package)(yield* file.readFileString("package.json"))).version

  let changed: ReadonlyArray<string> = []
  let baseSha = eventBaseSha
  let versionPull = false

  if (event === "pull_request") {
    const baseRef = yield* Config.String("GITHUB_BASE_REF")
    const diffBase = baseSha !== "" ? baseSha : `origin/${baseRef}`
    const diffText = yield* git("diff", "--no-renames", "--name-only", `${diffBase}...HEAD`)
    changed = diffText.split("\n").filter((line) => line.length > 0)

    const basePackage = yield* git("show", `${diffBase}:package.json`)
    const baseVersion = (yield* Schema.decodeEffect(Package)(basePackage)).version

    if (IsSemverAbove(headVersion, baseVersion)) {
      const headTree = yield* git("rev-parse", "HEAD^{tree}")
      const expected = yield* simulateChangesetVersion(diffBase)
      if (expected.tree === headTree && expected.after === headVersion) {
        versionPull = true
        yield* Console.log(`Verified exact changeset version pull request for v${headVersion}.`)
      } else {
        yield* Console.log(
          "package.json version rose, but tree does not match `changeset version` from base; requiring changeset."
        )
      }
    }
    if (!versionPull) {
      yield* runInherit("bunx", "changeset", "status", `--since=${diffBase}`)
    }
  } else if (event === "merge_group") {
    if (baseSha === "") baseSha = yield* git("rev-parse", "HEAD^1")
    const diffText = yield* git("diff", "--no-renames", "--name-only", `${baseSha}..HEAD`)
    changed = diffText.split("\n").filter((line) => line.length > 0)

    const baseVersion = (yield* Schema.decodeEffect(Package)(yield* git("show", `${baseSha}:package.json`))).version
    if (IsSemverAbove(headVersion, baseVersion)) {
      yield* verifyGroupVersionPurity(baseSha, headVersion)
      versionPull = true
    }
  }

  // Trial versioning, generated changelog notes and expected archive names without forcing a Mac build.
  if (NeedsVersionTrial(changed) && !versionPull) {
    const trial = yield* simulateChangesetVersion("HEAD")
    yield* Console.log(`Versioning trial passed (${trial.before} -> ${trial.after}).`)
  }

  const baseVerified = yield* isBaseCiGreen(baseSha)
  if (!baseVerified) {
    yield* Console.log(`Base commit ${baseSha || "(unknown)"} has no successful ci.yml run; running all slow jobs.`)
  }
  const graph = BuildImportGraph(readRepoFile)
  const baseScope = PlanScope({ changed, baseVerified, graph })
  const collect = IsReleaseInput(changed) || versionPull
  const scope = collect ? { test: true, smoke: true, server: true, mac: true } : baseScope

  yield* file.writeFileString(
    output,
    `test=${scope.test}\nsmoke=${scope.smoke}\nserver=${scope.server}\nmac=${scope.mac}\ncollect=${collect}\n`,
    { flag: "a" }
  )
  yield* Console.log(
    `scope test=${scope.test} smoke=${scope.smoke} server=${scope.server} mac=${scope.mac} collect=${collect} (baseVerified=${baseVerified}, ${changed.length} changed)`
  )
})

const listVitestFiles = Effect.gen(function* () {
  const text = yield* run("bunx", "vitest", "list", "--filesOnly")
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
  yield* runInherit(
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
  yield* runInherit(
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
