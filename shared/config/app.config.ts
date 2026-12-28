import type { ValueOf } from "./value.config"

export const AppConfig = {
  NAME: "Find3r",
  HOST: "127.0.0.1",
  PORT: 8080,
  /** Where versions before 0.4 kept the master key: the macOS Keychain or the Windows Credential Manager. */
  KEYCHAIN_SERVICE: "homelab.find3r",
  KEYCHAIN_NAME: "master-key"
} as const

export const EnvName = {
  HOST: "FIND3R_HOST",
  PORT: "FIND3R_PORT",
  ORIGIN: "FIND3R_ORIGIN",
  DATA_DIR: "FIND3R_DATA_DIR",
  PASSWORD: "FIND3R_PASSWORD",
  PASSWORD_FILE: "FIND3R_PASSWORD_FILE",
  MASTER_KEY: "FIND3R_MASTER_KEY",
  MASTER_KEY_FILE: "FIND3R_MASTER_KEY_FILE",
  TIME_ZONE: "TZ",
  /** "false" for a server that must ask nobody but the storage providers. */
  UPDATE_CHECK: "FIND3R_UPDATE_CHECK",
  /** "false" where the key of a version before 0.4 must not be looked for, as in Find3r Edge. */
  KEYCHAIN: "FIND3R_KEYCHAIN",
  /** "false" for no error reports, usage counts, timings and transfer totals, whatever anybody says in Settings. */
  REPORT: "FIND3R_REPORT",
  /** "false" for a helper that must end with its window. Set by the window alone. */
  LINGER: "FIND3R_LINGER",
  /** Set by Windows. Versions before 0.4 kept their data below it. */
  LOCAL_DATA: "LOCALAPPDATA"
} as const
export type EnvName = ValueOf<typeof EnvName>

export const AppHost = { WEB: "web", DESKTOP: "desktop" } as const
export type AppHost = ValueOf<typeof AppHost>

export const KeySourceName = {
  ENV_FILE: "env-file",
  ENV: "env",
  /** `DATA_DIR/master.key`, stored beside the data it protects. */
  DATA_FILE: "data-file",
  /** Only read, to move the key of a version before 0.4 out of the macOS Keychain or the Credential Manager. */
  KEYCHAIN: "keychain"
} as const
export type KeySourceName = ValueOf<typeof KeySourceName>

export const AppWarning = {
  KEY_BESIDE_DATA: "key-beside-data",
  KEYCHAIN_UNAVAILABLE: "keychain-unavailable",
  /** Serving without a password, which is only possible on loopback. */
  NO_PASSWORD: "no-password"
} as const
export type AppWarning = ValueOf<typeof AppWarning>

/** Wording the UI, README and logs share, so a warning reads the same everywhere. */
export const WarningText = {
  [AppWarning.KEY_BESIDE_DATA]:
    "This key is stored beside the data it protects. Anyone who copies this volume can read the credentials.",
  [AppWarning.KEYCHAIN_UNAVAILABLE]:
    "The system's password store was unavailable at first setup, so the key is stored in a file only you can read.",
  [AppWarning.NO_PASSWORD]: "No operator password is set. Find3r only accepts connections from this machine."
} as const satisfies Record<AppWarning, string>

/** Files below the data directory. Folder names carry no slash. */
export const DataPath = {
  /** The key's record and the remotes, each remote sealed as a whole. */
  STORE: "find3r.db",
  /** What was seen last, sealed. It may be deleted at any time, and is made anew when anything is wrong with it. */
  CACHE: "cache.db",
  /** Where versions before 0.4 kept a file per remote. They are moved into `STORE` at the first start. */
  REMOTE: "remote",
  JOB: "job",
  /** Where those versions kept the key's record. What is left here tells them to stop. */
  VAULT: "vault.json",
  /** What the Mac window last showed. */
  DESK: "desk.json",
  /** Whether to look for new versions, and what was found. */
  UPDATE: "update.json",
  /** Whether to report, and what was reported today. */
  REPORT: "report.json",
  /** Files that other apps were given, until the program ends. Each is whole and has a note. */
  OPEN: "open",
  /** The notes: what each of them was when it was given. No app is ever told of this folder or the next. */
  GIFT: "gift",
  /** Downloads for other apps that are not whole yet. */
  PARTIAL: "partial",
  /** Those of them that an app changed. They belong to the user, and nothing here touches them again. */
  KEPT: "kept",
  MASTER_KEY: "master.key",
  LOCK: "find3r.lock",
  /** Held beside the lock until Find3r is about to end. Whoever takes it meanwhile asks for the lock. */
  LIVE: "find3r.live",
  /** Keeps the default folder, with the key in it, out of a repository of somebody's settings. */
  IGNORE: ".gitignore"
} as const
export type DataPath = ValueOf<typeof DataPath>

/** Those that are folders. Nobody but the user may look into them. */
export const DataFolder = {
  REMOTE: DataPath.REMOTE,
  JOB: DataPath.JOB,
  OPEN: DataPath.OPEN,
  GIFT: DataPath.GIFT,
  PARTIAL: DataPath.PARTIAL,
  KEPT: DataPath.KEPT
} as const
