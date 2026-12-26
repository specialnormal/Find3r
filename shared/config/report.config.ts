import type { ValueOf } from "./value.config"

/** Whether anything is reported. */
export const ReportState = {
  ON: "on",
  /** The user said no, or what they said cannot be read. */
  OFF: "off",
  /** `FIND3R_REPORT` turned it off, whatever the user says. */
  OPERATOR: "operator",
  /** This build knows nobody to report to. */
  ABSENT: "absent"
} as const
export type ReportState = ValueOf<typeof ReportState>

export const ReportLimit = {
  /** After the notice was shown, for somebody who did not answer it. */
  GRACE: "1 hour",
  /** Between two reports. */
  REST: "60 seconds",
  /** From a defect, or from the moment reports may leave, to the report. */
  DELAY: "5 seconds",
  ANSWER: "5 seconds",
  /** Without a word from sentry.io on how long to wait. */
  PAUSE: "60 seconds",
  /** Defects of one day. Sentry's free plan takes 5,000 a month from everybody together. */
  CRASH: 5,
  /** Largest line or column that is believed. The page is one long line. */
  POSITION: 9_999_999,
  PATH: 256,
  FRAME: 30
} as const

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
  XML: "XmlFault",

  /** In the window, which is written in Rust. */
  PANIC: "Panic"
} as const
export type CrashName = ValueOf<typeof CrashName>
