import { Feature } from "@/shared/config/feature.config"
import type { ValueOf } from "@/shared/config/value.config"

/** Everything a key or a menu item can ask for. */
export const Action = {
  OPEN: "open",
  PARENT: "parent",
  BACK: "back",
  FORWARD: "forward",
  RENAME: "rename",
  LOOK: "look",
  INFO: "info",
  NEW_FOLDER: "new-folder",
  DELETE: "delete",
  COPY: "copy",
  PASTE: "paste",
  MOVE: "move",
  DOWNLOAD: "download",
  UPLOAD: "upload",
  REFRESH: "refresh",
  VIEW_ICON: "view-icon",
  VIEW_LIST: "view-list",
  VIEW_COLUMN: "view-column",
  VIEW_GALLERY: "view-gallery",
  VIEW_OPTION: "view-option",
  SELECT_ALL: "select-all",
  SEARCH: "search",
  CLEAR: "clear",
  SETTING: "setting"
} as const
export type Action = ValueOf<typeof Action>

/** What each action is called in the list that both apps share. An action without a feature does not compile. */
export const ActionFeature = {
  [Action.OPEN]: Feature.OPEN,
  [Action.PARENT]: Feature.PARENT,
  [Action.BACK]: Feature.HISTORY,
  [Action.FORWARD]: Feature.HISTORY,
  [Action.RENAME]: Feature.RENAME,
  [Action.LOOK]: Feature.LOOK,
  [Action.INFO]: Feature.INFO,
  [Action.NEW_FOLDER]: Feature.NEW_FOLDER,
  [Action.DELETE]: Feature.DELETE,
  [Action.COPY]: Feature.COPY,
  [Action.PASTE]: Feature.COPY,
  [Action.MOVE]: Feature.MOVE,
  [Action.DOWNLOAD]: Feature.DOWNLOAD,
  [Action.UPLOAD]: Feature.UPLOAD,
  [Action.REFRESH]: Feature.RELOAD,
  [Action.VIEW_ICON]: Feature.VIEW_ICON,
  [Action.VIEW_LIST]: Feature.VIEW_LIST,
  [Action.VIEW_COLUMN]: Feature.VIEW_COLUMN,
  [Action.VIEW_GALLERY]: Feature.VIEW_GALLERY,
  [Action.VIEW_OPTION]: Feature.VIEW_OPTION,
  [Action.SELECT_ALL]: Feature.SELECT_ALL,
  [Action.SEARCH]: Feature.FILTER,
  [Action.CLEAR]: Feature.CLEAR,
  [Action.SETTING]: Feature.SETTING
} as const satisfies Record<Action, Feature>

/** Where a key moves the selection. The view decides what each direction means. */
export const Step = {
  UP: "up",
  DOWN: "down",
  LEFT: "left",
  RIGHT: "right",
  FIRST: "first",
  LAST: "last",
  PAGE_UP: "page-up",
  PAGE_DOWN: "page-down"
} as const
export type Step = ValueOf<typeof Step>

interface Shortcut {
  /** Physical key, so Option combinations and other keyboard layouts still match. */
  readonly code: string
  readonly shift?: true
  readonly option?: true
}

/**
 * Finder's own shortcuts, pressed with Command (Control outside macOS). A browser keeps some of them for itself,
 * so each also answers to Option in place of Command.
 */
export const CommandKey = {
  [Action.OPEN]: [{ code: "ArrowDown" }, { code: "KeyO" }],
  [Action.PARENT]: [{ code: "ArrowUp" }],
  [Action.BACK]: [{ code: "BracketLeft" }],
  [Action.FORWARD]: [{ code: "BracketRight" }],
  [Action.INFO]: [{ code: "KeyI" }],
  [Action.NEW_FOLDER]: [{ code: "KeyN", shift: true }],
  [Action.DELETE]: [{ code: "Backspace" }],
  [Action.COPY]: [{ code: "KeyC" }],
  [Action.PASTE]: [{ code: "KeyV" }],
  [Action.MOVE]: [{ code: "KeyV", option: true }],
  [Action.REFRESH]: [{ code: "KeyR" }],
  [Action.VIEW_ICON]: [{ code: "Digit1" }],
  [Action.VIEW_LIST]: [{ code: "Digit2" }],
  [Action.VIEW_COLUMN]: [{ code: "Digit3" }],
  [Action.VIEW_GALLERY]: [{ code: "Digit4" }],
  [Action.VIEW_OPTION]: [{ code: "KeyJ" }],
  [Action.SELECT_ALL]: [{ code: "KeyA" }],
  [Action.SEARCH]: [{ code: "KeyF" }]
} as const satisfies Partial<Record<Action, ReadonlyArray<Shortcut>>>

/** Option-only spellings that differ from the Command ones. */
export const OptionKey = {
  [Action.NEW_FOLDER]: [{ code: "KeyN" }, { code: "KeyN", shift: true }],
  [Action.BACK]: [{ code: "ArrowLeft" }, { code: "BracketLeft" }],
  [Action.FORWARD]: [{ code: "ArrowRight" }, { code: "BracketRight" }],
  [Action.MOVE]: [{ code: "KeyM" }],
  // Browsers open their own settings with Command.
  [Action.SETTING]: [{ code: "Comma" }]
} as const satisfies Partial<Record<Action, ReadonlyArray<Shortcut>>>

/** Keys without a modifier. */
export const PlainKey = {
  Enter: Action.RENAME,
  F2: Action.RENAME,
  " ": Action.LOOK,
  Delete: Action.DELETE,
  Escape: Action.CLEAR
} as const satisfies Record<string, Action>

export const StepKey = {
  ArrowUp: Step.UP,
  ArrowDown: Step.DOWN,
  ArrowLeft: Step.LEFT,
  ArrowRight: Step.RIGHT,
  Home: Step.FIRST,
  End: Step.LAST,
  PageUp: Step.PAGE_UP,
  PageDown: Step.PAGE_DOWN
} as const satisfies Record<string, Step>

/** Menu hints, written the way macOS writes them. */
export const ActionHint = {
  [Action.OPEN]: "⌘↓",
  [Action.PARENT]: "⌘↑",
  [Action.BACK]: "⌘[",
  [Action.FORWARD]: "⌘]",
  [Action.RENAME]: "↩",
  [Action.LOOK]: "Space",
  [Action.INFO]: "⌘I",
  [Action.NEW_FOLDER]: "⌥N",
  [Action.DELETE]: "⌘⌫",
  [Action.COPY]: "⌘C",
  [Action.PASTE]: "⌘V",
  [Action.MOVE]: "⌥⌘V",
  [Action.REFRESH]: "⌘R",
  [Action.VIEW_ICON]: "⌘1",
  [Action.VIEW_LIST]: "⌘2",
  [Action.VIEW_COLUMN]: "⌘3",
  [Action.VIEW_GALLERY]: "⌘4",
  [Action.VIEW_OPTION]: "⌘J",
  [Action.SELECT_ALL]: "⌘A",
  [Action.SEARCH]: "⌘F",
  [Action.SETTING]: "⌥,"
} as const satisfies Partial<Record<Action, string>>
