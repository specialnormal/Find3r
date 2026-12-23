import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, Console, Effect, FileSystem, Option, Path, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"

import { CheckThreshold, CiError, CoverageReport, IsVersionPull, MergeCoverage, ScopeOf, ShardFile } from "./ci"

/**
 * CI orchestration helpers called by `.github/workflows/ci.yml` and `build.yml`.
 *
 *   plan      verifies changeset rules (on PR), detects affected jobs, and spots release candidates
 *   shard     runs one balanced Vitest shard with V8 JSON coverage output
 *   coverage  merges shard coverage reports and enforces one combined 90% threshold
 */

const Package = Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
const ReleaseList = Schema.fromJsonString(
  Schema.Array(Schema.Array(Schema.Struct({ tag_name: Schema.String, draft: Schema.Boolean })))
)
const WorkflowRunList = Schema.fromJsonString(
  Schema.Struct({
    workflow_runs: Schema.Array(
      Schema.Struct({
        id: Schema.Int,
        event: Schema.String,
        status: Schema.NullOr(Schema.String),
        conclusion: Schema.NullOr(Schema.String),
        head_sha: Schema.String,
        path: Schema.String,
        head_repository: Schema.NullOr(Schema.Struct({ full_name: Schema.String }))
      })
    )
  })
)
const GitCommit = Schema.fromJsonString(Schema.Struct({ tree: Schema.Struct({ sha: Schema.String }) }))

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

const hasChangelogNote = Effect.fnUntraced(function* (version: string) {
  const file = yield* FileSystem.FileSystem
  if (!(yield* file.exists("CHANGELOG.md"))) return false
  const content = yield* file.readFileString("CHANGELOG.md")
  return content.split("\n").includes(`## ${version}`)
})

const isReleasePublished = (version: string) =>
  Effect.gen(function* () {
    const text = yield* run("gh", "api", "--paginate", "--slurp", "repos/{owner}/{repo}/releases?per_page=100")
    const list = yield* Schema.decodeEffect(ReleaseList)(text)
    const tag = `v${version}`
    return list.flat().some((one) => one.tag_name === tag && !one.draft)
  }).pipe(Effect.catchTag("SchemaError", (cause) => Effect.fail(new CiError({ message: cause.message }))))

const findVerifiedPullRun = (repo: string, tree: string) =>
  Effect.gen(function* () {
    const text = yield* run(
      "gh",
      "api",
      "repos/{owner}/{repo}/actions/workflows/ci.yml/runs?event=pull_request&status=success&per_page=20"
    )
    const { workflow_runs } = yield* Schema.decodeEffect(WorkflowRunList)(text)
    for (const one of workflow_runs) {
      if (one.conclusion !== "success" || one.path !== ".github/workflows/ci.yml") continue
      if (one.head_repository?.full_name !== repo) continue
      const commit = yield* run("gh", "api", `repos/{owner}/{repo}/git/commits/${one.head_sha}`).pipe(
        Effect.flatMap((body) => Schema.decodeEffect(GitCommit)(body)),
        Effect.option
      )
      if (Option.isSome(commit) && commit.value.tree.sha === tree) return Option.some(one.id)
    }
    return Option.none<number>()
  }).pipe(
    Effect.catchTag("SchemaError", (cause) => Effect.fail(new CiError({ message: cause.message }))),
    Effect.orElseSucceed(() => Option.none<number>())
  )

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

const plan = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const event = yield* Config.String("GITHUB_EVENT_NAME").pipe(Config.withDefault("pull_request"))
  const output = yield* Config.String("GITHUB_OUTPUT")
  const repo = yield* Config.String("GH_REPO").pipe(Config.withDefault(""))
  const headVersion = (yield* Schema.decodeEffect(Package)(yield* file.readFileString("package.json"))).version

  let changed: ReadonlyArray<string> = []
  let release = false
  let reused = false

  if (event === "pull_request") {
    const baseRef = yield* Config.String("GITHUB_BASE_REF")
    const diffRange = `origin/${baseRef}...HEAD`
    const statusText = yield* git("diff", "--no-renames", "--name-status", diffRange)
    const entry = parseNameStatus(statusText)
    changed = entry.map(({ path }) => path)

    const basePackage = yield* git("show", `origin/${baseRef}:package.json`)
    const baseVersion = (yield* Schema.decodeEffect(Package)(basePackage)).version
    const hasNote = yield* hasChangelogNote(headVersion)
    if (IsVersionPull({ file: entry, baseVersion, headVersion, hasNote })) {
      yield* Console.log(`Recognised version pull request for v${headVersion}; skipping changeset status.`)
    } else {
      yield* runInherit("bunx", "changeset", "status", `--since=origin/${baseRef}`)
    }
  } else if (event === "merge_group") {
    const mergeBase = (yield* Config.String("MERGE_BASE_SHA").pipe(Config.withDefault(""))) || "HEAD^1"
    const diffText = yield* git("diff", "--no-renames", "--name-only", `${mergeBase}..HEAD`)
    changed = diffText.split("\n").filter((line) => line.length > 0)

    const hasNote = yield* hasChangelogNote(headVersion)
    const published = hasNote ? yield* isReleasePublished(headVersion) : true
    if (hasNote && !published) {
      release = true
      yield* Console.log(`Release candidate detected for v${headVersion}; running full verification and collect.`)
    } else {
      const touchesWorkflow = changed.some(
        (one) => one.startsWith(".github/") || /^cmd\/(?:ci|release)(?:\.bun)?\.ts$/.test(one)
      )
      if (!touchesWorkflow && repo !== "") {
        const tree = yield* git("rev-parse", "HEAD^{tree}")
        const verified = yield* findVerifiedPullRun(repo, tree)
        if (Option.isSome(verified)) {
          reused = true
          yield* Console.log(`Reused verified same-repo CI run #${verified.value} for tree ${tree}.`)
        }
      }
    }
  }

  const scope = release
    ? { check: true, smoke: true, server: true, mac: true }
    : reused
      ? { check: false, smoke: false, server: false, mac: false }
      : ScopeOf(changed)

  yield* file.writeFileString(
    output,
    `check=${scope.check}\nsmoke=${scope.smoke}\nserver=${scope.server}\nmac=${scope.mac}\nrelease=${release}\n`,
    { flag: "a" }
  )
  yield* Console.log(
    `scope check=${scope.check} smoke=${scope.smoke} server=${scope.server} mac=${scope.mac} release=${release} (${changed.length} changed)`
  )
})

const discoverTests = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const found: Array<{ readonly path: string; readonly weight: number }> = []
  const glob = new Bun.Glob("**/*.test.{ts,tsx}")
  for (const one of glob.scanSync(".")) {
    if (
      one.startsWith("node_modules/") ||
      one.startsWith(".eval/") ||
      one.startsWith(".build/") ||
      one.startsWith("dist/") ||
      one.startsWith("app/desktop/gpui/") ||
      one.endsWith(".bun.test.ts")
    ) {
      continue
    }
    const info = yield* file.stat(one)
    found.push({ path: one, weight: Number(info.size) })
  }
  return found
})

const shard = Effect.fnUntraced(function* (indexText: string | undefined, totalText: string | undefined) {
  const index = Number(indexText)
  const total = Number(totalText)
  if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || total < 1 || index > total) {
    return yield* new CiError({ message: "Usage: bun cmd/ci.bun.ts shard <index> <total>" })
  }
  const all = yield* discoverTests
  const selected = ShardFile(all, index, total)
  yield* Console.log(`Shard ${index}/${total}: ${selected.length} test files`)
  if (selected.length === 0) return
  yield* runInherit(
    "bunx",
    "vitest",
    "run",
    "--pool=threads",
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

const coverage = Effect.fnUntraced(function* (folder: ReadonlyArray<string>) {
  const file = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (folder.length === 0) {
    return yield* new CiError({ message: "Usage: bun cmd/ci.bun.ts coverage <dir...>" })
  }
  const report = yield* Effect.forEach(folder, (one) =>
    Effect.gen(function* () {
      const target = one.endsWith(".json") ? one : path.join(one, "coverage-final.json")
      const text = yield* file.readFileString(target)
      return yield* Schema.decodeEffect(Schema.fromJsonString(CoverageReport))(text)
    })
  )
  const merged = yield* MergeCoverage(report)
  const summary = yield* CheckThreshold(merged, 90)
  yield* Console.log(
    `Merged coverage: statements ${summary.statement}%, branches ${summary.branch}%, functions ${summary.function}%, lines ${summary.line}%`
  )
})

const usage = new CiError({ message: "Name a step: plan, shard or coverage." })
const program = Effect.gen(function* () {
  const name = Bun.argv[2]
  if (name === "plan") yield* plan
  else if (name === "shard") yield* shard(Bun.argv[3], Bun.argv[4])
  else if (name === "coverage") yield* coverage(Bun.argv.slice(3))
  else return yield* usage
})

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
