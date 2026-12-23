import type { ValueOf } from "@/shared/config/value.config"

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
  KEEP: 12,
  /** Panes with an open listing. All of them are watched, because an unwatched one neither loads nor hears of changes. */
  LIVE: 8
} as const

/** How long the selection has to rest before something is fetched for it. */
export const RestMillis = {
  /** Before a folder opens as the next column while the arrow keys are used. */
  FOLDER: 150,
  /** Before the gallery or Get Info asks about a file. */
  FACT: 250
} as const

export const StoreName = {
  /** In `localStorage`: one look for every window. */
  LOOK: "find3r.look",
  /** In `sessionStorage`: the place of one window. */
  DESK: "find3r.desk"
} as const

export const HistoryLimit = 100
export const TypeaheadMillis = 900
/** Pause after the last letter before a prefix search goes to the provider. */
export const SearchMillis = 350

export const NewFolderName = "untitled folder"
