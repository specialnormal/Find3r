import { Effect, Option, Schema } from "effect"

import { DataPath } from "@/shared/config/app.config"
import { JobId } from "@/shared/dto/job.dto"
import { Count } from "@/shared/dto/number.dto"

import { JournalEntry, type Journal, type JournalLine } from "../entity/job.entity"

const encode = Schema.encodeSync(Schema.fromJsonString(JournalEntry))
const parse = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const decodeEntry = Schema.decodeUnknownOption(JournalEntry)
const decodePlace = Schema.decodeUnknownOption(Schema.Struct({ seq: Count }))
const decode = (text: string): Option.Option<JournalLine> =>
  Option.gen(function* () {
    const value = yield* parse(text)
    const [entry, { seq }] = [yield* decodeEntry(value), yield* decodePlace(value)]
    return { ...entry, seq }
  })
const suffix = ".ndjson"
const decodeId = Schema.decodeUnknownOption(JobId)

/** Lines decoded before other fibers get a turn. */
const DecodeBatch = 2_000

export const JobFile = (jobId: JobId) => `${DataPath.JOB}/${jobId}${suffix}`

export const FileJob = (name: string): Option.Option<JobId> =>
  name.endsWith(suffix) ? decodeId(name.slice(0, -suffix.length)) : Option.none()

/**
 * Lines are plain ASCII, with everything else escaped. A cut can then never split a character, and any other
 * character in a journal proves damage that a text decoder would otherwise have hidden.
 */
export const EncodeLine = (line: ReadonlyArray<JournalLine>): string =>
  line
    .map(
      ({ seq, ...item }) =>
        `{"seq":${seq},${encode(item)
          .slice(1)
          .replace(/[\u007f-\uffff]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`
    )
    .join("")

/** The part before a torn last line. */
export const WholeLine = (text: string): string => text.slice(0, text.lastIndexOf("\n") + 1)

/** The first `count` lines. Undefined when there are fewer. */
export const FirstLine = (text: string, count: number): string | undefined => {
  let end = 0
  for (let line = 0; line < count; line++) {
    end = text.indexOf("\n", end) + 1
    if (end === 0) return undefined
  }
  return text.slice(0, end)
}

export const DecodeJournal = Effect.fnUntraced(function* (text: string) {
  const whole = WholeLine(text)
  const line = whole === "" ? [] : whole.slice(0, -1).split("\n")
  const entry: JournalLine[] = []
  const end = (damaged: boolean): Journal => ({ entry, torn: whole.length < text.length, damaged })
  for (const [index, value] of line.entries()) {
    if (index % DecodeBatch === DecodeBatch - 1) yield* Effect.yieldNow
    const decoded = /^[\x20-\x7e]+$/.test(value) ? decode(value) : Option.none()
    if (Option.isNone(decoded)) return end(true)
    entry.push(decoded.value)
  }
  return end(false)
})
