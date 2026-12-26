/** Put in place by `cmd/build-web.bun.ts`. */
declare const FIND3R_PAGE_BUILD: string | undefined

/** Which bundle this is. The server has a map of the one it serves. Empty where nothing was bundled. */
export const PageBuild = typeof FIND3R_PAGE_BUILD === "undefined" ? "" : FIND3R_PAGE_BUILD

export const FaultLimit = {
  /** Different defects that one window tells of. The server takes no more in a day. */
  WINDOW: 5,
  /** How long one is tried to be told. */
  TELL: "3 seconds",
  /** Those that wait until somebody listens. */
  WAIT: 16
} as const
