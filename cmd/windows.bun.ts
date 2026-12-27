import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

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
  NewestKit,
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

const root = resolve(import.meta.dirname, "..")
const edge = Bun.argv[3] === "edge"
/** What Edge calls its folder and its window, so that both apps can be there. */
const Name = edge
  ? { FOLDER: "Find3r-Edge", WINDOW: "Find3r-Edge.exe" }
  : { FOLDER: PackageFolder, WINDOW: PackageFile.WINDOW }
const Folder = {
  WORK: join(root, edge ? ".build/windows-edge" : ".build/windows"),
  RELEASE: join(root, ".build/release"),
  EVIDENCE: join(root, ".eval/windows"),
  TARGET: process.env["CARGO_TARGET_DIR"] ?? join(homedir(), ".cache", "find3r-gpui-target"),
  /** Where the package is unpacked: people have spaces and other scripts in their folder names. */
  UNPACKED: join(root, edge ? ".build/windows-edge" : ".build/windows", "แกะแล้ว new folder"),
  KIT: "C:\\Program Files (x86)\\Windows Kits\\10\\bin"
} as const
const Source = {
  MANIFEST: "app/desktop/gpui/Cargo.toml",
  HELPER: "app/desktop/main.bun.ts",
  /** Built by `bun cmd/edge.bun.ts service`. */
  SERVICE: ".build/edge/find3r-service.exe",
  QUESTION: "app/desktop/frame/app-status.in.ndjson",
  ICON: "deploy/icon.ico",
  CAMERA: "deploy/window.ps1"
} as const
const CargoFlag = ["--release", "--locked", "--quiet", "--manifest-path", Source.MANIFEST, "--bin", "find3r-gpui"]
const HelperFlag = [
  "--compile",
  "--aot",
  "--minify",
  "--keep-names",
  // Neither the working directory's .env nor its bunfig.toml may reach an installed app.
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
  "--windows-hide-console",
  `--windows-icon=${Source.ICON}`,
  "--windows-title=Find3r",
  "--windows-publisher=Find3r",
  "--windows-description=Find3r helper"
]
const ScriptFlag = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]
const LiveFlag = ["x", "--bun", "vitest", "run", "--config", "vitest.live.config.ts", "cmd/helper.bun.test.ts"]
const FakeFlag = ["build", "--locked", "--quiet", "--manifest-path", Source.MANIFEST, "--bin", "find3r-fake"]
/** Good only for the empty data folders of these checks. It keeps them away from the user's own key. */
const CheckKey = "0".repeat(64)

const windowsOnly = Effect.suspend(() =>
  process.platform === "win32"
    ? Effect.void
    : Effect.fail(new WindowsError({ message: "The Windows app builds and runs on Windows only." }))
)

/**
 * The environment without what would change a check: a developer's own settings, and PowerShell 7's modules. A check
 * reports nothing, also with a program that is about to be released.
 */
const plainEnv = (own: Readonly<Record<string, string>>) => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      (one): one is [string, string] => one[1] !== undefined && !/^(?:FIND3R_|PSModulePath$)/i.test(one[0])
    )
  ),
  FIND3R_REPORT: "false",
  ...own
})

const run = Effect.fnUntraced(function* (
  command: string,
  option: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>
) {
  const child = yield* ChildProcess.make(command, option, {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    env
  })
  const code = yield* child.exitCode
  if (code !== 0) return yield* new WindowsError({ message: `${command} ended with ${code}.` })
}, Effect.scoped)

/** The shader compiler of the newest Windows SDK. GPUI itself looks for one version only. */
const findShaderCompiler = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const name = yield* file.readDirectory(Folder.KIT).pipe(Effect.orElseSucceed(() => []))
  const pathOf = (version: string) => join(Folder.KIT, version, "x64", "fxc.exe")
  const version = NewestKit(name, (one) => existsSync(pathOf(one)))
  if (!version) return yield* new WindowsError({ message: `No Windows SDK with fxc.exe in ${Folder.KIT}.` })
  return pathOf(version)
})

/** The crate's `build.rs` puts the icon and the version of package.json into it. */
const buildWindow = Effect.fnUntraced(function* (output: string) {
  const file = yield* FileSystem.FileSystem
  const shader = process.env["GPUI_FXC_PATH"] ?? (yield* findShaderCompiler)
  yield* run("cargo", ["build", ...CargoFlag], {
    ...process.env,
    CARGO_TARGET_DIR: Folder.TARGET,
    GPUI_FXC_PATH: shader,
    FIND3R_EDGE_WINDOW: `${edge}`
  })
  yield* file.copyFile(join(Folder.TARGET, "release", "find3r-gpui.exe"), output)
})

const build = Effect.gen(function* () {
  yield* windowsOnly
  const file = yield* FileSystem.FileSystem
  const version = yield* ReadVersion(root)
  const report = yield* ReportDefine(process.env["FIND3R_REPORT_DSN"])
  const output = join(Folder.WORK, Name.FOLDER)
  yield* file.remove(Folder.WORK, { recursive: true, force: true })
  yield* file.makeDirectory(output, { recursive: true })
  yield* Effect.all(
    [
      buildWindow(join(output, Name.WINDOW)),
      edge
        ? file.copyFile(join(root, Source.SERVICE), join(output, PackageFile.HELPER))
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
        edge ? "edge-windows" : "windows",
        join(output, PackageFile.NOTICE)
      ),
      file.copyFile(join(root, "LICENSE"), join(output, PackageFile.LICENSE))
    ],
    { concurrency: "unbounded", discard: true }
  )
  yield* Console.log(output)
})

/** The tar that comes with Windows 10 and later, and with macOS, also writes zip files. Git's own one does not. */
const tar =
  process.platform === "win32" ? join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe") : "tar"

const askHelper = Effect.fnUntraced(
  function* (folder: string) {
    const file = yield* FileSystem.FileSystem
    const child = yield* ChildProcess.make(join(folder, Name.FOLDER, PackageFile.HELPER), [], {
      cwd: folder,
      stdin: file.stream(join(root, Source.QUESTION)),
      stderr: "inherit",
      env: plainEnv({ FIND3R_DATA_DIR: join(folder, "data"), FIND3R_MASTER_KEY: CheckKey })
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
    ...(license === (yield* file.readFileString(join(root, "LICENSE"))) ? [] : ["The LICENSE is another one."])
  ])
  yield* Console.log("The package holds its four files, of this version. Now its helper answers.")
  const answer = AnswerProblem(yield* askHelper(Folder.UNPACKED), version)
  yield* refuse(answer === undefined ? [] : [answer])
  // The same program again, with a real provider and a download.
  yield* run("bun", LiveFlag, { ...process.env, FIND3R_HELPER: unpacked(PackageFile.HELPER) })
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
  const version = yield* ReadVersion(root)
  if (!(yield* file.exists(join(Folder.WORK, Name.FOLDER)))) {
    return yield* new WindowsError({ message: "Run bun run build:windows first." })
  }
  const name = edge
    ? EdgeArchive[EdgeHost.WINDOWS](process.env["FIND3R_EDGE_VERSION"] ?? `${version}-edge.dev`)
    : ArchiveName[Archive.WINDOWS](version)
  const archive = join(Folder.WORK, name)
  yield* file.remove(archive, { force: true })
  yield* RunIn(Folder.WORK, tar, "-a", "-c", "-f", name, Name.FOLDER)
  yield* file.remove(Folder.UNPACKED, { recursive: true, force: true })
  yield* file.makeDirectory(Folder.UNPACKED, { recursive: true })
  // Relative, because tar.exe reads its arguments in the code page of the machine.
  yield* RunIn(Folder.UNPACKED, tar, "-x", "-f", join("..", name))

  yield* edge ? judgeEdge(version) : judge(version)

  yield* file.makeDirectory(Folder.RELEASE, { recursive: true })
  yield* file.rename(archive, join(Folder.RELEASE, name))
  const { size } = yield* file.stat(join(Folder.RELEASE, name))
  yield* Console.log(`${join(Folder.RELEASE, name)} ${Math.round(Number(size) / 1_000_000)} MB`)
})

const requirePackage = Effect.gen(function* () {
  yield* windowsOnly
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
  yield* run(
    "powershell.exe",
    [...ScriptFlag, join(root, Source.CAMERA), "-Program", window, "-Picture", picture, "-Report", report, ...option],
    plainEnv({ FIND3R_DATA_DIR: data, FIND3R_MASTER_KEY: CheckKey, RUST_BACKTRACE: "1", ...own })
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
  yield* run("cargo", FakeFlag, { ...process.env, CARGO_TARGET_DIR: Folder.TARGET })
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
