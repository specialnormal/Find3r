import { Option } from "effect"

import { CrashName, ReportLimit } from "@/shared/config/report.config"
import { CrashNameOf, type PageFault, type WindowFault } from "@/shared/dto/report.dto"

import { FaultSource, type Crash, type CrashFrame } from "../entity/report.entity"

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
  const frame: CrashFrame[] = []
  for (const line of (defect instanceof Error ? below(defect) : undefined)?.split("\n") ?? []) {
    const [, written = "", at, column] = place.exec(line) ?? []
    const path = written.replaceAll("\\", "/")
    // What is told is the name in our list and not the one in the stack, which begins on somebody's computer.
    const known = own.find((one) => path === one || path.endsWith(`/${one}`))
    if (known !== undefined) frame.push({ path: known, line: Number(at), column: Number(column) })
    if (frame.length === ReportLimit.FRAME) break
  }
  return { type: CrashNameOf(defect), source, frame }
}

/** What may be told of a defect. `own` names the files of this build. */
export const ToCrash = (defect: unknown, source: FaultSource, own: ReadonlyArray<string>): Crash =>
  Option.getOrElse(Option.liftThrowable(read)(defect, source, own), () => ({
    type: CrashName.ERROR,
    source,
    frame: []
  }))

/** Where the window's own code begins. Rust names its files from there. */
const windowFolder = "app/desktop/gpui"

/** A panic has no name, and of its place only one of our own files gets through. */
export const PanicToCrash = ({ place }: WindowFault, own: ReadonlyArray<string>): Crash => {
  const path = place && `${windowFolder}/${place.path.replaceAll("\\", "/")}`
  const known = own.find((one) => one === path)
  return {
    type: CrashName.PANIC,
    source: FaultSource.WINDOW,
    frame: place && known !== undefined ? [{ path: known, line: place.line, column: place.column }] : []
  }
}

/** `frame` is what the page's places are in the source. Undefined when none of them is ours. */
export const PageToCrash = (
  { type }: PageFault,
  frame: ReadonlyArray<CrashFrame>,
  own: ReadonlyArray<string>
): Crash | undefined => {
  const known = frame.filter(({ path }) => own.includes(path))
  return known.length === 0 ? undefined : { type, source: FaultSource.PAGE, frame: known }
}

/** Two defects with the same mark count as one for a day. */
export const CrashMark = ({ frame: [first], source, type }: Crash): string =>
  [type, source, first ? `${first.path}:${first.line}` : "none"].join(" ")
