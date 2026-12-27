import { Option, Schema } from "effect"

import type { ValueOf } from "@/shared/config/value.config"

/** What makes a package of Find3r Edge right, on every system. `edge.bun.ts` asks these rules about an unpacked one. */
export class EdgeError extends Schema.TaggedError<EdgeError>()("EdgeError", { message: Schema.String }) {}

export const EdgeHost = { MAC: "mac", LINUX: "linux", WINDOWS: "windows" } as const
export type EdgeHost = ValueOf<typeof EdgeHost>

/** What each release is called. `deploy/edge-mac.sh`, `deploy/edge-linux.sh` and `edge.yml` ask for it here. */
export const EdgeArchive = {
  [EdgeHost.MAC]: (version: string) => `Find3r-Edge-${version}-macos-arm64.zip`,
  [EdgeHost.LINUX]: (version: string) => `find3r-edge-${version}-linux-x64.tar.gz`,
  [EdgeHost.WINDOWS]: (version: string) => `Find3r-Edge-${version}-windows-x64.zip`
} as const satisfies Record<EdgeHost, (version: string) => string>

/** Where the programs and texts lie in the unpacked folder. */
export const EdgeFile = {
  [EdgeHost.MAC]: {
    WINDOW: "Find3r-Edge.app/Contents/MacOS/Find3r",
    SERVICE: "Find3r-Edge.app/Contents/MacOS/find3r-service",
    LICENSE: "Find3r-Edge.app/Contents/Resources/LICENSE",
    NOTICE: "Find3r-Edge.app/Contents/Resources/THIRD-PARTY-NOTICES.txt",
    MORE: [
      "Find3r-Edge.app/Contents/Info.plist",
      "Find3r-Edge.app/Contents/Resources/Find3r.icns",
      "Find3r-Edge.app/Contents/_CodeSignature/CodeResources"
    ]
  },
  [EdgeHost.LINUX]: {
    WINDOW: "find3r-edge/find3r-edge",
    SERVICE: "find3r-edge/find3r-service",
    LICENSE: "find3r-edge/LICENSE",
    NOTICE: "find3r-edge/THIRD-PARTY-NOTICES.txt",
    MORE: ["find3r-edge/find3r-edge.png", "find3r-edge/install.sh"]
  },
  [EdgeHost.WINDOWS]: {
    WINDOW: "Find3r-Edge/Find3r-Edge.exe",
    SERVICE: "Find3r-Edge/find3r-service.exe",
    LICENSE: "Find3r-Edge/LICENSE",
    NOTICE: "Find3r-Edge/THIRD-PARTY-NOTICES.txt",
    MORE: []
  }
} as const

const listed = (word: string, name: ReadonlyArray<string>) => (name.length > 0 ? [`${word}: ${name.join(", ")}.`] : [])

/** Every file of the unpacked archive. Anything else, such as a second helper, is a fault. */
export const EdgeFileProblem = (host: EdgeHost, name: ReadonlyArray<string>): ReadonlyArray<string> => {
  const found = name.map((one) => one.replaceAll("\\", "/"))
  const { LICENSE, MORE, NOTICE, SERVICE, WINDOW } = EdgeFile[host]
  const wanted: ReadonlyArray<string> = [WINDOW, SERVICE, LICENSE, NOTICE, ...MORE]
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

/** Words that every program with a JavaScript runtime inside carries, and what a runtime weighs at the very least. */
const Script = { MARK: ["JavaScriptCore", "bun:sqlite", "BUN_RUNTIME", "node:internal"], BYTE: 30_000_000 } as const
/** Libraries that come with Visual Studio's redistributable, which not every Windows has. */
const Redistributable = ["vcruntime140", "msvcp140", "api-ms-win-crt"] as const

/** The service is Blood and C, and nothing else: no JavaScript runtime, no other program behind it. */
export const ServiceProblem = (host: EdgeHost, body: Uint8Array): ReadonlyArray<string> => {
  const text = new TextDecoder("latin1").decode(body)
  const small = text.toLowerCase()
  return [
    ...Script.MARK.filter((one) => text.includes(one)).map(
      (one) => `The service has a JavaScript runtime in it: ${one}.`
    ),
    ...(body.length > Script.BYTE ? [`The service has ${body.length} bytes, which is too much for one of Blood.`] : []),
    ...(host === EdgeHost.WINDOWS ? Redistributable : [])
      .filter((one) => small.includes(one))
      .map((one) => `The service needs the C runtime, which not every Windows has: ${one}.`)
  ]
}

const Address = /https:\/\/\w+@[\w.:-]+\/\d+/
/** Whom the service reports to: whom a release names, and nobody in every other build. Either fault would show nothing. */
export const EdgeReportProblem = (body: Uint8Array, dsn: string | undefined): ReadonlyArray<string> => {
  const text = new TextDecoder("latin1").decode(body)
  if (dsn) return text.includes(dsn) ? [] : ["The service does not know whom to report to."]
  const found = Address.exec(text)?.[0]
  return found === undefined ? [] : [`The service reports to ${found}, and this is no release.`]
}

const Part = ["C LIBRARIES", "RUST CRATES", "RUST STANDARD LIBRARY", "BLOOD RUNTIME"] as const
const Absent = ["JAVASCRIPT PACKAGES", "BUN RUNTIME"] as const

export const EdgeNoticeProblem = (text: string): ReadonlyArray<string> => {
  const line = new Set(text.split(/\r?\n/))
  return [
    ...listed(
      "No notices for",
      Part.filter((one) => !line.has(one))
    ),
    ...listed(
      "Notices for what is not there",
      Absent.filter((one) => line.has(one))
    )
  ]
}

const decodeAnswer = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      exit: Schema.Struct({ _tag: Schema.String, value: Schema.Struct({ version: Schema.String }) })
    })
  )
)

/** The first line of the service answers `AppStatus`. */
export const EdgeAnswerProblem = (output: string, version: string): ReadonlyArray<string> => {
  const [line = ""] = output.split(/\r?\n/)
  const answer = Option.getOrUndefined(decodeAnswer(line))
  if (answer?.exit._tag === "Success" && answer.exit.value.version === version) return []
  return [`The unpacked service did not answer with version ${version}: ${line || "nothing"}`]
}
