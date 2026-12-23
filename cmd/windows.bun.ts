import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, FileSystem, Stream } from "effect"
import { ChildProcess } from "effect/process"

import { ReadVersion, RunIn, RunInherit } from "./git.bun"
import {
  AnswerProblem,
  ArchiveName,
  FileProblem,
  FullVersion,
  LookProblem,
  NewestKit,
  NoticeProblem,
  PackageFile,
  PackageFolder,
  ProgramProblem,
  ReadLook,
  ResourceOf,
  WindowsError
} from "./windows"

/**
 * The Windows app, as `deploy/gpui.sh` and `deploy/mac.sh` make the Mac app. A program and no shell script, because a
 * Windows machine need not have bash.
 *
 *   build  the window, the compiled helper and the licences into .build/windows/Find3r
 *   pack   that folder into .build/release/Find3r-<version>-windows-x64.zip, and checks what a person unpacks
 *   look   opens the unpacked app, takes its picture into .eval/windows and closes it
 */

const root = resolve(import.meta.dirname, "..")
const Folder = {
  WORK: join(root, ".build/windows"),
  RELEASE: join(root, ".build/release"),
  EVIDENCE: join(root, ".eval/windows"),
  /** Where the package is unpacked: people have spaces and other scripts in their folder names. */
  UNPACKED: join(root, ".build/windows/แกะแล้ว new folder"),
  KIT: "C:\\Program Files (x86)\\Windows Kits\\10\\bin"
} as const
const Source = {
  MANIFEST: "app/desktop/gpui/Cargo.toml",
  HELPER: "app/desktop/main.bun.ts",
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
/** Good only for the empty data folders of these checks. It keeps them away from the user's own key. */
const CheckKey = "0".repeat(64)

const windowsOnly = Effect.suspend(() =>
  process.platform === "win32"
    ? Effect.void
    : Effect.fail(new WindowsError({ message: "The Windows app builds and runs on Windows only." }))
)

/** The environment without what would change a check: a developer's own settings, and PowerShell 7's modules. */
const plainEnv = (own: Readonly<Record<string, string>>) => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      (one): one is [string, string] => one[1] !== undefined && !/^(?:FIND3R_|PSModulePath$)/i.test(one[0])
    )
  ),
  ...own
})

const findKit = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const name = yield* file.readDirectory(Folder.KIT).pipe(Effect.orElseSucceed(() => []))
  const has = (version: string) =>
    ["fxc.exe", "rc.exe"].every((tool) => existsSync(join(Folder.KIT, version, "x64", tool)))
  const version = NewestKit(name, has)
  if (!version) return yield* new WindowsError({ message: `No Windows SDK with fxc.exe and rc.exe in ${Folder.KIT}.` })
  return join(Folder.KIT, version, "x64")
})

/** Compiles the icon and the version. The file is named after what is in it, so Cargo links again when that changes. */
const makeResource = Effect.fnUntraced(function* (kit: string, version: string) {
  const file = yield* FileSystem.FileSystem
  const work = join(Folder.WORK, "resource")
  yield* file.makeDirectory(work, { recursive: true })
  const [icon, text] = [yield* file.readFile(join(root, Source.ICON)), ResourceOf(version)]
  yield* file.writeFile(join(work, "icon.ico"), icon)
  yield* file.writeFileString(join(work, "find3r.rc"), text)
  const output = `${new Bun.CryptoHasher("sha256").update(icon).update(text).digest("hex").slice(0, 12)}.res`
  yield* RunIn(work, join(kit, "rc.exe"), "/nologo", "/fo", output, "find3r.rc")
  return join(work, output)
})

const buildWindow = Effect.fnUntraced(function* (version: string, output: string) {
  const file = yield* FileSystem.FileSystem
  const kit = yield* findKit
  const resource = yield* makeResource(kit, version)
  const target = process.env["CARGO_TARGET_DIR"] ?? join(homedir(), ".cache", "find3r-gpui-target")
  const child = yield* ChildProcess.make("cargo", ["rustc", ...CargoFlag, "--", "-C", `link-arg=${resource}`], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    // GPUI compiles its shaders with it, and does not find a kit of another version by itself.
    env: { CARGO_TARGET_DIR: target, GPUI_FXC_PATH: process.env["GPUI_FXC_PATH"] ?? join(kit, "fxc.exe") },
    extendEnv: true
  })
  const code = yield* child.exitCode
  if (code !== 0) return yield* new WindowsError({ message: `cargo ended with ${code}.` })
  yield* file.copyFile(join(target, "release", "find3r-gpui.exe"), output)
}, Effect.scoped)

const build = Effect.gen(function* () {
  yield* windowsOnly
  const file = yield* FileSystem.FileSystem
  const version = yield* ReadVersion(root)
  const output = join(Folder.WORK, PackageFolder)
  yield* file.remove(Folder.WORK, { recursive: true, force: true })
  yield* file.makeDirectory(output, { recursive: true })
  yield* Effect.all(
    [
      buildWindow(version, join(output, PackageFile.WINDOW)),
      RunInherit(
        "bun",
        "build",
        ...HelperFlag,
        `--windows-version=${FullVersion(version)}`,
        Source.HELPER,
        "--outfile",
        join(output, PackageFile.HELPER)
      ),
      RunInherit("bun", "--no-env-file", "cmd/notice.bun.ts", "windows", join(output, PackageFile.NOTICE)),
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
    const child = yield* ChildProcess.make(join(folder, PackageFolder, PackageFile.HELPER), [], {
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

const pack = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const version = yield* ReadVersion(root)
  if (!(yield* file.exists(join(Folder.WORK, PackageFolder)))) {
    return yield* new WindowsError({ message: "Run bun run build:windows first." })
  }
  const name = ArchiveName(version)
  const archive = join(Folder.WORK, name)
  yield* file.remove(archive, { force: true })
  yield* RunIn(Folder.WORK, tar, "-a", "-c", "-f", name, PackageFolder)
  yield* file.remove(Folder.UNPACKED, { recursive: true, force: true })
  yield* file.makeDirectory(Folder.UNPACKED, { recursive: true })
  // Relative, because tar.exe reads its arguments in the code page of the machine.
  yield* RunIn(Folder.UNPACKED, tar, "-x", "-f", join("..", name))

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

  yield* file.makeDirectory(Folder.RELEASE, { recursive: true })
  yield* file.rename(archive, join(Folder.RELEASE, name))
  const { size } = yield* file.stat(join(Folder.RELEASE, name))
  yield* Console.log(`${join(Folder.RELEASE, name)} ${Math.round(Number(size) / 1_000_000)} MB`)
})

const look = Effect.gen(function* () {
  yield* windowsOnly
  const file = yield* FileSystem.FileSystem
  const window = join(Folder.UNPACKED, PackageFolder, PackageFile.WINDOW)
  if (!(yield* file.exists(window))) return yield* new WindowsError({ message: "Run bun run pack:windows first." })
  const [picture, report] = [join(Folder.EVIDENCE, "window.png"), join(Folder.EVIDENCE, "window.json")]
  yield* file.remove(Folder.EVIDENCE, { recursive: true, force: true })
  yield* file.makeDirectory(Folder.EVIDENCE, { recursive: true })
  const data = join(Folder.UNPACKED, "look")
  yield* file.remove(data, { recursive: true, force: true })
  const child = yield* ChildProcess.make(
    "powershell.exe",
    [...ScriptFlag, join(root, Source.CAMERA), "-Program", window, "-Picture", picture, "-Report", report],
    {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      env: plainEnv({ FIND3R_DATA_DIR: data, FIND3R_MASTER_KEY: CheckKey, RUST_BACKTRACE: "1" })
    }
  )
  const code = yield* child.exitCode
  if (code !== 0) return yield* new WindowsError({ message: `${Source.CAMERA} ended with ${code}.` })
  const seen = yield* ReadLook(yield* file.readFileString(report))
  yield* Console.log(`${picture} ${JSON.stringify(seen)}`)
  yield* refuse(LookProblem(seen, yield* file.readDirectory(data).pipe(Effect.orElseSucceed(() => []))))
}).pipe(Effect.scoped, Effect.timeout("3 minutes"))

const program = Effect.gen(function* () {
  const name = Bun.argv[2]
  if (name === "build") yield* build
  else if (name === "pack") yield* pack
  else if (name === "look") yield* look
  else return yield* new WindowsError({ message: "Name a step: build, pack or look." })
})

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
