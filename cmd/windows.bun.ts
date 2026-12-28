import { join } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, FileSystem, Stream } from "effect"
import { ChildProcess } from "effect/process"

import { Archive, ArchiveName } from "@/shared/config/update.config"

import { EdgeArchive, EdgeHost } from "./edge"
import { ReadVersion, RunIn, RunInherit } from "./git.bun"
import { ReportDefine } from "./report"
import {
  AnswerProblem,
  FileProblem,
  FullVersion,
  HealthyScene,
  LookProblem,
  NoticeProblem,
  PackageFile,
  PackageFolder,
  ProgramProblem,
  ReadLook,
  Scene,
  ScenePlay,
  SceneProblem,
  WindowsError
} from "./windows"
import {
  BuildWindow,
  CheckKey,
  Folder,
  HelperFlag,
  IsEdge,
  PlainEnv,
  Root,
  Run,
  Source,
  Tar,
  WindowsOnly
} from "./windows-kit.bun"

/**
 * The Windows app, as `deploy/gpui.sh` and `deploy/mac.sh` make the Mac app. A program and no shell script, because a
 * Windows machine need not have bash.
 *
 * `edge` after a step makes Find3r Edge instead, whose service `cmd/edge.bun.ts` has built and judges.
 *
 *   build  the window, the compiled helper and the licences into .build/windows/Find3r
 *   pack   that folder into .build/release/Find3r-<version>-windows-x64.zip, and checks what a person unpacks
 *   look   opens the unpacked app, takes its picture into .eval/windows and closes it
 *   scene  opens it again with the scripted helper, uses it and takes more pictures into .eval/windows
 */

/** What Edge calls its folder and its window, so that both apps can be there. */
const Name = IsEdge
  ? { FOLDER: "Find3r-Edge", WINDOW: "Find3r-Edge.exe" }
  : { FOLDER: PackageFolder, WINDOW: PackageFile.WINDOW }
const ScriptFlag = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]
const LiveFlag = ["x", "--bun", "vitest", "run", "--config", "vitest.live.config.ts", "cmd/helper.bun.test.ts"]
const FakeFlag = ["build", "--locked", "--quiet", "--manifest-path", Source.MANIFEST, "--bin", "find3r-fake"]

const build = Effect.gen(function* () {
  yield* WindowsOnly
  const file = yield* FileSystem.FileSystem
  const version = yield* ReadVersion(Root)
  const report = yield* ReportDefine(process.env["FIND3R_REPORT_DSN"])
  const output = join(Folder.WORK, Name.FOLDER)
  yield* file.remove(Folder.WORK, { recursive: true, force: true })
  yield* file.makeDirectory(output, { recursive: true })
  yield* Effect.all(
    [
      BuildWindow(join(output, Name.WINDOW)),
      IsEdge
        ? file.copyFile(join(Root, Source.SERVICE), join(output, PackageFile.HELPER))
        : RunInherit(
            "bun",
            "build",
            ...HelperFlag,
            `--windows-version=${FullVersion(version)}`,
            ...(report === undefined ? [] : ["--define", report]),
            Source.HELPER,
            "--outfile",
            join(output, PackageFile.HELPER)
          ),
      RunInherit(
        "bun",
        "--no-env-file",
        "cmd/notice.bun.ts",
        IsEdge ? "edge-windows" : "windows",
        join(output, PackageFile.NOTICE)
      ),
      file.copyFile(join(Root, "LICENSE"), join(output, PackageFile.LICENSE))
    ],
    { concurrency: "unbounded", discard: true }
  )
  yield* Console.log(output)
})

const askHelper = Effect.fnUntraced(
  function* (folder: string) {
    const file = yield* FileSystem.FileSystem
    const child = yield* ChildProcess.make(join(folder, Name.FOLDER, PackageFile.HELPER), [], {
      cwd: folder,
      stdin: file.stream(join(Root, Source.QUESTION)),
      stderr: "inherit",
      env: PlainEnv({ FIND3R_DATA_DIR: join(folder, "data"), FIND3R_MASTER_KEY: CheckKey })
    })
    return yield* Stream.mkString(Stream.decodeText(child.stdout))
  },
  Effect.scoped,
  Effect.timeout("1 minute")
)

const listFile = Effect.fnUntraced(function* (folder: string) {
  const file = yield* FileSystem.FileSystem
  const name = yield* file.readDirectory(folder, { recursive: true })
  const kept = yield* Effect.filter(name, (one) =>
    Effect.map(file.stat(join(folder, one)), ({ type }) => type !== "Directory")
  )
  return kept.sort()
})

const refuse = Effect.fnUntraced(function* (problem: ReadonlyArray<string>) {
  if (problem.length > 0) return yield* new WindowsError({ message: problem.join("\n") })
})

/** What a person unpacks: the files, the version of each program, the notices and an answer from the helper. */
const judge = Effect.fnUntraced(function* (version: string) {
  const file = yield* FileSystem.FileSystem
  yield* refuse(FileProblem(yield* listFile(Folder.UNPACKED)))
  const unpacked = (one: PackageFile) => join(Folder.UNPACKED, PackageFolder, one)
  const program = yield* Effect.forEach([PackageFile.WINDOW, PackageFile.HELPER], (one) =>
    Effect.map(file.readFile(unpacked(one)), (body) => ProgramProblem(one, body, version))
  )
  const license = yield* file.readFileString(unpacked(PackageFile.LICENSE))
  yield* refuse([
    ...program.flat(),
    ...NoticeProblem(yield* file.readFileString(unpacked(PackageFile.NOTICE))),
    ...(license === (yield* file.readFileString(join(Root, "LICENSE"))) ? [] : ["The LICENSE is another one."])
  ])
  yield* Console.log("The package holds its four files, of this version. Now its helper answers.")
  const answer = AnswerProblem(yield* askHelper(Folder.UNPACKED), version)
  yield* refuse(answer === undefined ? [] : [answer])
  // The same program again, with a real provider and a download.
  yield* Run("bun", LiveFlag, { ...process.env, FIND3R_HELPER: unpacked(PackageFile.HELPER) })
})

/** The rest of what Edge must be is the same on every system. */
const judgeEdge = Effect.fnUntraced(function* (version: string) {
  const file = yield* FileSystem.FileSystem
  const window = yield* file.readFile(join(Folder.UNPACKED, Name.FOLDER, Name.WINDOW))
  yield* refuse(ProgramProblem(PackageFile.WINDOW, window, version))
  yield* RunInherit("bun", "--no-env-file", "cmd/edge.bun.ts", "check", EdgeHost.WINDOWS, Folder.UNPACKED)
})

const pack = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const version = yield* ReadVersion(Root)
  if (!(yield* file.exists(join(Folder.WORK, Name.FOLDER)))) {
    return yield* new WindowsError({ message: "Run bun run build:windows first." })
  }
  const name = IsEdge
    ? EdgeArchive[EdgeHost.WINDOWS](process.env["FIND3R_EDGE_VERSION"] ?? `${version}-edge.dev`)
    : ArchiveName[Archive.WINDOWS](version)
  const archive = join(Folder.WORK, name)
  yield* file.remove(archive, { force: true })
  yield* RunIn(Folder.WORK, Tar, "-a", "-c", "-f", name, Name.FOLDER)
  yield* file.remove(Folder.UNPACKED, { recursive: true, force: true })
  yield* file.makeDirectory(Folder.UNPACKED, { recursive: true })
  // Relative, because tar.exe reads its arguments in the code page of the machine.
  yield* RunIn(Folder.UNPACKED, Tar, "-x", "-f", join("..", name))

  yield* IsEdge ? judgeEdge(version) : judge(version)

  yield* file.makeDirectory(Folder.RELEASE, { recursive: true })
  yield* file.rename(archive, join(Folder.RELEASE, name))
  const { size } = yield* file.stat(join(Folder.RELEASE, name))
  yield* Console.log(`${join(Folder.RELEASE, name)} ${Math.round(Number(size) / 1_000_000)} MB`)
})

const requirePackage = Effect.gen(function* () {
  yield* WindowsOnly
  const file = yield* FileSystem.FileSystem
  const window = join(Folder.UNPACKED, Name.FOLDER, Name.WINDOW)
  if (!(yield* file.exists(window))) return yield* new WindowsError({ message: "Run bun run pack:windows first." })
  yield* file.makeDirectory(Folder.EVIDENCE, { recursive: true })
  return window
})

/** Opens the unpacked app, and leaves `<name>.png` and `<name>.json`. */
const photograph = Effect.fnUntraced(function* (
  name: string,
  option: ReadonlyArray<string>,
  own: Readonly<Record<string, string>>
) {
  const file = yield* FileSystem.FileSystem
  const window = yield* requirePackage
  const [picture, report] = [join(Folder.EVIDENCE, `${name}.png`), join(Folder.EVIDENCE, `${name}.json`)]
  yield* Effect.forEach([picture, report], (path) => file.remove(path, { force: true }), { discard: true })
  const data = join(Folder.UNPACKED, name)
  yield* file.remove(data, { recursive: true, force: true })
  yield* Run(
    "powershell.exe",
    [...ScriptFlag, join(Root, Source.CAMERA), "-Program", window, "-Picture", picture, "-Report", report, ...option],
    PlainEnv({ FIND3R_DATA_DIR: data, FIND3R_MASTER_KEY: CheckKey, RUST_BACKTRACE: "1", ...own })
  )
  const seen = yield* ReadLook(yield* file.readFileString(report))
  yield* Console.log(`${picture} ${JSON.stringify(seen)}`)
  return { seen, data: yield* file.readDirectory(data).pipe(Effect.orElseSucceed(() => [])) }
}, Effect.timeout("3 minutes"))

const look = Effect.gen(function* () {
  const { data, seen } = yield* photograph("window", process.env["FIND3R_BUILD_COMMIT"] ? ["-AfterUpdate"] : [], {})
  yield* refuse(LookProblem(seen, data))
})

const walk = Effect.fnUntraced(function* (name: string, wanted: ReadonlyArray<Scene>, helper: string) {
  const file = yield* FileSystem.FileSystem
  const play = join(Folder.WORK, `${name}.json`)
  yield* file.writeFileString(play, JSON.stringify(ScenePlay(wanted)))
  const { seen } = yield* photograph(name, ["-Scene", play], { FIND3R_SERVICE: helper })
  for (const problem of SceneProblem(wanted, seen.scene))
    yield* Console.log(`::warning title=Windows picture::${problem}`)
  if (!seen.alive) return yield* new WindowsError({ message: "The window ended by itself." })
})

/**
 * For a person to look at. Real keys depend on the window being in front, so a picture that seems wrong is only said.
 * A window that ends by itself is a fault whatever happened to the keys.
 */
const scene = Effect.gen(function* () {
  yield* requirePackage
  const file = yield* FileSystem.FileSystem
  yield* Run("cargo", FakeFlag, { ...process.env, CARGO_TARGET_DIR: Folder.TARGET })
  const fake = join(Folder.TARGET, "debug", "find3r-fake.exe")
  // The scripted helper takes its sample from its own name.
  const healthy = join(Folder.WORK, "sample.healthy")
  yield* file.copyFile(fake, healthy)
  yield* walk("healthy", HealthyScene, healthy)
  yield* walk("scene", Scene, fake)
})

const program = Effect.gen(function* () {
  const name = Bun.argv[2]
  if (name === "build") yield* build
  else if (name === "pack") yield* pack
  else if (name === "look") yield* look
  else if (name === "scene") yield* scene
  else return yield* new WindowsError({ message: "Name a step: build, pack, look or scene, and edge for Find3r Edge." })
})

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
