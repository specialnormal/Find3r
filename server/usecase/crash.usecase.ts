import { Option, Predicate, Schema } from "effect"

import { ReportLimit } from "@/shared/config/report.config"

import type { Crash, CrashFrame, FaultSource } from "../entity/report.entity"

/** Every name a report may give a defect. Any other could be a text of the user, so it becomes `Error`. */
export const CrashName = {
  ERROR: "Error",
  AGGREGATE: "AggregateError",
  EVAL: "EvalError",
  RANGE: "RangeError",
  REFERENCE: "ReferenceError",
  SYNTAX: "SyntaxError",
  TYPE: "TypeError",
  URI: "URIError",
  DOM: "DOMException",
  SQLITE: "SQLiteError",

  SCHEMA: "SchemaError",
  NO_ELEMENT: "NoSuchElementError",
  ILLEGAL_ARGUMENT: "IllegalArgumentError",
  TIMEOUT: "TimeoutError",
  UNKNOWN: "UnknownError",
  PLATFORM: "PlatformError",
  CRYPTO: "CryptoError",
  HTTP_BODY: "HttpBodyError",
  HTTP_CLIENT: "HttpClientError",
  HTTP_SERVER: "HttpServerError",
  COOKIE: "CookiesError",

  COMPRESS: "CompressError",
  DISK: "DiskError",
  FILE: "FileError",
  KEY: "KeyError",
  LINK: "LinkError",
  PLACE: "PlaceError",
  PRIVACY: "PrivacyError",
  PROVIDER: "ProviderError",
  S3: "S3Error",
  STATE: "StateError",
  STORE: "StoreError",
  VAULT: "VaultError",
  XML: "XmlFault"
} as const
const isName = Schema.is(Schema.Enum(CrashName))

const place = /^\s*at (?:.*\()?([^()]+):(\d{1,7}):(\d{1,7})\)?$/

/** The lines below the message. Undefined when it is not certain where the message ends, for it may look like a line. */
const below = (error: Error): string | undefined => {
  const { message, stack = "" } = error
  // A name that Effect gives an error comes too late for its stack.
  for (const name of [error.name, CrashName.ERROR]) {
    const head = message === "" ? name : `${name}: ${message}`
    if (stack.startsWith(`${head}\n`)) return stack.slice(head.length + 1)
  }
}

const read = (defect: unknown, source: FaultSource, own: ReadonlyArray<string>): Crash => {
  const name = [
    Predicate.hasProperty(defect, "_tag") ? defect._tag : undefined,
    Predicate.hasProperty(defect, "name") ? defect.name : undefined
  ].find(isName)
  const frame: CrashFrame[] = []
  for (const line of (defect instanceof Error ? below(defect) : undefined)?.split("\n") ?? []) {
    const [, written = "", at, column] = place.exec(line) ?? []
    const path = written.replaceAll("\\", "/")
    // What is told is the name in our list and not the one in the stack, which begins on somebody's computer.
    const known = own.find((one) => path === one || path.endsWith(`/${one}`))
    if (known !== undefined) frame.push({ path: known, line: Number(at), column: Number(column) })
    if (frame.length === ReportLimit.FRAME) break
  }
  return { type: name ?? CrashName.ERROR, source, frame }
}

/** What may be told of a defect. `own` names the files of this build. */
export const ToCrash = (defect: unknown, source: FaultSource, own: ReadonlyArray<string>): Crash =>
  Option.getOrElse(Option.liftThrowable(read)(defect, source, own), () => ({
    type: CrashName.ERROR,
    source,
    frame: []
  }))

/** Two defects with the same mark count as one for a day. */
export const CrashMark = ({ frame: [first], source, type }: Crash): string =>
  [type, source, first ? `${first.path}:${first.line}` : "none"].join(" ")
