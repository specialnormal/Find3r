import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, Console, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

import {
  ArchiveProblem,
  Forge,
  NoteOf,
  OpenVersion,
  Plan,
  Publish,
  ReleaseError,
  RunOutcome,
  RunState,
  SumOf,
  type ForgeInterface
} from "./release"

/**
 * The release steps the workflows call.
 *
 *   plan      decides whether main needs a version PR, a release publish (reusing a verified merge_group run when
 *             available), or nothing
 *   version   turns pending changesets into a commit on `release/version` and opens/updates its PR to main
 *   collect   checks that every archive exists, and adds their sums and the notes
 *   publish   verifies sums and notes, pushes ONLY the release tag on HEAD, then publishes the GitHub release
 */

const ReleasePath = {
  FOLDER: ".build/release",
  SUM: "SHA256SUMS",
  NOTE: "NOTES.md",
  PR_BODY: ".build/release/PR_BODY.md",
  BRANCH: "release/version"
} as const

/** GitHub's own identity for commits made in a workflow. */
const Author = [
  "-c",
  "user.name=github-actions[bot]",
  "-c",
  "user.email=41898282+github-actions[bot]@users.noreply.github.com"
]

/** Git asks gh for the token when a remote wants one, so no token is written to disk or shown in a command. */
const Credential = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"]

const run = Effect.fnUntraced(
  function* (command: string, ...argument: ReadonlyArray<string>) {
    const child = yield* ChildProcess.make(command, argument, { stdin: "ignore", stderr: "inherit" })
    const [output, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], {
      concurrency: 2
    })
    if (code !== 0) {
      return yield* new ReleaseError({ message: `${command} ${argument.join(" ")} ended with ${code}.` })
    }
    return output.trim()
  },
  Effect.scoped,
  Effect.catchTag("PlatformError", (cause) => Effect.fail(new ReleaseError({ message: cause.message })))
)
const git = (...argument: ReadonlyArray<string>) => run("git", ...argument)

const Package = Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
const Listed = Schema.fromJsonString(
  Schema.Array(Schema.Array(Schema.Struct({ id: Schema.Int, tag_name: Schema.String, draft: Schema.Boolean })))
)
const WorkflowRun = Schema.Struct({
  id: Schema.Int,
  event: Schema.String,
  status: Schema.NullOr(Schema.String),
  conclusion: Schema.NullOr(Schema.String),
  head_sha: Schema.String,
  path: Schema.String
})
const WorkflowRunList = Schema.fromJsonString(Schema.Struct({ workflow_runs: Schema.Array(WorkflowRun) }))
const WorkflowRunSingle = Schema.fromJsonString(WorkflowRun)
const GitCommit = Schema.fromJsonString(Schema.Struct({ tree: Schema.Struct({ sha: Schema.String }) }))
const ArtifactList = Schema.fromJsonString(
  Schema.Struct({
    artifacts: Schema.Array(Schema.Struct({ name: Schema.String, expired: Schema.Boolean }))
  })
)
const CacheList = Schema.fromJsonString(
  Schema.Struct({
    actions_caches: Schema.Array(Schema.Struct({ key: Schema.String }))
  })
)
const PullList = Schema.fromJsonString(Schema.Array(Schema.Struct({ number: Schema.Int })))

const ForgeLayer = Layer.effect(
  Forge,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const file = yield* FileSystem.FileSystem
    const repo = yield* Config.String("GH_REPO").pipe(Config.withDefault(""))
    const own = Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
    const remote = (name: string) =>
      Effect.map(git(...Credential, "ls-remote", "origin", name), (line) => line.split("\t")[0] ?? "")

    const hasReleaseArtifact = (runId: number) =>
      own(
        Effect.gen(function* () {
          const body = yield* run("gh", "api", `repos/{owner}/{repo}/actions/runs/${runId}/artifacts?per_page=100`)
          const { artifacts } = yield* Schema.decodeEffect(ArtifactList)(body)
          return artifacts.some((one) => one.name === "release" && !one.expired)
        }).pipe(
          Effect.catchTag("SchemaError", (cause) => Effect.fail(new ReleaseError({ message: cause.message }))),
          Effect.orElseSucceed(() => false)
        )
      )

    const forge: ForgeInterface = {
      main: own(remote("refs/heads/main")),
      tag: (name) =>
        own(
          Effect.gen(function* () {
            const ref = `refs/tags/${name}`
            if ((yield* remote(ref)) === "") return Option.none()
            yield* git(...Credential, "fetch", "--quiet", "--no-tags", "origin", ref)
            const commit = yield* git("rev-parse", "FETCH_HEAD^{commit}")
            const { version } = yield* Schema.decodeEffect(Package)(yield* git("show", `${commit}:package.json`))
            return Option.some({ commit, version })
          }).pipe(Effect.catchTag("SchemaError", (cause) => Effect.fail(new ReleaseError({ message: cause.message }))))
        ),
      // The list, because asking for one release by its tag cannot tell a draft from nothing at all.
      release: own(
        Effect.gen(function* () {
          const text = yield* run("gh", "api", "--paginate", "--slurp", "repos/{owner}/{repo}/releases?per_page=100")
          const list = yield* Schema.decodeEffect(Listed)(text)
          return list.flat().map(({ draft, id, tag_name }) => ({ id, tag: tag_name, draft }))
        }).pipe(Effect.catchTag("SchemaError", (cause) => Effect.fail(new ReleaseError({ message: cause.message }))))
      ),
      verifiedRun: (tree) =>
        own(
          Effect.gen(function* () {
            // Only merge_group runs of ci.yml are eligible — never pull_request runs.
            const text = yield* run(
              "gh",
              "api",
              "repos/{owner}/{repo}/actions/workflows/ci.yml/runs?event=merge_group&per_page=20"
            )
            const { workflow_runs } = yield* Schema.decodeEffect(WorkflowRunList)(text)
            for (const one of workflow_runs) {
              if (one.path !== ".github/workflows/ci.yml" || one.event !== "merge_group") continue
              const active = one.status === "in_progress" || one.status === "queued"
              const succeeded = one.status === "completed" && one.conclusion === "success"
              if (!active && !succeeded) continue
              const commit = yield* run("gh", "api", `repos/{owner}/{repo}/git/commits/${one.head_sha}`).pipe(
                Effect.flatMap((body) => Schema.decodeEffect(GitCommit)(body)),
                Effect.option
              )
              if (Option.isNone(commit) || commit.value.tree.sha !== tree) continue
              if (succeeded) {
                if (yield* hasReleaseArtifact(one.id)) return Option.some({ id: one.id, state: RunState.SUCCESS })
                continue
              }
              return Option.some({ id: one.id, state: RunState.ACTIVE })
            }
            return Option.none()
          }).pipe(
            Effect.catchTag("SchemaError", (cause) => Effect.fail(new ReleaseError({ message: cause.message }))),
            Effect.orElseSucceed(() => Option.none())
          )
        ),
      awaitRun: (id) =>
        own(
          Effect.gen(function* () {
            yield* Console.log(`Waiting for merge_group CI run #${id}...`)
            yield* Effect.ignore(run("gh", "run", "watch", String(id), "--interval", "15"))
            const body = yield* run("gh", "api", `repos/{owner}/{repo}/actions/runs/${id}`)
            const detail = yield* Schema.decodeEffect(WorkflowRunSingle)(body)
            if (detail.conclusion === "success") {
              return (yield* hasReleaseArtifact(id)) ? RunOutcome.SUCCESS : RunOutcome.CANCELLED
            }
            if (detail.conclusion === "cancelled") return RunOutcome.CANCELLED
            return RunOutcome.FAILED
          }).pipe(Effect.catchTag("SchemaError", (cause) => Effect.fail(new ReleaseError({ message: cause.message }))))
        ),
      openVersionPull: ({ branch, note, version }) =>
        own(
          Effect.gen(function* () {
            yield* git(...Credential, "push", "--force", "origin", `HEAD:refs/heads/${branch}`)
            yield* file.makeDirectory(ReleasePath.FOLDER, { recursive: true })
            yield* file.writeFileString(ReleasePath.PR_BODY, note)
            const listText = yield* run(
              "gh",
              "pr",
              "list",
              "--head",
              branch,
              "--base",
              "main",
              "--state",
              "open",
              "--json",
              "number"
            )
            const open = yield* Schema.decodeEffect(PullList)(listText)
            const title = `release(find3r): v${version}`
            const existing = open[0]
            if (existing) {
              yield* run(
                "gh",
                "pr",
                "edit",
                String(existing.number),
                "--title",
                title,
                "--body-file",
                ReleasePath.PR_BODY
              )
            } else {
              yield* run(
                "gh",
                "pr",
                "create",
                "--head",
                branch,
                "--base",
                "main",
                "--title",
                title,
                "--body-file",
                ReleasePath.PR_BODY
              ).pipe(
                Effect.mapError(
                  ({ message }) =>
                    new ReleaseError({
                      message:
                        `Pushed ${branch}, but could not open the pull request automatically. ` +
                        `Enable Settings -> Actions -> General -> Workflow permissions -> "Allow GitHub Actions to create and approve pull requests"` +
                        (repo ? `, or open https://github.com/${repo}/compare/main...${branch}?expand=1` : "") +
                        `. ${message}`
                    })
                )
              )
            }
          }).pipe(
            Effect.catchTags({
              SchemaError: (cause) => Effect.fail(new ReleaseError({ message: cause.message })),
              PlatformError: (cause) => Effect.fail(new ReleaseError({ message: cause.message }))
            })
          )
        ),
      pushTag: ({ commit, tag }) =>
        own(git(...Credential, "push", "origin", `${commit}:refs/tags/${tag}`)).pipe(
          Effect.mapError(({ message }) => new ReleaseError({ message: `Could not push tag ${tag}. ${message}` }))
        ),
      discard: (id) =>
        Effect.asVoid(own(run("gh", "api", "--method", "DELETE", `repos/{owner}/{repo}/releases/${id}`))),
      // gh uploads every file to a draft and publishes it last.
      publish: ({ file: asset, latest, note, tag }) =>
        Effect.asVoid(
          own(
            run(
              "gh",
              "release",
              "create",
              tag,
              "--verify-tag",
              `--latest=${latest}`,
              "--title",
              `Find3r ${tag}`,
              "--notes-file",
              note,
              ...asset
            )
          )
        )
    }
    return Forge.of(forge)
  })
)

const readVersion = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const { version } = yield* Schema.decodeEffect(Package)(yield* file.readFileString("package.json"))
  return version
})

const hasPendingChangeset = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  return (yield* file.readDirectory(".changeset")).some((name) => name.endsWith(".md") && name !== "README.md")
})

const hasChangelogNote = Effect.fnUntraced(function* (version: string) {
  const file = yield* FileSystem.FileSystem
  if (!(yield* file.exists("CHANGELOG.md"))) return false
  const text = yield* file.readFileString("CHANGELOG.md")
  return text.split("\n").includes(`## ${version}`)
})

const isMainCacheWarm = (key: string) =>
  key === ""
    ? Effect.succeed(true)
    : Effect.gen(function* () {
        const body = yield* run(
          "gh",
          "api",
          `repos/{owner}/{repo}/actions/caches?ref=refs/heads/main&key=${encodeURIComponent(key)}&per_page=10`
        )
        const { actions_caches } = yield* Schema.decodeEffect(CacheList)(body)
        return actions_caches.some((one) => one.key === key)
      }).pipe(Effect.orElseSucceed(() => true))

const plan = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const output = yield* Config.String("GITHUB_OUTPUT")
  const cargoCacheKey = yield* Config.String("CARGO_CACHE_KEY").pipe(Config.withDefault(""))
  if ((yield* git("status", "--porcelain")) !== "") {
    return yield* new ReleaseError({ message: "This checkout has changes. Plan a release in a clean clone." })
  }
  const base = yield* git("rev-parse", "HEAD")
  const tree = yield* git("rev-parse", "HEAD^{tree}")
  const current = yield* readVersion
  const hasNote = yield* hasChangelogNote(current)
  const cacheWarm = yield* isMainCacheWarm(cargoCacheKey)

  let next = Option.none<string>()
  if (yield* hasPendingChangeset) {
    yield* run("bunx", "changeset", "version")
    const bumped = yield* readVersion
    if (bumped !== current) next = Option.some(bumped)
    // Leave the checkout clean after inspecting pending changesets.
    yield* git("checkout", "--", ".")
  }

  const decision = yield* Plan({ base, tree, current, hasNote, cacheWarm, next }).pipe(Effect.provide(ForgeLayer))
  const runId = Option.getOrElse(Option.map(decision.runId, String), () => "")
  yield* file.writeFileString(
    output,
    `action=${decision.action}\nversion=${decision.version}\nrun_id=${runId}\nfollow_up=${decision.followUp}\n`,
    { flag: "a" }
  )
  yield* Console.log(
    `${decision.action} ${decision.version}${runId ? ` (reusing merge_group run #${runId})` : ""}${decision.followUp ? " + follow-up version PR" : ""}`
  )
})

const versionStep = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  if ((yield* git("status", "--porcelain")) !== "") {
    return yield* new ReleaseError({ message: "This checkout has changes. Prepare a version PR in a clean clone." })
  }
  const base = yield* git("rev-parse", "HEAD")
  const before = yield* readVersion
  if (!(yield* hasPendingChangeset)) {
    yield* Console.log("No pending changesets; nothing to open.")
    return
  }
  yield* run("bunx", "changeset", "version")
  const version = yield* readVersion
  if (version === before) {
    yield* Console.log("Only empty changesets found; nothing to release.")
    return
  }
  const note = yield* NoteOf(yield* file.readFileString("CHANGELOG.md"), version)
  yield* git("add", "--all")
  yield* git(...Author, "commit", "--quiet", "--message", `release(find3r): v${version}`)
  const opened = yield* OpenVersion({
    base,
    branch: ReleasePath.BRANCH,
    version,
    note: `Release \`v${version}\` via the merge queue.\n\n${note}`
  }).pipe(Effect.provide(ForgeLayer))
  yield* Console.log(
    opened
      ? `Opened or updated ${ReleasePath.BRANCH} pull request for v${version}.`
      : "main has moved; newer release run supersedes this version PR."
  )
})

/** The archives in the release folder, in a fixed order. */
const readArchive = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const version = yield* readVersion
  const other: ReadonlyArray<string> = [ReleasePath.SUM, ReleasePath.NOTE, path.basename(ReleasePath.PR_BODY)]
  const name = (yield* file.readDirectory(ReleasePath.FOLDER)).filter((one) => !other.includes(one)).sort()
  const problem = ArchiveProblem(version, name)
  if (problem !== undefined) return yield* new ReleaseError({ message: problem })
  const sum = yield* Effect.forEach(name, (one) =>
    Effect.map(file.readFile(path.join(ReleasePath.FOLDER, one)), (body) => ({
      name: one,
      sum: new Bun.CryptoHasher("sha256").update(body).digest("hex")
    }))
  )
  return { version, name, sum: SumOf(sum) }
})

const collect = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const { sum, version } = yield* readArchive
  yield* file.writeFileString(`${ReleasePath.FOLDER}/${ReleasePath.SUM}`, sum)
  const note = (yield* file.exists("CHANGELOG.md"))
    ? yield* NoteOf(yield* file.readFileString("CHANGELOG.md"), version)
    : "Nothing to release.\n"
  yield* file.writeFileString(`${ReleasePath.FOLDER}/${ReleasePath.NOTE}`, note)
  yield* Console.log(`${sum}\n${note}`)
})

const publish = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const { name, sum, version } = yield* readArchive
  if ((yield* file.readFileString(`${ReleasePath.FOLDER}/${ReleasePath.SUM}`)) !== sum) {
    return yield* new ReleaseError({ message: "The files differ from SHA256SUMS." })
  }
  const expectedNote = yield* NoteOf(yield* file.readFileString("CHANGELOG.md"), version)
  const actualNote = yield* file.readFileString(`${ReleasePath.FOLDER}/${ReleasePath.NOTE}`)
  if (actualNote !== expectedNote) {
    return yield* new ReleaseError({ message: "NOTES.md does not match CHANGELOG.md for this version." })
  }
  yield* Publish({
    commit: yield* git("rev-parse", "HEAD"),
    version,
    note: `${ReleasePath.FOLDER}/${ReleasePath.NOTE}`,
    file: [...name, ReleasePath.SUM].map((one) => `${ReleasePath.FOLDER}/${one}`)
  }).pipe(Effect.provide(ForgeLayer))
  yield* Console.log(`Released v${version}.`)
})

const usage = new ReleaseError({ message: "Name a step: plan, version, collect or publish." })
const program = Effect.gen(function* () {
  const name = Bun.argv[2]
  if (name === "plan") yield* plan
  else if (name === "version") yield* versionStep
  else if (name === "collect") yield* collect
  else if (name === "publish") yield* publish
  else return yield* usage
})

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
