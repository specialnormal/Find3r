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

/** How often the page reminds the server to look for a new version. It does so at most once a day. */
export const RemindInterval = "1 hour"

/** How long the selection has to rest before something is fetched for it. */
export const RestMillis = {
  /** Before a folder opens as the next column while the arrow keys are used. */
  FOLDER: 150,
  /** Before the gallery or Get Info asks about a file. */
  FACT: 250
} as const

/**
 * How the page asks whether the selected rows are still listed, and for another order or filter. No action uses the
 * selection before the answer is there.
 */
export const CheckConfig = {
  /** An answer that takes longer counts as none. It is still welcome when it comes. */
  WAIT_MILLIS: 4_000,
  /** Pause before the second question. It doubles each time. */
  REST_MILLIS: 1_000,
  /** Questions without an answer before the user is told. */
  TRY: 4
} as const
/** How long the server may take to say which rows a key or Select All chooses. */
export const PickMillis = 10_000
/** How long a frozen selection that nobody wants any more may take, with the release of what the server keeps for it. */
export const LateMillis = 2_000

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
