import type { ValueOf } from "./value.config"

/**
 * What the desktop helper ends with when it cannot start and the user can do something about it. The window has nothing
 * else to go by: the helper has not said a word yet. Any other code is an end nobody can explain.
 */
export const StartCode = {
  /** Another Find3r holds the data. */
  LOCKED: 71,
  /** The key of the saved remotes is missing or another one. */
  KEY: 72,
  /** A newer version wrote the data. */
  NEWER: 73
} as const
export type StartCode = ValueOf<typeof StartCode>

/** What the window says for each. */
export const StartText = {
  LOCKED: "Find3r is already open. Use that window, or close it and try again.",
  KEY: "The key to your saved remotes is missing or does not fit. Put Find3r’s data folder back from a backup and try again. Your files in the cloud are not affected.",
  NEWER: "A newer version of Find3r has used this data. Open that version instead.",
  /** The helper is not there. */
  ABSENT_MAC: "Find3r is not complete. Unpack the download again and move Find3r to Applications.",
  ABSENT_WINDOWS:
    "Find3r is not complete. Choose Extract All on the zip you downloaded, and open Find3r.exe in the new folder.",
  ABSENT_LINUX: "Find3r is not complete. Unpack the download again and keep all of its files in one folder."
} as const
