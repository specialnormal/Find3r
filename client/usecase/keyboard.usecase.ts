import { Schema } from "effect"

import { ViewMode } from "@/client/config/finder.config"
import { Action, CommandKey, OptionKey, PlainKey, Step, StepKey } from "@/client/config/keyboard.config"

export interface KeyPress {
  readonly key: string
  readonly code: string
  readonly shift: boolean
  readonly ctrl: boolean
  readonly alt: boolean
  readonly meta: boolean
}

/** What a key press asks for. */
export const Intent = Schema.TaggedUnion({
  Act: { action: Schema.Enum(Action) },
  Step: { step: Schema.Enum(Step), extend: Schema.Boolean },
  /** One more letter of a name to jump to. */
  Type: { text: Schema.String }
})
export type Intent = typeof Intent.Type

const has = <T extends object>(table: T, key: PropertyKey): key is keyof T => Object.hasOwn(table, key)

interface Shortcut {
  readonly code: string
  readonly shift?: true
  readonly option?: true
}

const find = (
  table: Readonly<Partial<Record<Action, ReadonlyArray<Shortcut>>>>,
  { code, shift }: KeyPress,
  option: boolean
): Action | undefined =>
  Object.values(Action).find((action) =>
    table[action]?.some(
      (item) => item.code === code && (item.shift ?? false) === shift && (item.option ?? false) === option
    )
  )

/** Shortcuts with a modifier work anywhere outside a text field. */
export const ResolveShortcut = (press: KeyPress): Intent | undefined => {
  const command = press.meta || press.ctrl
  if (!command && !press.alt) return
  const action = command
    ? find(CommandKey, press, press.alt)
    : (find(OptionKey, press, false) ?? find(CommandKey, press, false))
  return action && Intent.cases.Act.make({ action })
}

/** Plain keys work only while the file area has the focus. `typing` keeps Space inside a name being typed. */
export const ResolveKey = (press: KeyPress, typing: boolean): Intent | undefined => {
  if (press.meta || press.ctrl || press.alt) return
  if (press.key === " " && typing) return Intent.cases.Type.make({ text: " " })
  if (has(StepKey, press.key)) return Intent.cases.Step.make({ step: StepKey[press.key], extend: press.shift })
  if (has(PlainKey, press.key)) return Intent.cases.Act.make({ action: PlainKey[press.key] })
  if (Array.from(press.key).length === 1) return Intent.cases.Type.make({ text: press.key })
}

export interface Grid {
  readonly mode: ViewMode
  readonly count: number
  /** Icons per line. 1 in the other views. */
  readonly lane: number
  /** Lines that fit on screen. */
  readonly line: number
}

/** The offset a step leads to, or undefined when it leads nowhere. Without a cursor, any step enters the list. */
export const StepFrom = (cursor: number | null, step: Step, grid: Grid): number | undefined => {
  const last = grid.count - 1
  if (last < 0) return
  const sideways = step === Step.LEFT || step === Step.RIGHT
  if (sideways && grid.mode !== ViewMode.ICON) return
  const back = step === Step.UP || step === Step.PAGE_UP || step === Step.LAST
  if (cursor === null) return back ? last : 0
  const by = {
    [Step.UP]: -grid.lane,
    [Step.DOWN]: grid.lane,
    [Step.LEFT]: -1,
    [Step.RIGHT]: 1,
    [Step.FIRST]: -cursor,
    [Step.LAST]: last - cursor,
    [Step.PAGE_UP]: -grid.lane * grid.line,
    [Step.PAGE_DOWN]: grid.lane * grid.line
  }[step]
  const next = cursor + by
  // One line up from the top line stays put; a page lands on the edge.
  if (next < 0) return step === Step.PAGE_UP ? cursor % grid.lane : cursor
  if (next <= last) return next
  const lower = Math.floor(last / grid.lane) > Math.floor(cursor / grid.lane)
  return step !== Step.RIGHT && lower ? last : cursor
}

/** Icons per line and lines per screen for a view of this size, matching how the icon view lays them out. */
export const GridOf = (view: { readonly width: number; readonly height: number }, cell: number, line: number) => ({
  lane: Math.max(Math.floor(view.width / cell), 1),
  line: Math.max(Math.floor(view.height / line), 1)
})
