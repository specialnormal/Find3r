import { Option } from "effect"

import type { FaultInterface } from "@/client/adapter/fault.adapter"
import { ReportLimit } from "@/shared/config/report.config"
import { CrashNameOf, type PageFault } from "@/shared/dto/report.dto"

/** The end of a line in a stack, in every browser. */
const place = /^(.*):(\d{1,7}):(\d{1,7})\)?$/

const read = (defect: unknown, { build, script }: Pick<FaultInterface, "build" | "script">): PageFault | undefined => {
  if (build === "" || !(defect instanceof Error)) return
  const { message, stack = "" } = defect
  // Chrome begins with the name and the message, which may look like a line of a stack. The others begin with a place.
  const at = stack.indexOf(message)
  const own = /^[^\n@/]*: $/.test(stack.slice(0, Math.max(at, 0))) ? stack.slice(at + message.length) : stack
  const found = own.split("\n").flatMap((text) => {
    const [, before = "", line, column] = place.exec(text.trimEnd()) ?? []
    const spot = { line: Number(line), column: Number(column) }
    const isOwn = before === script || [" ", "(", "@"].some((mark) => before.endsWith(`${mark}${script}`))
    return isOwn && spot.line > 0 && spot.column > 0 ? [spot] : []
  })
  // Without a place of ours it comes from an extension of the browser, and is not for us.
  return found.length === 0 ? undefined : { build, type: CrashNameOf(defect), place: found.slice(0, ReportLimit.FRAME) }
}

/** What may be told of a defect of the page: a name from our list, and numbers. */
export const DefectToFault = (defect: unknown, page: Pick<FaultInterface, "build" | "script">): PageFault | undefined =>
  Option.getOrUndefined(Option.liftThrowable(read)(defect, page))
