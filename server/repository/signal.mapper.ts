import { Duration, Option, Schema } from "effect"

import { AppConfig } from "@/shared/config/app.config"
import { ReportLimit } from "@/shared/config/report.config"

import type { SentryAnswer } from "../adapter/sentry.adapter"
import {
  FaultSource,
  SignalKind,
  SignalOutcome,
  type Batch,
  type KeptCrash,
  type ReportOrigin,
  type TrafficBatch
} from "../entity/report.entity"

const Json = Schema.fromJsonString(Schema.Unknown)
const toJson = Schema.encodeUnknownSync(Json)
const { NAME } = AppConfig
/** Not one of Sentry's own names, for which it would guess more than it is told. */
const sdkOf = (version: string) => ({ name: `${NAME.toLowerCase()}.core`, version })
const releaseOf = (version: string) => `${NAME.toLowerCase()}@${version}`
const environment = "production"

/** Sentry has no name for Rust. */
const platformOf: Partial<Record<FaultSource, string>> = {
  [FaultSource.WINDOW]: "other",
  [FaultSource.PAGE]: "javascript"
}

/** An envelope is lines of JSON. One defect or one batch of counts each, as Sentry wants it. */
const envelope = (...line: ReadonlyArray<unknown>) => `${line.map((one) => toJson(one)).join("\n")}\n`

export const StatusToOutcome = (status: number): SignalOutcome => {
  if (status >= 200 && status < 300) return SignalOutcome.DONE
  if (status === 429) return SignalOutcome.LIMITED
  return status >= 400 && status < 500 ? SignalOutcome.REFUSED : SignalOutcome.UNKNOWN
}

/** What was noted while the clock ran ahead is not from the future. */
const secondOf = (epoch: number, now: number) => Math.min(epoch, now) / 1_000

export const CrashToEnvelope = (
  { crash, epoch, id, version }: Omit<KeptCrash, "tried">,
  origin: ReportOrigin,
  now: number
) =>
  envelope(
    { event_id: id },
    { type: "event", content_type: "application/json" },
    {
      event_id: id,
      timestamp: secondOf(epoch, now),
      platform: platformOf[crash.source] ?? "node",
      level: "error",
      release: releaseOf(version),
      environment,
      // Sentry would take the address of the sender for the user's otherwise.
      sdk: { ...sdkOf(version), settings: { infer_ip: "never" } },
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

/** Counts and times, or traffic. A counter has no unit at Sentry, so the name says what is counted. */
export const UsageToEnvelope = (
  { epoch, version, ...told }: Batch | TrafficBatch,
  origin: ReportOrigin,
  now: number,
  /** Required by Sentry, and new for each batch, since one for all of them would be a number for a copy. */
  id: string
): string => {
  const sdk = sdkOf(version)
  const common = {
    "sentry.release": releaseOf(version),
    "sentry.environment": environment,
    "sentry.sdk.name": sdk.name,
    "sentry.sdk.version": sdk.version,
    host: origin.host,
    os: origin.system,
    arch: origin.processor
  }
  const measure = [
    ...told.count.map((one) => ({ ...one, value: one.count, kind: { type: "counter" } })),
    ...("time" in told ? told.time : []).map((one) => ({ ...one, kind: { type: "distribution", unit: "millisecond" } }))
  ]
  const items = measure.map(({ attribute, kind, name, value }, index) => ({
    timestamp: secondOf(epoch, now),
    trace_id: id,
    name,
    ...kind,
    value,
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
