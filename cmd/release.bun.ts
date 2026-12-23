import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, Console, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

import {
  ArchiveProblem,
  CloseObsolete,
  FindIntroducing,
  Forge,
  NoteOf,
  OpenVersion,
  Plan,
  Publish,
  ReleaseError,
  SumOf,
  type ForgeInterface,
  type HistoryEntry
} from "./release"

/**
 * The release steps the workflows call.
 *
 *   plan      finds the introducing commit for an unpublished version (or pending changesets) on main
 *   version   turns pending changesets into a commit on `release/version` and opens/updates this repo's PR to main
 *   close     closes an obsolete open `release/version` PR owned by this repo when no changesets remain
 *   collect   checks that every archive exists, and adds their sums and the notes
 *   publish   verifies origin/main ancestry, sums and notes, pushes ONLY the release tag on HEAD, then publishes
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

const runIn = Effect.fnUntraced(
  function* (cwd: string, command: string, ...argument: ReadonlyArray<string>) {
    const child = yield* ChildProcess.make(command, argument, { cwd, stdin: "ignore", stderr: "inherit" })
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
const RestPullList = Schema.fromJsonString(
  Schema.Array(
    Schema.Array(
      Schema.Struct({
        number: Schema.Int,
        head: Schema.Struct({
          ref: Schema.String,
          repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String }))
        })
      })
    )
  )
)

const requireMainRef = Effect.gen(function* () {
  const ref = yield* Config.String("GITHUB_REF").pipe(Config.withDefault(""))
  if (ref !== "" && ref !== "refs/heads/main") {
    return yield* new ReleaseError({
      message: `Release commands may run only on refs/heads/main (got ${ref}).`
    })
  }
})

/** Runs `bunx changeset version` in a scratch worktree at `ref` and returns its resulting tree SHA and version. */
const simulateChangesetVersion = (ref: string) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const file = yield* FileSystem.FileSystem
      yield* file.makeDirectory(".eval", { recursive: true })
      const work = yield* file.makeTempDirectory({ directory: ".eval", prefix: "release-check-" })
      yield* git("worktree", "add", "--detach", "--quiet", work, ref)
      return work
    }),
    (work) =>
      Effect.gen(function* () {
        const file = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const changesetDir = path.join(work, ".changeset")
        const waiting = (yield* file.readDirectory(changesetDir)).some(
          (name) => name.endsWith(".md") && name !== "README.md"
        )
        if (waiting) yield* runIn(work, "bunx", "changeset", "version")
        const after = (yield* Schema.decodeEffect(Package)(yield* file.readFileString(path.join(work, "package.json"))))
          .version
        yield* runIn(work, "git", "add", "--all")
        const tree = yield* runIn(work, "git", "write-tree")
        return { after, tree }
      }),
    (work) =>
      git("worktree", "remove", "--force", work).pipe(
        Effect.andThen(
          Effect.flatMap(FileSystem.FileSystem, (file) => file.remove(work, { recursive: true, force: true }))
        ),
        Effect.ignore
      )
  )

const ForgeLayer = Layer.effect(
  Forge,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const file = yield* FileSystem.FileSystem
    const repo = yield* Config.String("GH_REPO").pipe(Config.withDefault(""))
    const owner = repo.split("/")[0] ?? ""
    const own = Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
    const remote = (name: string) =>
      Effect.map(git(...Credential, "ls-remote", "origin", name), (line) => line.split("\t")[0] ?? "")

    /** Finds open PRs from THIS repository's `branch` to `main` via the REST endpoint with pagination. */
    const findOwnPull = (branch: string) =>
      own(
        Effect.gen(function* () {
          if (owner === "" || !repo.includes("/")) {
            return yield* new ReleaseError({ message: "GH_REPO is required to identify this repository's PR." })
          }
          const headQuery = encodeURIComponent(`${owner}:${branch}`)
          const listText = yield* run(
            "gh",
            "api",
            "--paginate",
            "--slurp",
            `repos/{owner}/{repo}/pulls?state=open&base=main&head=${headQuery}&per_page=100`
          )
          const pages = yield* Schema.decodeEffect(RestPullList)(listText)
          return pages.flat().filter((one) => one.head.ref === branch && one.head.repo?.full_name === repo)
        }).pipe(Effect.catchTag("SchemaError", (cause) => Effect.fail(new ReleaseError({ message: cause.message }))))
      )

    const forge: ForgeInterface = {
      main: own(remote("refs/heads/main")),
      onMainFirstParent: (commit) =>
        own(
          Effect.gen(function* () {
            yield* git(...Credential, "fetch", "--quiet", "--no-tags", "origin", "refs/heads/main")
            const list = yield* git("rev-list", "--first-parent", "FETCH_HEAD")
            return list.split("\n").includes(commit)
          })
        ),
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
      openVersionPull: ({ branch, note, version }) =>
        own(
          Effect.gen(function* () {
            const ref = `refs/heads/${branch}`
            const previous = yield* remote(ref)
            yield* git(...Credential, "push", `--force-with-lease=${ref}:${previous}`, "origin", `HEAD:${ref}`)
            yield* file.makeDirectory(ReleasePath.FOLDER, { recursive: true })
            yield* file.writeFileString(ReleasePath.PR_BODY, note)
            const open = yield* findOwnPull(branch)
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
            Effect.catchTag("PlatformError", (cause) => Effect.fail(new ReleaseError({ message: cause.message })))
          )
        ),
      closeVersionPull: (branch) =>
        own(
          Effect.gen(function* () {
            const open = yield* findOwnPull(branch)
            for (const one of open) {
              yield* run(
                "gh",
                "pr",
                "close",
                String(one.number),
                "--comment",
                "No pending changesets remain on main; closing obsolete release pull request."
              )
            }
            const ref = `refs/heads/${branch}`
            const previous = yield* remote(ref)
            if (previous !== "") {
              yield* Effect.ignore(
                git(...Credential, "push", `--force-with-lease=${ref}:${previous}`, "origin", `:${ref}`)
              )
            }
          })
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

const hasChangelogNoteAt = (commit: string, version: string) =>
  git("show", `${commit}:CHANGELOG.md`).pipe(
    Effect.map((text) => text.split("\n").includes(`## ${version}`)),
    Effect.orElseSucceed(() => false)
  )

/**
 * Walks main's first-parent commits until `package.json`'s version changes (no fixed cap), locates the introducing
 * commit `A`, and decides purity by requiring `changeset version` on `A^1` to produce the exact Git tree of `A`.
 */
const inspectIntroducing = (current: string) =>
  Effect.gen(function* () {
    const revText = yield* git("rev-list", "--first-parent", "HEAD")
    const commits = revText.split("\n").filter((line) => line.length > 0)
    const history: HistoryEntry[] = []
    for (const commit of commits) {
      const pkgText = yield* git("show", `${commit}:package.json`).pipe(Effect.option)
      if (Option.isNone(pkgText)) break
      const decoded = yield* Schema.decodeEffect(Package)(pkgText.value).pipe(Effect.option)
      if (Option.isNone(decoded) || decoded.value.version !== current) break
      history.push({ commit, version: current, pure: false })
    }
    const found = FindIntroducing(history, current)
    if (Option.isNone(found)) return Option.none()
    const introducing = found.value.commit
    const parent = yield* git("rev-parse", "--verify", `${introducing}^1`).pipe(Effect.option)
    if (Option.isNone(parent)) return Option.some({ commit: introducing, pure: false })
    const actualTree = yield* git("rev-parse", `${introducing}^{tree}`)
    const expected = yield* simulateChangesetVersion(parent.value)
    const pure = expected.tree === actualTree && expected.after === current
    return Option.some({ commit: introducing, pure })
  })

const plan = Effect.gen(function* () {
  yield* requireMainRef
  const file = yield* FileSystem.FileSystem
  const output = yield* Config.String("GITHUB_OUTPUT")
  const skipUnpublished = yield* Config.Boolean("SKIP_UNPUBLISHED").pipe(Config.withDefault(false))
  if ((yield* git("status", "--porcelain")) !== "") {
    return yield* new ReleaseError({ message: "This checkout has changes. Plan a release in a clean clone." })
  }
  const base = yield* git("rev-parse", "HEAD")
  const current = yield* readVersion
  const introduced = yield* inspectIntroducing(current)
  const noteCommit = Option.isSome(introduced) ? introduced.value.commit : base
  const hasNote = yield* hasChangelogNoteAt(noteCommit, current)

  let next = Option.none<string>()
  if (yield* hasPendingChangeset) {
    yield* run("bunx", "changeset", "version")
    const bumped = yield* readVersion
    if (bumped !== current) next = Option.some(bumped)
    // Leave the checkout clean after inspecting pending changesets.
    yield* git("checkout", "--", ".")
  }

  const decision = yield* Plan({ base, current, hasNote, introduced, next, skipUnpublished }).pipe(
    Effect.provide(ForgeLayer)
  )
  const targetCommit = Option.getOrElse(decision.targetCommit, () => "")
  yield* file.writeFileString(
    output,
    `action=${decision.action}\nversion=${decision.version}\ntarget_commit=${targetCommit}\nfollow_up=${decision.followUp}\nclose_obsolete=${decision.closeObsolete}\n`,
    { flag: "a" }
  )
  if (Option.isSome(decision.skippedImpure)) {
    yield* Console.log(
      `Skipping impure unpublished v${current} at ${decision.skippedImpure.value.slice(0, 12)}; opening next version PR v${decision.version}.`
    )
  } else {
    yield* Console.log(
      `${decision.action} ${decision.version}${targetCommit ? ` at ${targetCommit.slice(0, 12)}` : ""}${decision.followUp ? " + follow-up version PR" : ""}${decision.closeObsolete ? " (check obsolete version PR)" : ""}`
    )
  }
})

const versionStep = Effect.gen(function* () {
  yield* requireMainRef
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

const closeStep = Effect.gen(function* () {
  yield* requireMainRef
  const base = yield* git("rev-parse", "HEAD")
  const closed = yield* CloseObsolete({ base, branch: ReleasePath.BRANCH }).pipe(Effect.provide(ForgeLayer))
  yield* Console.log(
    closed ? `Checked and closed any obsolete ${ReleasePath.BRANCH} pull request.` : "main has moved; skipping close."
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
  yield* requireMainRef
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

const usage = new ReleaseError({ message: "Name a step: plan, version, close, collect or publish." })
const program = Effect.gen(function* () {
  const name = Bun.argv[2]
  if (name === "plan") yield* plan
  else if (name === "version") yield* versionStep
  else if (name === "close") yield* closeStep
  else if (name === "collect") yield* collect
  else if (name === "publish") yield* publish
  else return yield* usage
})

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
