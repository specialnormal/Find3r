import { expect, it } from "@effect/vitest"

import { ViewMode } from "@/client/config/finder.config"
import { Action, Step } from "@/client/config/keyboard.config"

import { GridOf, ResolveKey, ResolveShortcut, StepFrom, type KeyPress } from "./keyboard.usecase"

const press = (code: string, held: Partial<KeyPress> = {}): KeyPress => ({
  key: code.replace(/^(Key|Digit)/, "").toLowerCase(),
  code,
  shift: false,
  ctrl: false,
  alt: false,
  meta: false,
  ...held
})
const command = { meta: true }
const option = { alt: true }

it.each([
  [press("ArrowDown", command), Action.OPEN],
  [press("ArrowUp", command), Action.PARENT],
  [press("BracketLeft", command), Action.BACK],
  [press("BracketRight", command), Action.FORWARD],
  [press("KeyI", command), Action.INFO],
  [press("KeyN", { ...command, shift: true }), Action.NEW_FOLDER],
  [press("Backspace", command), Action.DELETE],
  [press("KeyC", command), Action.COPY],
  [press("KeyV", command), Action.PASTE],
  [press("KeyV", { ...command, ...option }), Action.MOVE],
  [press("KeyR", command), Action.REFRESH],
  [press("Digit1", command), Action.VIEW_ICON],
  [press("Digit2", command), Action.VIEW_LIST],
  [press("Digit3", command), Action.VIEW_COLUMN],
  [press("KeyA", { ctrl: true }), Action.SELECT_ALL],
  // Option types letters such as "˜" on a Mac, so only the physical key can be trusted.
  [press("KeyN", { ...option, key: "Dead" }), Action.NEW_FOLDER],
  [press("Digit3", { ...option, key: "£" }), Action.VIEW_COLUMN],
  [press("ArrowLeft", option), Action.BACK],
  [press("ArrowRight", option), Action.FORWARD],
  [press("KeyM", option), Action.MOVE],
  [press("KeyR", option), Action.REFRESH]
])("$0.code asks for $1", (key, action) => {
  expect(ResolveShortcut(key)).toEqual({ _tag: "Act", action })
})

it("leaves unknown combinations and bare keys to the browser", () => {
  expect(ResolveShortcut(press("KeyT", command))).toBeUndefined()
  expect(ResolveShortcut(press("KeyN", command))).toBeUndefined()
  expect(ResolveShortcut(press("KeyI"))).toBeUndefined()
  expect(ResolveKey(press("KeyI", command), false)).toBeUndefined()
  expect(ResolveKey(press("Tab", { key: "Tab" }), false)).toBeUndefined()
})

it("reads plain keys as actions, steps or letters of a name", () => {
  expect(ResolveKey(press("Enter", { key: "Enter" }), false)).toEqual({ _tag: "Act", action: Action.RENAME })
  expect(ResolveKey(press("Space", { key: " " }), false)).toEqual({ _tag: "Act", action: Action.LOOK })
  expect(ResolveKey(press("Space", { key: " " }), true)).toEqual({ _tag: "Type", text: " " })
  expect(ResolveKey(press("ArrowDown", { key: "ArrowDown", shift: true }), false)).toEqual({
    _tag: "Step",
    step: Step.DOWN,
    extend: true
  })
  expect(ResolveKey(press("KeyD", { key: "ก" }), false)).toEqual({ _tag: "Type", text: "ก" })
})

const list = { mode: ViewMode.LIST, count: 50, lane: 1, line: 10 }
const icon = { mode: ViewMode.ICON, count: 10, lane: 4, line: 2 }

it.each([
  { name: "enters at the top", from: null, step: Step.DOWN, grid: list, to: 0 },
  { name: "enters at the bottom", from: null, step: Step.UP, grid: list, to: 49 },
  { name: "stops at the top", from: 0, step: Step.UP, grid: list, to: 0 },
  { name: "stops at the bottom", from: 49, step: Step.DOWN, grid: list, to: 49 },
  { name: "moves a page", from: 5, step: Step.PAGE_DOWN, grid: list, to: 15 },
  { name: "lands on the edge", from: 5, step: Step.PAGE_UP, grid: list, to: 0 },
  { name: "jumps to the end", from: 5, step: Step.LAST, grid: list, to: 49 },
  { name: "jumps to the start", from: 5, step: Step.FIRST, grid: list, to: 0 },
  { name: "has no sideways in a list", from: 5, step: Step.LEFT, grid: list, to: undefined },
  { name: "moves a line of icons", from: 1, step: Step.DOWN, grid: icon, to: 5 },
  { name: "falls onto a short last line", from: 7, step: Step.DOWN, grid: icon, to: 9 },
  { name: "stays on the last line", from: 8, step: Step.DOWN, grid: icon, to: 8 },
  { name: "keeps the column on a page up", from: 6, step: Step.PAGE_UP, grid: icon, to: 2 },
  { name: "wraps to the next line", from: 3, step: Step.RIGHT, grid: icon, to: 4 },
  { name: "ends at the last icon", from: 9, step: Step.RIGHT, grid: icon, to: 9 },
  { name: "goes nowhere in an empty folder", from: null, step: Step.DOWN, grid: { ...list, count: 0 }, to: undefined }
])("$name", ({ from, grid, step, to }) => {
  expect(StepFrom(from, step, grid)).toBe(to)
})

it("counts whole icons per line, and at least one", () => {
  expect(GridOf({ width: 500, height: 300 }, 116, 100)).toEqual({ lane: 4, line: 3 })
  expect(GridOf({ width: 20, height: 0 }, 116, 100)).toEqual({ lane: 1, line: 1 })
})
