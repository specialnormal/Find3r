import { Data, Schema } from "effect"

/**
 * The C libraries that the service of Edge is built with, as `edge/service/native/lock.json` names them. They are
 * fetched and not kept in the repository: a sum says as well as a copy which bytes were reviewed, and a new version is
 * one line to read.
 */
const Library = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  url: Schema.String,
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  /** The folder that its archive makes. */
  folder: Schema.String,
  /** The file with its licence, and words that must stand there. */
  license: Schema.String,
  phrase: Schema.String
})
export type Library = typeof Library.Type
export const NativeLock = Schema.Struct({ library: Schema.Array(Library) })
export type NativeLock = typeof NativeLock.Type

export class NativeError extends Data.TaggedError("NativeError")<{ readonly message: string }> {}

/** What `deploy/curl.ps1` leaves for Windows, which has no curl to link. vcpkg keeps the texts beside the libraries. */
export const WindowsLibrary = [
  { name: "curl", license: "windows/share/curl/copyright", phrase: "COPYRIGHT AND PERMISSION NOTICE" },
  { name: "zlib", license: "windows/share/zlib/copyright", phrase: "Jean-loup Gailly" }
] as const

/** Why these bytes are not the ones that were reviewed. */
export const SumProblem = ({ name, sha256 }: Library, sum: string) =>
  sum === sha256 ? undefined : `${name} should have the sum ${sha256}, but has ${sum}.`

/** Written into a library's folder once it is whole. Another one, or none, and it is fetched anew. */
export const MarkOf = ({ sha256, version }: Library) => `${version} ${sha256}\n`
