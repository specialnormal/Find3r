import { tmpdir } from "node:os"

import { Effect, FileSystem, Path, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"

import { SortNote } from "./release"

/**
 * Shared Git, subprocess and isolated Changesets helpers for `cmd/ci.bun.ts` and `cmd/release.bun.ts`.
 */

export class ShellError extends Schema.TaggedError<ShellError>()("ShellError", { message: Schema.String }) {}

export const PackageSchema = Schema.fromJsonString(Schema.Struct({ version: Schema.String }))

export const Run = Effect.fnUntraced(
  function* (command: string, ...argument: ReadonlyArray<string>) {
    const child = yield* ChildProcess.make(command, argument, { stdin: "ignore", stderr: "inherit" })
    const [output, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], {
      concurrency: 2
    })
    if (code !== 0) {
      return yield* new ShellError({ message: `${command} ${argument.join(" ")} ended with ${code}.` })
    }
    return output.trim()
  },
  Effect.scoped,
  Effect.catchTag("PlatformError", (cause) => Effect.fail(new ShellError({ message: cause.message })))
)

export const RunIn = Effect.fnUntraced(
  function* (cwd: string, command: string, ...argument: ReadonlyArray<string>) {
    const child = yield* ChildProcess.make(command, argument, { cwd, stdin: "ignore", stderr: "inherit" })
    const [output, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], {
      concurrency: 2
    })
    if (code !== 0) {
      return yield* new ShellError({ message: `${command} ${argument.join(" ")} ended with ${code}.` })
    }
    return output.trim()
  },
  Effect.scoped,
  Effect.catchTag("PlatformError", (cause) => Effect.fail(new ShellError({ message: cause.message })))
)

export const RunInherit = Effect.fnUntraced(
  function* (command: string, ...argument: ReadonlyArray<string>) {
    const child = yield* ChildProcess.make(command, argument, {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit"
    })
    const code = yield* child.exitCode
    if (code !== 0) {
      return yield* new ShellError({ message: `${command} ${argument.join(" ")} ended with ${code}.` })
    }
  },
  Effect.scoped,
  Effect.catchTag("PlatformError", (cause) => Effect.fail(new ShellError({ message: cause.message })))
)

export const Git = (...argument: ReadonlyArray<string>) => Run("git", ...argument)

export const ReadVersion = (dir = ".") =>
  Effect.gen(function* () {
    const file = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { version } = yield* Schema.decodeEffect(PackageSchema)(
      yield* file.readFileString(path.join(dir, "package.json"))
    )
    return version
  })

export const HasPendingChangeset = (dir = ".") =>
  Effect.gen(function* () {
    const file = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const folder = path.join(dir, ".changeset")
    if (!(yield* file.exists(folder))) return false
    return (yield* file.readDirectory(folder)).some((name) => name.endsWith(".md") && name !== "README.md")
  })

/**
 * Runs `changeset version` in `dir` and, when that made a new version, puts its notes in one order (`SortNote`). Every
 * step that makes or checks a version commit runs this, so they all produce the same tree.
 */
export const Version = (dir = ".") =>
  Effect.gen(function* () {
    const file = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const before = yield* ReadVersion(dir)
    yield* RunIn(dir, "bun", "./node_modules/.bin/changeset", "version")
    const changelog = path.join(dir, "CHANGELOG.md")
    if ((yield* ReadVersion(dir)) === before || !(yield* file.exists(changelog))) return
    yield* file.writeFileString(changelog, SortNote(yield* file.readFileString(changelog)))
  })

/**
 * Checks out `ref` into a scratch detached worktree under `os.tmpdir()` (outside the enclosing checkout so module
 * resolution never walks up to a newer checkout's `node_modules`), installs `ref`'s frozen dependencies, runs its own
 * `@changesets/cli`, and returns the resulting versions, `CHANGELOG.md` text and Git tree SHA.
 */
export const SimulateChangesetVersion = (ref: string) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const file = yield* FileSystem.FileSystem
      const work = yield* file.makeTempDirectory({ directory: tmpdir(), prefix: "find3r-version-" })
      yield* Git("worktree", "add", "--detach", "--quiet", work, ref)
      return work
    }),
    (work) =>
      Effect.gen(function* () {
        const file = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const before = yield* ReadVersion(work)
        if (yield* HasPendingChangeset(work)) {
          yield* RunIn(work, "bun", "install", "--frozen-lockfile", "--ignore-scripts")
          yield* Version(work)
        }
        const after = yield* ReadVersion(work)
        const changelogPath = path.join(work, "CHANGELOG.md")
        const changelog = (yield* file.exists(changelogPath)) ? yield* file.readFileString(changelogPath) : ""
        yield* RunIn(work, "git", "add", "--all")
        const tree = yield* RunIn(work, "git", "write-tree")
        return { before, after, changelog, tree }
      }),
    (work) =>
      Git("worktree", "remove", "--force", work).pipe(
        Effect.andThen(
          Effect.flatMap(FileSystem.FileSystem, (file) => file.remove(work, { recursive: true, force: true }))
        ),
        Effect.ignore
      )
  )
