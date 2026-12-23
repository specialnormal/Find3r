import { Effect, Option, Schema } from "effect"

import { DataPath } from "@/shared/config/app.config"
import type { ValueOf } from "@/shared/config/value.config"

/** What makes a Windows package right. `windows.bun.ts` builds it, and asks these rules about what it made. */
export class WindowsError extends Schema.TaggedError<WindowsError>()("WindowsError", { message: Schema.String }) {}

/** The top folder of the archive, so that unpacking it leaves one thing. */
export const PackageFolder = "Find3r"
export const PackageFile = {
  WINDOW: "Find3r.exe",
  HELPER: "find3r-service.exe",
  LICENSE: "LICENSE",
  NOTICE: "THIRD-PARTY-NOTICES.txt"
} as const
export type PackageFile = ValueOf<typeof PackageFile>

export const ArchiveName = (version: string) => `Find3r-${version}-windows-x64.zip`

/** SHA-256 of the `deploy/icon.svg` that `deploy/icon.ico` was made from. Windows cannot draw one from the other. */
export const IconSource = "b96bc556b9587d470cd2ebdf373a796df4b55890736b282cea0c4e24ab8624d7"

const Kit = /^10\.\d+\.\d+\.\d+$/

/** The newest version folder of the Windows SDK that has what is wanted. */
export const NewestKit = (name: ReadonlyArray<string>, has: (version: string) => boolean): string | undefined =>
  name
    .filter((one) => Kit.test(one))
    .sort((left, right) => right.localeCompare(left, "en", { numeric: true }))
    .find(has)

/** Windows counts four parts. */
export const FullVersion = (version: string) => `${version}.0`

/**
 * The icon and the version of `Find3r.exe`, for the SDK's resource compiler. GPUI looks for the icon with the number 1,
 * and links a manifest of its own, so this must not bring a second one.
 */
export const ResourceOf = (version: string): string => {
  const number = FullVersion(version).replaceAll(".", ",")
  return `1 ICON "icon.ico"
1 VERSIONINFO
FILEVERSION ${number}
PRODUCTVERSION ${number}
FILEOS 0x40004
FILETYPE 1
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904B0"
    BEGIN
      VALUE "FileDescription", "Find3r"
      VALUE "FileVersion", "${version}"
      VALUE "InternalName", "Find3r"
      VALUE "OriginalFilename", "${PackageFile.WINDOW}"
      VALUE "ProductName", "Find3r"
      VALUE "ProductVersion", "${version}"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x409, 1200
  END
END
`
}

export interface Program {
  readonly subsystem: number
  /** The file version as Explorer shows it. */
  readonly version: string | undefined
}

/** Where the numbers of a program lie, by Microsoft's "PE Format" and `VS_FIXEDFILEINFO`. */
const Layout = {
  HEAD: 0x3c,
  SIGNATURE: 0x0000_4550,
  SUBSYSTEM: 0x5c,
  FIXED: 0xfeef_04bd,
  FIXED_VERSION: 0x0001_0000
} as const
const Subsystem = { WINDOW: 2 } as const

/** Reads the headers and the version resource of a Windows program. Undefined for any other file. */
export const ReadProgram = (body: Uint8Array): Program | undefined => {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
  const at = (offset: number, size: number) => offset + size <= view.byteLength
  if (!at(Layout.HEAD, 4)) return
  const head = view.getUint32(Layout.HEAD, true)
  if (!at(head, Layout.SUBSYSTEM + 2) || view.getUint32(head, true) !== Layout.SIGNATURE) return
  const subsystem = view.getUint16(head + Layout.SUBSYSTEM, true)
  for (let from = body.indexOf(0xbd); from >= 0 && at(from, 16); from = body.indexOf(0xbd, from + 1)) {
    if (view.getUint32(from, true) !== Layout.FIXED || view.getUint32(from + 4, true) !== Layout.FIXED_VERSION) continue
    const part = [from + 10, from + 8, from + 14, from + 12].map((one) => view.getUint16(one, true))
    return { subsystem, version: part.join(".") }
  }
  return { subsystem, version: undefined }
}

/** Libraries that come with Visual Studio's redistributable. `.cargo/config.toml` links their code into the program. */
const Runtime = ["vcruntime140", "msvcp140", "api-ms-win-crt"] as const
const Manifest = ["PerMonitorV2", "Microsoft.Windows.Common-Controls"] as const

const textOf = (body: Uint8Array) => new TextDecoder("latin1").decode(body)

export const ProgramProblem = (name: PackageFile, body: Uint8Array, version: string): ReadonlyArray<string> => {
  const program = ReadProgram(body)
  if (!program) return [`${name} is no Windows program.`]
  const problem: string[] = []
  if (program.version !== FullVersion(version)) {
    problem.push(`${name} says version ${program.version ?? "nothing"}, package.json says ${version}.`)
  }
  if (program.subsystem !== Subsystem.WINDOW) problem.push(`${name} would open a console.`)
  if (name === PackageFile.WINDOW) {
    const text = textOf(body)
    const small = text.toLowerCase()
    for (const one of Runtime) {
      if (small.includes(one)) problem.push(`${name} needs the C runtime, which not every Windows has: ${one}.`)
    }
    for (const one of Manifest) if (!text.includes(one)) problem.push(`${name} has no manifest with ${one}.`)
  }
  return problem
}

const listed = (word: string, name: ReadonlyArray<string>) => (name.length > 0 ? [`${word}: ${name.join(", ")}.`] : [])

/** Every file of the unpacked archive, from the folder it was unpacked into. */
export const FileProblem = (name: ReadonlyArray<string>): ReadonlyArray<string> => {
  const found = name.map((one) => one.replaceAll("\\", "/"))
  const wanted = Object.values(PackageFile).map((one) => `${PackageFolder}/${one}`)
  return [
    ...listed(
      "Missing",
      wanted.filter((one) => !found.includes(one))
    ),
    ...listed(
      "Unexpected",
      found.filter((one) => !wanted.includes(one))
    )
  ]
}

const Part = ["JAVASCRIPT PACKAGES", "RUST CRATES", "RUST STANDARD LIBRARY", "BUN RUNTIME"] as const

export const NoticeProblem = (text: string): ReadonlyArray<string> => {
  const line = text.split(/\r?\n/)
  return listed(
    "No notices for",
    Part.filter((one) => !line.includes(one))
  )
}

const decodeAnswer = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      exit: Schema.Struct({ _tag: Schema.String, value: Schema.Struct({ version: Schema.String }) })
    })
  )
)

/** The first line of the helper answers `AppStatus`. Anything before it would break the window's frames. */
export const AnswerProblem = (output: string, version: string): string | undefined => {
  const [line = ""] = output.split(/\r?\n/)
  const answer = Option.getOrUndefined(decodeAnswer(line))
  if (answer?.exit._tag === "Success" && answer.exit.value.version === version) return
  return `The unpacked helper did not answer with version ${version}: ${line || "nothing"}`
}

const Look = Schema.Struct({
  title: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
  /** How many colours the picture has, and the share of the most common one. */
  color: Schema.Int,
  share: Schema.Finite,
  /** Whether the app still ran after its picture was taken. */
  alive: Schema.Boolean,
  /** What the app ended with when its window was closed. Null when it went on. */
  exit: Schema.NullOr(Schema.Int),
  /** Helpers that were still there some seconds later. */
  left: Schema.Int
})
export type Look = typeof Look.Type

/** Reads what `deploy/window.ps1` saw. */
export const ReadLook = (text: string) =>
  Schema.decodeEffect(Schema.fromJsonString(Look))(text.replace(/^\uFEFF/, "")).pipe(
    Effect.mapError(
      ({ message }) => new WindowsError({ message: `The report of the window is not readable. ${message}` })
    )
  )

/** A blank window has one to three colours. Drawn text alone brings more shades than this. */
const Drawn = { COLOR: 24, SHARE: 0.98 } as const

/** `data` names the files in the data folder afterwards. Only a helper that came up makes its lock there. */
export const LookProblem = (look: Look, data: ReadonlyArray<string>): ReadonlyArray<string> => {
  const problem: string[] = []
  if (look.width === 0 || look.height === 0) problem.push("There was no window.")
  else if (look.color < Drawn.COLOR || look.share > Drawn.SHARE) {
    problem.push(`The window is blank: ${look.color} colours, ${(look.share * 100).toFixed(1)}% of it in one.`)
  }
  if (!look.alive) problem.push("The window ended by itself.")
  else if (look.exit === null) problem.push("Closing the window did not end the app.")
  else if (look.exit !== 0) problem.push(`Closing the window ended the app with ${look.exit}.`)
  if (look.left > 0) problem.push("The helper kept running without its window.")
  if (!data.includes(DataPath.LOCK)) problem.push("The window's helper never opened its data folder.")
  return problem
}

const Icon = { HEAD: 6, ENTRY: 16, LARGE: 256 } as const

/** An `.ico` file of PNG pictures, which Windows reads since Vista. */
export const IconOf = (
  picture: ReadonlyArray<{ readonly size: number; readonly body: Uint8Array }>
): Uint8Array<ArrayBuffer> => {
  const start = Icon.HEAD + Icon.ENTRY * picture.length
  const icon = new Uint8Array(start + picture.reduce((sum, { body }) => sum + body.length, 0))
  const view = new DataView(icon.buffer)
  view.setUint16(2, 1, true)
  view.setUint16(4, picture.length, true)
  let offset = start
  for (const [index, { body, size }] of picture.entries()) {
    const at = Icon.HEAD + Icon.ENTRY * index
    // One byte each, where 0 stands for 256.
    view.setUint8(at, size % Icon.LARGE)
    view.setUint8(at + 1, size % Icon.LARGE)
    view.setUint16(at + 4, 1, true)
    view.setUint16(at + 6, 32, true)
    view.setUint32(at + 8, body.length, true)
    view.setUint32(at + 12, offset, true)
    icon.set(body, offset)
    offset += body.length
  }
  return icon
}
