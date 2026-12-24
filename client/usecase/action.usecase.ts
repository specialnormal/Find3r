import { Action, ActionHint } from "@/client/config/keyboard.config"
import { RowKind } from "@/shared/config/listing.config"
import { ViewMode } from "@/shared/config/look.config"

import { CanGo } from "./place.usecase"
import { ChoiceCount, HasUnsafe, OnlyRow } from "./selection.usecase"
import { ActivePlace, IsCopy, IsPicking, IsSearching, IsSettled, type FinderModel } from "./state.usecase"

/** What the current view and selection allow. Buttons, menu items and keys all ask here. */
export const CanDo = (model: FinderModel, action: Action): boolean => {
  const { choice, clipboard, history, mode } = model
  const place = ActivePlace(model)
  const count = ChoiceCount(choice)
  const only = OnlyRow(choice)
  const settled = IsSettled(model)
  const safe = settled && count > 0 && !HasUnsafe(choice)
  switch (action) {
    case Action.OPEN:
      // Opening changes nothing, so the rows of a copy are good enough, though not a selection that is still sought.
      return (settled || (IsCopy(model) && !IsPicking(model))) && only !== undefined && only.addressable
    case Action.RENAME:
      return settled && only !== undefined && only.addressable
    case Action.PARENT:
      return place !== undefined && (place.prefix !== "" || IsSearching(model))
    case Action.BACK:
      return CanGo(history, -1)
    case Action.FORWARD:
      return CanGo(history, 1)
    case Action.LOOK:
      // It follows the selection, as Get Info does, so it may open before that is final.
      return only !== undefined && only.addressable
    case Action.INFO:
      // Open, it can always be closed. Several items and a whole bucket have facts too.
      return model.info || (place !== undefined && (only?.addressable ?? true))
    case Action.DELETE:
    case Action.COPY:
      return safe
    case Action.PASTE:
    case Action.MOVE:
      return clipboard !== null && place !== undefined
    case Action.DOWNLOAD:
      return safe && choice.frozen === null && choice.row.every(({ kind }) => kind === RowKind.OBJECT)
    case Action.VIEW_ICON:
      return mode !== ViewMode.ICON
    case Action.VIEW_LIST:
      return mode !== ViewMode.LIST
    case Action.VIEW_COLUMN:
      return mode !== ViewMode.COLUMN
    case Action.VIEW_GALLERY:
      return mode !== ViewMode.GALLERY
    case Action.NEW_FOLDER:
    case Action.UPLOAD:
    case Action.REFRESH:
    case Action.SELECT_ALL:
    case Action.SEARCH:
    case Action.VIEW_OPTION:
      return place !== undefined
    case Action.CLEAR:
    case Action.SETTING:
      return true
  }
}

/**
 * Whether a shortcut is taken from the browser. One that can do nothing here is left alone, so ⌘C still copies text.
 * Back and forward are always taken, or the browser would leave the app at the end of the history.
 */
export const ClaimsKey = (model: FinderModel, action: Action): boolean =>
  action === Action.BACK || action === Action.FORWARD || CanDo(model, action)

const hint: Partial<Record<Action, string>> = ActionHint

/** The keys behind an action, as macOS writes them. */
export const HintOf = (action: Action): string => hint[action] ?? ""

const text = {
  [Action.OPEN]: "Open",
  [Action.LOOK]: "Quick Look",
  [Action.INFO]: "Get Info",
  [Action.RENAME]: "Rename",
  [Action.COPY]: "Copy",
  [Action.PASTE]: "Paste",
  [Action.MOVE]: "Move Here",
  [Action.DOWNLOAD]: "Download",
  [Action.DELETE]: "Delete…",
  [Action.NEW_FOLDER]: "New Folder",
  [Action.UPLOAD]: "Upload Files…",
  [Action.REFRESH]: "Refresh",
  [Action.SELECT_ALL]: "Select All",
  [Action.VIEW_OPTION]: "Show View Options"
} as const satisfies Partial<Record<Action, string>>

export interface MenuItem {
  readonly value: Action
  readonly label: string
  readonly disabled: boolean
}

/**
 * The right-click menu, in groups. It offers what fits the selection, or the folder when nothing is selected. The view
 * puts Group By and Sort By before the last group of the folder's menu.
 */
export const MenuOf = (model: FinderModel): ReadonlyArray<ReadonlyArray<MenuItem>> => {
  const group: ReadonlyArray<ReadonlyArray<keyof typeof text>> =
    ChoiceCount(model.choice) > 0
      ? [
          [Action.OPEN, Action.LOOK, Action.INFO],
          [Action.RENAME, Action.COPY, Action.PASTE, Action.MOVE, Action.DOWNLOAD],
          [Action.DELETE]
        ]
      : [
          [Action.NEW_FOLDER, Action.UPLOAD],
          model.clipboard === null ? [Action.SELECT_ALL] : [Action.PASTE, Action.MOVE, Action.SELECT_ALL],
          [Action.INFO, Action.REFRESH],
          [Action.VIEW_OPTION]
        ]
  return group.map((action) => action.map((value) => ({ value, label: text[value], disabled: !CanDo(model, value) })))
}
