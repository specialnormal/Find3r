import type { ValueOf } from "./value.config"

/** The packages of a release. */
export const Archive = {
  MAC: "macos-arm64",
  WINDOWS: "windows-x64",
  SERVER_ARM64: "server-linux-arm64",
  SERVER_X64: "server-linux-x64"
} as const
export type Archive = ValueOf<typeof Archive>

/** What each is called. The release makes files of these names and the app asks for them, so they exist only here. */
export const ArchiveName = {
  [Archive.MAC]: (version: string) => `Find3r-${version}-macos-arm64.zip`,
  [Archive.WINDOWS]: (version: string) => `Find3r-${version}-windows-x64.zip`,
  [Archive.SERVER_ARM64]: (version: string) => `find3r-server-${version}-linux-arm64.tar.gz`,
  [Archive.SERVER_X64]: (version: string) => `find3r-server-${version}-linux-x64.tar.gz`
} as const satisfies Record<Archive, (version: string) => string>

/** Everything that is ever asked for or opened. No address comes from an answer. */
export const ReleaseUrl = {
  /** For a person, and it leads to the newest version. */
  LATEST: "https://github.com/specialnormal/Find3r/releases/latest",
  TAG: "https://github.com/specialnormal/Find3r/releases/tag/v",
  FILE: "https://github.com/specialnormal/Find3r/releases/download/v"
} as const

export const UpdateState = {
  /** There is none newer for this computer. */
  NEWEST: "newest",
  AVAILABLE: "available",
  /** Nobody could be asked, so nothing is known. */
  UNKNOWN: "unknown"
} as const
export type UpdateState = ValueOf<typeof UpdateState>

/** Between two looks that nobody asked for, whether they worked or not. */
export const UpdateLimit = { REST: "1 day", ANSWER: "10 seconds" } as const
