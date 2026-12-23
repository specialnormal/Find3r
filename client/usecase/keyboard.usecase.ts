import { Schema } from "effect"

import { Action, CommandKey, OptionKey, PlainKey, Step, StepKey } from "@/client/config/keyboard.config"
import { ViewMode } from "@/shared/config/look.config"

import { RowBeside, type Section } from "./section.usecase"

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
  readonly section: Section
  /** Lines on a screen, or items of the gallery's strip. */
  readonly page: number
}

/**
 * The offset a step leads to, or undefined when it leads nowhere. Without a cursor a step enters the rows: Right and Down
 * at the first item, Left and Up at the last. Rows below each other have nothing at their sides, with or without one.
 */
export const StepFrom = (cursor: number | null, step: Step, { mode, page, section }: Grid): number | undefined => {
  const last = section.rowCount - 1
  if (last < 0) return
  const sideways = step === Step.LEFT || step === Step.RIGHT
  if (sideways && (mode === ViewMode.LIST || mode === ViewMode.COLUMN)) return
  const back = step === Step.LEFT || step === Step.UP || step === Step.PAGE_UP || step === Step.LAST
  if (cursor === null) return back ? last : 0
  const from = Math.min(cursor, last)
  const along = (by: number) => Math.min(Math.max(from + by, 0), last)
  // The strip has one line, so what is a line elsewhere is an item there.
  const across = (by: number) => (section.lane === null ? along(by) : RowBeside(section, from, by))
  switch (step) {
    case Step.UP:
      return across(-1)
    case Step.DOWN:
      return across(1)
    case Step.LEFT:
      return along(-1)
    case Step.RIGHT:
      return along(1)
    case Step.FIRST:
      return 0
    case Step.LAST:
      return last
    case Step.PAGE_UP:
      return across(-page)
    case Step.PAGE_DOWN:
      return across(page)
  }
}
