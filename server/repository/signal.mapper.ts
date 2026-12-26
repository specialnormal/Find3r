import { Duration, Option, Schema } from "effect"

import { AppConfig } from "@/shared/config/app.config"
import { ReportLimit } from "@/shared/config/report.config"
import type { ValueOf } from "@/shared/config/value.config"

import type { SentryAnswer } from "../adapter/sentry.adapter"
import { FaultSource, type Crash, type ReportOrigin, type Usage } from "../entity/report.entity"

/** What sentry.io may refuse on its own. */
export const SignalKind = { CRASH: "error", USAGE: "trace_metric" } as const
export type SignalKind = ValueOf<typeof SignalKind>

const Json = Schema.fromJsonString(Schema.Unknown)
const toJson = Schema.encodeUnknownSync(Json)
const { NAME } = AppConfig
/** Not one of Sentry's own names, for which it would guess more than it is told. */
const sdkOf = ({ version }: ReportOrigin) => ({ name: `${NAME.toLowerCase()}.core`, version })
const releaseOf = ({ version }: ReportOrigin) => `${NAME.toLowerCase()}@${version}`
const environment = "production"

/** Sentry has no name for Rust. */
const platformOf: Partial<Record<FaultSource, string>> = {
  [FaultSource.WINDOW]: "other",
  [FaultSource.PAGE]: "javascript"
}

/** An envelope is lines of JSON. One defect or one batch of counts each, as Sentry wants it. */
const envelope = (...line: ReadonlyArray<unknown>) => `${line.map((one) => toJson(one)).join("\n")}\n`

export interface SignalMoment {
  readonly epoch: number
  /** 32 hexadecimal digits that were never used before and never are again. */
  readonly id: string
}

export const CrashToEnvelope = (crash: Crash, origin: ReportOrigin, { epoch, id }: SignalMoment) =>
  envelope(
    { event_id: id },
    { type: "event", content_type: "application/json" },
    {
      event_id: id,
      timestamp: epoch / 1_000,
      platform: platformOf[crash.source] ?? "node",
      level: "error",
      release: releaseOf(origin),
      environment,
      // Sentry would take the address of the sender for the user's otherwise.
      sdk: { ...sdkOf(origin), settings: { infer_ip: "never" } },
      tags: { source: crash.source, host: origin.host, os: origin.system, arch: origin.processor },
      // Without the line, so that the same defect stays one after a release has moved it.
      fingerprint: [crash.type, crash.source, crash.frame[0]?.path ?? "none"],
      exception: {
        values: [
          {
            type: crash.type,
            mechanism: { type: "generic", handled: false },
            ...(crash.frame.length > 0 && {
              stacktrace: {
                // Sentry wants the innermost last.
                frames: crash.frame
                  .map(({ column, line, path }) => ({ filename: path, lineno: line, colno: column, in_app: true }))
                  .toReversed()
              }
            })
          }
        ]
      }
    }
  )

export const UsageToEnvelope = (
  usage: ReadonlyArray<Usage>,
  origin: ReportOrigin,
  { epoch, id }: SignalMoment
): string => {
  const sdk = sdkOf(origin)
  const common = {
    "sentry.release": releaseOf(origin),
    "sentry.environment": environment,
    "sentry.sdk.name": sdk.name,
    "sentry.sdk.version": sdk.version,
    host: origin.host,
    os: origin.system,
    arch: origin.processor
  }
  const items = usage.map(({ attribute, count, name }, index) => ({
    timestamp: epoch / 1_000,
    // Required. It is new for every report, since one for a whole run would be a number for that run.
    trace_id: id,
    name,
    type: "counter",
    value: count,
    attributes: {
      ...Object.fromEntries(
        Object.entries({ ...common, ...attribute }).map(([key, value]) => [key, { value, type: "string" }])
      ),
      "sentry.timestamp.sequence": { value: index, type: "integer" }
    }
  }))
  return envelope(
    { sdk },
    {
      type: SignalKind.USAGE,
      item_count: items.length,
      content_type: "application/vnd.sentry.items.trace-metric+json"
    },
    { version: 2, ingest_settings: { infer_ip: "never", infer_user_agent: "never" }, items }
  )
}

const pause = Duration.toMillis(ReportLimit.PAUSE)
const every = Object.values(SignalKind)
const millisOf = (second: string | null | undefined): Option.Option<number> => {
  const value = Number(second?.trim() || Number.NaN)
  return Number.isFinite(value) && value >= 0 ? Option.some(value * 1_000) : Option.none()
}

/** For how many milliseconds sentry.io wants to hear no more of each kind. */
export const AnswerToPause = ({ limit, retry, status }: SentryAnswer): ReadonlyMap<SignalKind, number> => {
  const found = new Map<SignalKind, number>()
  if (limit !== null) {
    for (const one of limit.split(",")) {
      const [second, category = ""] = one.trim().split(":")
      const named = category.split(";")
      const millis = Option.getOrElse(millisOf(second), () => pause)
      // No category means all of them. One that is not ours says nothing about ours.
      for (const kind of category === "" ? every : every.filter((own) => named.includes(own))) {
        found.set(kind, Math.max(millis, found.get(kind) ?? 0))
      }
    }
  } else if (status === 429) {
    const millis = Option.getOrElse(millisOf(retry), () => pause)
    for (const kind of every) found.set(kind, millis)
  }
  return found
}
