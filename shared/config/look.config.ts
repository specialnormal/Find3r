import { GroupField, SortField, SortOrder } from "./listing.config"
import type { ValueOf } from "./value.config"

export const ViewMode = { ICON: "icon", LIST: "list", COLUMN: "column", GALLERY: "gallery" } as const
export type ViewMode = ValueOf<typeof ViewMode>

export const IconSize = { SMALL: "small", MEDIUM: "medium", LARGE: "large" } as const
export type IconSize = ValueOf<typeof IconSize>

/** How every folder looks until the user chooses otherwise. */
export const LookDefault = {
  view: ViewMode.LIST,
  field: SortField.NAME,
  order: SortOrder.ASCENDING,
  group: GroupField.NONE,
  iconSize: IconSize.MEDIUM,
  /** A line under each icon, such as a file's size. The Mac app had it before it was an option. */
  itemInfo: true,
  /** The details of the selected file after the last column. */
  detail: true
} as const

/** The direction a field starts with. Groups by the same field are listed in it, and the other one reverses them. */
export const DefaultOrder = {
  [SortField.NAME]: SortOrder.ASCENDING,
  [SortField.KIND]: SortOrder.ASCENDING,
  [SortField.SIZE]: SortOrder.DESCENDING,
  [SortField.MODIFIED]: SortOrder.DESCENDING
} as const satisfies Record<SortField, SortOrder>
