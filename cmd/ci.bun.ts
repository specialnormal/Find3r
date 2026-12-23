import { existsSync, readFileSync } from "node:fs"
import { relative, resolve } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, Console, Effect, FileSystem, Path, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"

import {
  BuildImportGraph,
  CiError,
  CoverageSummaryFile,
  IsReleaseInput,
  IsVersionPullShape,
  PlanScope,
  ShardFile,
  VerifyCoverageSummary,
  VerifyShardUnion
} from "./ci"
import { NoteOf } from "./release"

/**
 * CI helpers called by `.github/workflows/ci.yml` and `build.yml`.
 *
 *   plan      verifies changeset rules (including exact `changeset version` equality for version PRs), trials
 *             versioning when release inputs change, checks base Gate status, and computes slow job scopes
 *   shard     lists tests from Vitest, runs one balanced shard with blob + V8 coverage output
 *   coverage  verifies all shard blobs, merges via `vitest run --merge-reports --coverage`, and confirms union + non-empty Istanbul summary
 */

const Package = Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
const CheckRuns = Schema.fromJsonString(
  Schema.Struct({
    check_runs: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        status: Schema.String,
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

const buildGraph = () => BuildImportGraph(readRepoFile)

const parseNameStatus = (output: string) =>
  output
    .split("\n")
    .filter((line) => line.length > 0)
    .flatMap((line) => {
      const part = line.split("\t")
      const status = part[0]?.[0] ?? ""
      const path = part.at(-1) ?? ""
      return status && path ? [{ status, path }] : []
    })

/** Returns true only if `sha` on GitHub has a completed, successful `Gate` check run. Never fails open. */
const isBaseGateGreen = (sha: string) =>
  Effect.gen(function* () {
    if (sha === "") return false
    const text = yield* run("gh", "api", `repos/{owner}/{repo}/commits/${sha}/check-runs?check_name=Gate&per_page=100`)
    const { check_runs } = yield* Schema.decodeEffect(CheckRuns)(text)
    return check_runs.some((one) => one.name === "Gate" && one.status === "completed" && one.conclusion === "success")
  }).pipe(Effect.orElseSucceed(() => false))

/**
 * Creates a detached temporary git worktree at `ref`, runs `bunx changeset version`, and returns its resulting Git
 * tree SHA plus version and changelog verification. Always cleans up the worktree.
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

const plan = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const event = yield* Config.String("GITHUB_EVENT_NAME").pipe(Config.withDefault("pull_request"))
  const output = yield* Config.String("GITHUB_OUTPUT")
  const headVersion = (yield* Schema.decodeEffect(Package)(yield* file.readFileString("package.json"))).version

  let changed: ReadonlyArray<string> = []
  let baseSha = ""
  let versionPull = false

  if (event === "pull_request") {
    const baseRef = yield* Config.String("GITHUB_BASE_REF")
    const diffRange = `origin/${baseRef}...HEAD`
    baseSha = yield* git("rev-parse", `origin/${baseRef}`)
    const statusText = yield* git("diff", "--no-renames", "--name-status", diffRange)
    const entry = parseNameStatus(statusText)
    changed = entry.map(({ path }) => path)

    const basePackage = yield* git("show", `origin/${baseRef}:package.json`)
    const baseVersion = (yield* Schema.decodeEffect(Package)(basePackage)).version

    if (IsVersionPullShape({ file: entry, baseVersion, headVersion })) {
      const headTree = yield* git("rev-parse", "HEAD^{tree}")
      const expected = yield* simulateChangesetVersion(`origin/${baseRef}`)
      if (expected.tree === headTree && expected.after === headVersion) {
        versionPull = true
        yield* Console.log(`Verified exact changeset version pull request for v${headVersion}.`)
      } else {
        yield* Console.log(
          "Diff looks like a version PR but does not match `changeset version` from base; requiring changeset."
        )
      }
    }
    if (!versionPull) {
      yield* runInherit("bunx", "changeset", "status", `--since=origin/${baseRef}`)
    }
  } else if (event === "merge_group") {
    baseSha =
      (yield* Config.String("MERGE_BASE_SHA").pipe(Config.withDefault(""))) || (yield* git("rev-parse", "HEAD^1"))
    const diffText = yield* git("diff", "--no-renames", "--name-only", `${baseSha}..HEAD`)
    changed = diffText.split("\n").filter((line) => line.length > 0)
  }

  const releaseInput = IsReleaseInput(changed)
  // When release inputs change, trial `changeset version` on a scratch worktree of HEAD.
  if (releaseInput && !versionPull) {
    const trial = yield* simulateChangesetVersion("HEAD")
    yield* Console.log(`Release versioning trial passed (${trial.before} -> ${trial.after}).`)
  }

  const baseVerified = yield* isBaseGateGreen(baseSha)
  if (!baseVerified) {
    yield* Console.log(`Base commit ${baseSha || "(unknown)"} has no verified Gate; running all checks.`)
  }
  const graph = buildGraph()
  const baseScope = PlanScope({ changed, baseVerified, graph })
  const collect = releaseInput || versionPull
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
