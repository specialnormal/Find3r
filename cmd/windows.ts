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

const Kit = /^10\.\d+\.\d+\.\d+$/

/** The newest version folder of the Windows SDK that has what is wanted. */
export const NewestKit = (name: ReadonlyArray<string>, has: (version: string) => boolean): string | undefined =>
  name
    .filter((one) => Kit.test(one))
    .sort((left, right) => right.localeCompare(left, "en", { numeric: true }))
    .find(has)

/** Windows counts four parts. */
export const FullVersion = (version: string) => `${version}.0`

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

const Shot = {
  width: Schema.Int,
  height: Schema.Int,
  /** How many colours the picture has, and the share of the most common one. */
  color: Schema.Int,
  share: Schema.Finite
}
const SceneLook = Schema.Struct({
  ...Shot,
  name: Schema.String,
  /** How wide the window is inside its frame. */
  client: Schema.Int,
  /** The share of the picture that differs from the one before. */
  change: Schema.Finite
})
export type SceneLook = typeof SceneLook.Type
const Look = Schema.Struct({
  ...Shot,
  title: Schema.String,
  /** Whether the app still ran after its picture was taken. */
  alive: Schema.Boolean,
  /** What the app ended with when its window was closed. Null when it went on. */
  exit: Schema.NullOr(Schema.Int),
  /** Helpers that were still there some seconds later. */
  left: Schema.Int,
  scene: Schema.Array(SceneLook)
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
const Drawn = { COLOR: 24, SHARE: 0.98, CHANGE: 0.001 } as const

const blank = ({ color, share }: { readonly color: number; readonly share: number }) =>
  color < Drawn.COLOR || share > Drawn.SHARE
    ? [`the window is blank: ${color} colours, ${(share * 100).toFixed(1)}% of it in one.`]
    : []

/** `data` names the files in the data folder afterwards. Only a helper that came up makes its lock there. */
export const LookProblem = (look: Look, data: ReadonlyArray<string>): ReadonlyArray<string> => {
  const problem: string[] = []
  if (look.width === 0 || look.height === 0) problem.push("There was no window.")
  else problem.push(...blank(look))
  if (!look.alive) problem.push("The window ended by itself.")
  else if (look.exit === null) problem.push("Closing the window did not end the app.")
  else if (look.exit !== 0) problem.push(`Closing the window ended the app with ${look.exit}.`)
  if (look.left > 0) problem.push("The helper kept running without its window.")
  if (!data.includes(DataPath.LOCK)) problem.push("The window's helper never opened its data folder.")
  return problem
}

/** Keys as Windows numbers them. Ctrl and Alt are the left ones, because the right Alt types letters in some countries. */
const Key = {
  escape: 0x1b,
  up: 0x26,
  down: 0x28,
  delete: 0x2e,
  end: 0x23,
  o: 0x4f,
  s: 0x53,
  y: 0x59,
  ctrl: 0xa2,
  alt: 0xa4,
  comma: 0xbc
} as const

/** What is done to the window before its next picture: its new width, then a click, then keys. */
export interface Scene {
  readonly name: string
  readonly width: number
  readonly click?: readonly [x: number, y: number]
  /** Leaves out the frame, which the window does not draw and which is black in a picture. */
  readonly bare?: boolean
  /** How long the window may take to draw it, in milliseconds. */
  readonly wait?: number
  readonly key: ReadonlyArray<ReadonlyArray<keyof typeof Key>>
}

const Width = { USUAL: 1080, SMALLEST: 960 } as const
/** The middle of the menu button, which stands in the upper left corner. */
const MenuButton = [28, 26] as const

const OpenPhoto = [["down"], ["down"], ["down"], ["ctrl", "o"]] as const

/** For the README, over the sample that has nothing to warn about. */
export const HealthyScene: ReadonlyArray<Scene> = [{ name: "readme", width: Width.USUAL, bare: true, key: OpenPhoto }]

/**
 * A walk through the window over the scripted helper, whose bucket `photo` has long names in Latin and Thai letters.
 * Rows are reached by arrows: the second one is a Thai folder, the fifth a long Latin name and the tenth `notes.txt`.
 */
export const Scene: ReadonlyArray<Scene> = [
  { name: "sidebar", width: Width.USUAL, key: OpenPhoto },
  { name: "sidebar-hidden", width: Width.USUAL, key: [["ctrl", "alt", "s"]] },
  { name: "smallest-sidebar-hidden", width: Width.SMALLEST, key: [] },
  { name: "smallest-sidebar", width: Width.SMALLEST, key: [["ctrl", "alt", "s"]] },
  { name: "menu", width: Width.SMALLEST, click: MenuButton, key: [] },
  { name: "question-thai", width: Width.SMALLEST, key: [["escape"], ["down"], ["down"], ["delete"]] },
  { name: "question-long", width: Width.SMALLEST, key: [["escape"], ["down"], ["down"], ["down"], ["delete"]] },
  {
    name: "preview",
    width: Width.SMALLEST,
    key: [["escape"], ["down"], ["down"], ["down"], ["down"], ["down"], ["ctrl", "y"]]
  },
  {
    name: "preview-long",
    width: Width.SMALLEST,
    key: [["escape"], ["up"], ["up"], ["up"], ["up"], ["up"], ["ctrl", "y"]]
  },
  // The last row is a PDF, which Windows itself draws.
  { name: "paper", width: Width.SMALLEST, key: [["escape"], ["end"], ["ctrl", "y"]] },
  // Three rows above it is a video, which waits for a person to start it. A server without a graphics card needs 3 seconds
  // to open one.
  { name: "film", width: Width.SMALLEST, wait: 8_000, key: [["escape"], ["up"], ["up"], ["up"], ["ctrl", "y"]] },
  { name: "setting", width: Width.SMALLEST, key: [["escape"], ["ctrl", "comma"]] }
]

/** The same for `deploy/window.ps1`, which knows numbers only. */
export const ScenePlay = (scene: ReadonlyArray<Scene>) =>
  scene.map(({ bare = false, click = [], key, name, wait = 1_500, width }) => ({
    name,
    width,
    click,
    bare,
    wait,
    key: key.map((chord) => chord.map((one) => Key[one]))
  }))

/** Says which pictures need a second look. It cannot say whether they are right. */
export const SceneProblem = (wanted: ReadonlyArray<Scene>, seen: ReadonlyArray<SceneLook>): ReadonlyArray<string> =>
  wanted.flatMap(({ name, width }) => {
    const look = seen.find((one) => one.name === name)
    if (!look) return [`${name}: there is no picture.`]
    return [
      ...blank(look),
      ...(look.change < Drawn.CHANGE ? ["it looks like the picture before it."] : []),
      ...(look.client === width ? [] : [`the window is ${look.client} wide and not ${width}.`])
    ].map((problem) => `${name}: ${problem}`)
  })

/** The two builds of the update trial. The helper says only the version before the dash, so one serves both. */
export const TrialBuild = (version: string, sequence: number) => ({
  version: `${version}-edge.${sequence}`,
  sequence,
  commit: String(sequence).repeat(64)
})
export type TrialBuild = ReturnType<typeof TrialBuild>

/** What `DesktopFeed` signs, as if this package had been released with those of the other systems. */
export const TrialRelease = (build: TrialBuild, file: { readonly size: number; readonly sha256: string }) => {
  const name = (rest: string) => `${rest.startsWith("linux") ? "find3r-edge" : "Find3r-Edge"}-${build.version}-${rest}`
  const files = [
    { name: name("macos-arm64.zip"), size: 1, sha256: "0".repeat(64) },
    { name: name("windows-x64.zip"), ...file },
    { name: name("linux-x64.tar.gz"), size: 1, sha256: "0".repeat(64) }
  ]
  return {
    ...build,
    channel: "edge",
    windows: true,
    files,
    sums: files.map((one) => `${one.sha256}  ${one.name}\n`).join(""),
    release: {
      tag_name: `edge-20260101-${build.commit.slice(0, 7)}`,
      draft: false,
      prerelease: true,
      assets: files.map((one) => ({
        name: one.name,
        size: one.size,
        digest: `sha256:${one.sha256}`,
        state: "uploaded"
      }))
    }
  }
}
