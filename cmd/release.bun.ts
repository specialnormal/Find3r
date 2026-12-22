import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, Console, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

import {
  ArchiveProblem,
  Forge,
  NoteOf,
  Plan,
  Publish,
  ReleaseAction,
  ReleaseError,
  SumOf,
  type ForgeInterface
} from "./release"

/**
 * The release steps the workflows call. It commits in the checkout it runs in, so use a scratch clone by hand.
 *
 *   plan      turns the changesets into a version commit, and bundles that commit for the build jobs
 *   collect   checks that every archive exists, and adds their sums and the notes
 *   publish   pushes the commit with its tag, then creates the release
 */

const ReleasePath = {
  FOLDER: ".build/release",
  BUNDLE: ".build/release/tree.bundle",
  SUM: "SHA256SUMS",
  NOTE: "NOTES.md"
} as const

/** The name a bundle needs for its commit. .github/actions/prepare reads it. */
const TreeRef = "refs/heads/find3r-tree"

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

/** One list for each page. */
const Listed = Schema.fromJsonString(
  Schema.Array(Schema.Array(Schema.Struct({ id: Schema.Int, tag_name: Schema.String, draft: Schema.Boolean })))
)

const ForgeLayer = Layer.effect(
  Forge,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const own = Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
    const remote = (name: string) =>
      Effect.map(git(...Credential, "ls-remote", "origin", name), (line) => line.split("\t")[0] ?? "")

    const forge: ForgeInterface = {
      main: own(remote("refs/heads/main")),
      tag: (name) =>
        own(
          Effect.gen(function* () {
            const ref = `refs/tags/${name}`
            if ((yield* remote(ref)) === "") return Option.none()
            yield* git(...Credential, "fetch", "--quiet", "--no-tags", "origin", ref)
            const commit = yield* git("rev-parse", "FETCH_HEAD^{commit}")
            const parent = yield* git("rev-parse", `${commit}^1`)
            const { version } = yield* Schema.decodeEffect(Package)(yield* git("show", `${commit}:package.json`))
            return Option.some({ commit, parent, version })
          }).pipe(Effect.catchTag("SchemaError", (cause) => new ReleaseError({ message: cause.message })))
        ),
      // The list, because asking for one release by its tag cannot tell a draft from nothing at all.
      release: own(
        Effect.gen(function* () {
          const text = yield* run("gh", "api", "--paginate", "--slurp", "repos/{owner}/{repo}/releases?per_page=100")
          const list = yield* Schema.decodeEffect(Listed)(text)
          return list.flat().map(({ draft, id, tag_name }) => ({ id, tag: tag_name, draft }))
        }).pipe(Effect.catchTag("SchemaError", (cause) => new ReleaseError({ message: cause.message })))
      ),
      push: ({ commit, tag }) =>
        own(
          git(...Credential, "push", "--atomic", "origin", `${commit}:refs/heads/main`, `${commit}:refs/tags/${tag}`)
        ).pipe(
          Effect.mapError(
            ({ message }) =>
              new ReleaseError({
                message: `Nothing was pushed or published. If main has moved, the newer run releases. ${message}`
              })
          )
        ),
      discard: (id) =>
        Effect.asVoid(own(run("gh", "api", "--method", "DELETE", `repos/{owner}/{repo}/releases/${id}`))),
      // gh uploads every file to a draft and publishes it last.
      publish: ({ file, latest, note, tag }) =>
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
              ...file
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

const plan = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const release = yield* Config.Boolean("RELEASE").pipe(Config.withDefault(false))
  const output = yield* Config.String("GITHUB_OUTPUT")
  if ((yield* git("status", "--porcelain")) !== "") {
    return yield* new ReleaseError({ message: "This checkout has changes. Plan a release in a clean clone." })
  }
  const base = yield* git("rev-parse", "HEAD")
  const before = yield* readVersion
  // Without any changeset the command counts as failed.
  const waiting = (yield* file.readDirectory(".changeset")).some((name) => name.endsWith(".md") && name !== "README.md")
  if (waiting) yield* run("bunx", "changeset", "version")
  const version = yield* readVersion
  const next = version === before ? Option.none<string>() : Option.some(version)

  // Without a release to make, the build is a trial of the tree as it is.
  const { action, commit } = release
    ? yield* Plan({ base, next }).pipe(Effect.provide(ForgeLayer))
    : { action: ReleaseAction.BUILD, commit: Option.none<string>() }
  const tree = action === ReleaseAction.BUILD && Option.isSome(next)
  if (tree) {
    if (Option.isNone(commit)) {
      yield* git("add", "--all")
      yield* git(...Author, "commit", "--quiet", "--message", `release(find3r): v${version}`)
    }
    yield* git(
      "update-ref",
      TreeRef,
      Option.getOrElse(commit, () => "HEAD")
    )
    yield* file.makeDirectory(ReleasePath.FOLDER, { recursive: true })
    yield* git("bundle", "create", "--quiet", ReleasePath.BUNDLE, `${base}..${TreeRef}`)
  }
  yield* file.writeFileString(output, `action=${action}\nversion=${version}\ntree=${tree}\n`, { flag: "a" })
  yield* Console.log(`${action} ${version}${tree ? "" : ", no new version"}`)
})

/** The archives in the release folder, in a fixed order. */
const readArchive = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const version = yield* readVersion
  const other: ReadonlyArray<string> = [ReleasePath.SUM, ReleasePath.NOTE, path.basename(ReleasePath.BUNDLE)]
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
  // A pull request that releases nothing has no entry for its version.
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
  yield* Publish({
    commit: yield* git("rev-parse", "HEAD"),
    version,
    note: `${ReleasePath.FOLDER}/${ReleasePath.NOTE}`,
    file: [...name, ReleasePath.SUM].map((one) => `${ReleasePath.FOLDER}/${one}`)
  }).pipe(Effect.provide(ForgeLayer))
  yield* Console.log(`Released v${version}.`)
})

const usage = new ReleaseError({ message: "Name a step: plan, collect or publish." })
const program = Effect.gen(function* () {
  const name = Bun.argv[2]
  if (name === "plan") yield* plan
  else if (name === "collect") yield* collect
  else if (name === "publish") yield* publish
  else return yield* usage
})

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
