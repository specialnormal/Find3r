import type { ValueOf } from "@/shared/config/value.config"

export const ViewMode = { ICON: "icon", LIST: "list", COLUMN: "column" } as const
export type ViewMode = ValueOf<typeof ViewMode>

/** What the search field does with its text. */
export const SearchScope = {
  /** Narrows the rows already loaded. */
  FILTER: "filter",
  /** Asks the provider for every key below this folder that starts with the text. */
  PREFIX: "prefix"
} as const
export type SearchScope = ValueOf<typeof SearchScope>

export const PaneConfig = {
  /** Rows asked for at once. */
  PAGE: 200,
  /** Windows kept per pane. Scrolling a long folder forgets the far ones. */
  KEEP: 12
} as const

export const HistoryLimit = 100
export const TypeaheadMillis = 900
/** Pause after the last letter before a prefix search goes to the provider. */
export const SearchMillis = 350

export const NewFolderName = "untitled folder"
