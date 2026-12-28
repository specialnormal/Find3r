import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

import { Effect, FileSystem } from "effect"
import { ChildProcess } from "effect/process"

import { NewestKit, WindowsError } from "./windows"

/** What `windows.bun.ts` and `windows-update.bun.ts` build and start the Windows app with. */

export const Root = resolve(import.meta.dirname, "..")
/** `edge` after the program or its step makes Find3r Edge instead. */
export const IsEdge = Bun.argv.slice(2).includes("edge")
const work = join(Root, IsEdge ? ".build/windows-edge" : ".build/windows")
export const Folder = {
  WORK: work,
  RELEASE: join(Root, ".build/release"),
  EVIDENCE: join(Root, ".eval/windows"),
  TARGET: process.env["CARGO_TARGET_DIR"] ?? join(homedir(), ".cache", "find3r-gpui-target"),
  /** Where the package is unpacked: people have spaces and other scripts in their folder names. */
  UNPACKED: join(work, "แกะแล้ว new folder"),
  KIT: "C:\\Program Files (x86)\\Windows Kits\\10\\bin"
} as const
export const Source = {
  MANIFEST: "app/desktop/gpui/Cargo.toml",
  HELPER: "app/desktop/main.bun.ts",
  /** Built by `bun cmd/edge.bun.ts service`. */
  SERVICE: ".build/edge/find3r-service.exe",
  QUESTION: "app/desktop/frame/app-status.in.ndjson",
  ICON: "deploy/icon.ico",
  CAMERA: "deploy/window.ps1"
} as const
const CargoFlag = ["--release", "--locked", "--quiet", "--manifest-path", Source.MANIFEST, "--bin", "find3r-gpui"]
export const HelperFlag = [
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
/** Good only for the empty data folders of these checks. It keeps them away from the user's own key. */
export const CheckKey = "0".repeat(64)

export const WindowsOnly = Effect.suspend(() =>
  process.platform === "win32"
    ? Effect.void
    : Effect.fail(new WindowsError({ message: "The Windows app builds and runs on Windows only." }))
)

/**
 * The environment without what would change a check: a developer's own settings, and PowerShell 7's modules. A check
 * reports nothing, also with a program that is about to be released.
 */
export const PlainEnv = (own: Readonly<Record<string, string>>) => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      (one): one is [string, string] => one[1] !== undefined && !/^(?:FIND3R_|PSModulePath$)/i.test(one[0])
    )
  ),
  FIND3R_REPORT: "false",
  ...own
})

export const Run = Effect.fnUntraced(function* (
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
export const BuildWindow = Effect.fnUntraced(function* (
  output: string,
  option: ReadonlyArray<string> = [],
  own: Readonly<Record<string, string>> = {}
) {
  const file = yield* FileSystem.FileSystem
  const shader = process.env["GPUI_FXC_PATH"] ?? (yield* findShaderCompiler)
  yield* Run("cargo", ["build", ...CargoFlag, ...option], {
    ...process.env,
    CARGO_TARGET_DIR: Folder.TARGET,
    GPUI_FXC_PATH: shader,
    FIND3R_EDGE_WINDOW: `${IsEdge}`,
    ...own
  })
  yield* file.copyFile(join(Folder.TARGET, "release", "find3r-gpui.exe"), output)
})

/** The tar that comes with Windows 10 and later, and with macOS, also writes zip files. Git's own one does not. */
export const Tar =
  process.platform === "win32" ? join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe") : "tar"
