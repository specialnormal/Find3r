import type { ValueOf } from "./value.config"

export const AppConfig = {
  NAME: "Find3r",
  HOST: "127.0.0.1",
  PORT: 8080,
  /** The name of the master key in the macOS Keychain and the Windows Credential Manager. */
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
  /** Another name for the key in the system's password store, so that the Edge app never touches the usual one. */
  KEYCHAIN_SERVICE: "FIND3R_KEYCHAIN_SERVICE",
  TIME_ZONE: "TZ",
  /** Set by Windows: the folder for what a program keeps on this computer. */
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
  /** The macOS Keychain, or the Credential Manager on Windows. The value is on disk already, so it stays. */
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
  REMOTE: "remote",
  JOB: "job",
  VAULT: "vault.json",
  /** What the Mac window last showed. */
  DESK: "desk.json",
  /** Files that other apps were given, until the program ends. Each is whole and has a note. */
  OPEN: "open",
  /** The notes: what each of them was when it was given. No app is ever told of this folder or the next. */
  GIFT: "gift",
  /** Downloads for other apps that are not whole yet. */
  PARTIAL: "partial",
  /** Those of them that an app changed. They belong to the user, and nothing here touches them again. */
  KEPT: "kept",
  MASTER_KEY: "master.key",
  LOCK: "find3r.lock"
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
