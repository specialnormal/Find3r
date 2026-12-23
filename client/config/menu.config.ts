import { GroupField, SortField, SortOrder } from "@/shared/config/listing.config"
import { IconSize, ViewMode } from "@/shared/config/look.config"
import type { ValueOf } from "@/shared/config/value.config"

import { Action } from "./keyboard.config"

/** The menus that choose one of a few. Each has a button in the toolbar, and two of them are also in the context menu. */
export const PickMenu = { VIEW: "view", GROUP: "group", SORT: "sort" } as const
export type PickMenu = ValueOf<typeof PickMenu>

export const PickMenuText = {
  [PickMenu.VIEW]: "View",
  [PickMenu.GROUP]: "Group By",
  [PickMenu.SORT]: "Sort By"
} as const

/** In Finder's order. */
export const ViewText = {
  [ViewMode.ICON]: { label: "as Icons", action: Action.VIEW_ICON },
  [ViewMode.LIST]: { label: "as List", action: Action.VIEW_LIST },
  [ViewMode.COLUMN]: { label: "as Columns", action: Action.VIEW_COLUMN },
  [ViewMode.GALLERY]: { label: "as Gallery", action: Action.VIEW_GALLERY }
} as const satisfies Record<ViewMode, { readonly label: string; readonly action: Action }>

export const SortText = {
  [SortField.NAME]: "Name",
  [SortField.KIND]: "Kind",
  [SortField.MODIFIED]: "Date Modified",
  [SortField.SIZE]: "Size"
} as const satisfies Record<SortField, string>

export const GroupText = { [GroupField.NONE]: "None", ...SortText } as const satisfies Record<GroupField, string>

export const OrderText = {
  [SortOrder.ASCENDING]: "Ascending",
  [SortOrder.DESCENDING]: "Descending"
} as const satisfies Record<SortOrder, string>

export const IconSizeText = {
  [IconSize.SMALL]: "Small",
  [IconSize.MEDIUM]: "Medium",
  [IconSize.LARGE]: "Large"
} as const satisfies Record<IconSize, string>
