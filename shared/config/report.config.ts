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
  /** After the window has closed, for what may still leave. */
  LINGER: "2500 millis",
  /** What must be left of that for a count to leave, for one that is cut off is lost. */
  LEAST: "1 second",
  /** Without a word from sentry.io on how long to wait. */
  PAUSE: "60 seconds",
  /** Defects of one day. Sentry's free plan takes 5,000 a month from everybody together. */
  CRASH: 5,
  /** Largest line or column that is believed. The page is one long line. */
  POSITION: 9_999_999,
  PATH: 256,
  FRAME: 30,
  /** What waits longer than this is thrown away. Sentry takes no older counts. */
  AGE: "5 days",
  /** After nobody could be reached. Until then neither the network nor the disk is asked again. */
  OFFLINE: "5 minutes",
  /** Runs whose counts wait. Those of one day and version are one. */
  BATCH: 5,
  /** Different counts in one batch. */
  COUNT: 100,
  /** Between two tellings of what was moved and asked, so that a total covers more. */
  TRAFFIC: "1 hour",
  /** Finished transfers that a total of bytes must cover before it is told. */
  COVER: 10,
  /** A total of bytes is never told finer than this. */
  GRAIN: 1_000,
  /** The largest total. Every core can hold it exactly. */
  TOTAL: 9_000_000_000_000_000,
  /** The longest time that is told, in milliseconds: a day. */
  TIME: 86_400_000
} as const

/** The notice that a yes was said to. It grows whenever more is sent than the notice before it named. */
export const ReportNotice = {
  /** Errors and counts. Records of then have no number. */
  COUNT: 1,
  /** Also how long things take. */
  TIME: 2,
  /** Also how many files and bytes were moved, and how many requests the storage was asked. */
  TRAFFIC: 3
} as const
export type ReportNotice = ValueOf<typeof ReportNotice>
/** What the texts of this version name. */
export const ReportNoticeNow = ReportNotice.TRAFFIC
/** What was named by an app that does not say. Such an app is older than the number it would say. */
export const ReportNoticeUnsaid = ReportNotice.TIME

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
