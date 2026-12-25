import { PreviewKind } from "./preview.config"
import type { ValueOf } from "./value.config"

export const Platform = { WEB: "web", MAC: "mac", WINDOWS: "windows", LINUX: "linux" } as const
export type Platform = ValueOf<typeof Platform>

/**
 * Everything a person can do in any app. Each app maps each of its commands to one of these, and
 * `app/parity/scenario.json` plays at least one scenario for each.
 */
export const Feature = {
  // Going somewhere
  OPEN: "open",
  OPEN_APP: "open-app",
  PARENT: "parent",
  HISTORY: "history",
  PATH_BAR: "path-bar",
  SIDEBAR: "sidebar",
  SIDEBAR_TOGGLE: "sidebar-toggle",
  REMOTE_PAGE: "remote-page",
  RELOAD: "reload",
  BUCKET_RELOAD: "bucket-reload",
  LOAD_MORE: "load-more",
  RESTORE: "restore",
  RECONNECT: "reconnect",

  // Views
  VIEW_ICON: "view-icon",
  VIEW_LIST: "view-list",
  VIEW_COLUMN: "view-column",
  VIEW_GALLERY: "view-gallery",
  VIEW_OPTION: "view-option",
  ICON_SIZE: "icon-size",
  ITEM_INFO: "item-info",
  COLUMN_DETAIL: "column-detail",
  SORT: "sort",
  GROUP: "group",

  // Choosing
  SELECT: "select",
  SELECT_RANGE: "select-range",
  SELECT_ALL: "select-all",
  CLEAR: "clear",
  TYPE_AHEAD: "type-ahead",
  FILTER: "filter",
  SEARCH_PREFIX: "search-prefix",

  // Changing something
  NEW_FOLDER: "new-folder",
  RENAME: "rename",
  RENAME_LEAVE: "rename-leave",
  DELETE: "delete",
  COPY: "copy",
  MOVE: "move",
  DRAG_ROW: "drag-row",
  UPLOAD: "upload",
  UPLOAD_DROP: "upload-drop",
  UPLOAD_FOLDER: "upload-folder",
  UPLOAD_RESELECT: "upload-reselect",
  DOWNLOAD: "download",
  DOWNLOAD_FOLDER: "download-folder",
  /** Downloading a frozen selection: more rows than `ListingLimit.SELECTION`, which only the server can name. */
  DOWNLOAD_ALL: "download-all",

  // Looking at something
  LOOK: "look",
  LOOK_PDF: "look-pdf",
  LOOK_AUDIO: "look-audio",
  LOOK_VIDEO: "look-video",
  GALLERY_PREVIEW: "gallery-preview",
  IMAGE_GUARD: "image-guard",
  INFO: "info",
  INFO_FOLLOW: "info-follow",

  // Jobs
  JOB_PANEL: "job-panel",
  JOB_CONTROL: "job-control",
  JOB_CONFLICT: "job-conflict",
  JOB_DETAIL: "job-detail",

  // The app itself
  REMOTE_ADD: "remote-add",
  REMOTE_EDIT: "remote-edit",
  REMOTE_REMOVE: "remote-remove",
  SETTING: "setting",
  UPDATE: "update",
  CACHE_CLEAR: "cache-clear",
  SIGN_IN: "sign-in",
  WINDOW: "window"
} as const
export type Feature = ValueOf<typeof Feature>

interface Gap {
  /**
   * What the app is expected to lack: a command nobody can give there, or a part of the screen that shows something
   * else. A scenario that fails for any other cause, or passes, fails the check.
   */
  readonly miss: string
  /** For a part of the screen, what differs in it. The rest of it must be as in the other app. */
  readonly instead?: Readonly<Record<string, unknown>>
  readonly reason: string
}

/** The Mac and the Windows app are the same window, so they lack the same. */
const DesktopGap = {
  [Feature.LOOK_PDF]: {
    miss: "preview",
    instead: { kind: PreviewKind.NONE },
    reason: "The window kit cannot draw a PDF."
  },
  [Feature.LOOK_AUDIO]: {
    miss: "preview",
    instead: { kind: PreviewKind.NONE },
    reason: "The window kit cannot play sound."
  },
  [Feature.LOOK_VIDEO]: {
    miss: "preview",
    instead: { kind: PreviewKind.NONE },
    reason: "The window kit cannot play a video."
  },
  [Feature.UPLOAD_RESELECT]: { miss: "reselect", reason: "The desktop app reads the file again by itself." },
  [Feature.SIGN_IN]: { miss: "sign-in", reason: "Only the person at this computer can reach its helper." }
} as const satisfies Partial<Record<Feature, Gap>>

/** The only differences that are allowed between the apps. */
export const FeatureGap = {
  [Platform.WEB]: {
    [Feature.OPEN_APP]: { miss: "open-app", reason: "A browser cannot start another app with a file." },
    [Feature.REMOTE_PAGE]: { miss: "open-remote", reason: "The sidebar already lists every bucket of a remote." },
    [Feature.BUCKET_RELOAD]: { miss: "reload-bucket", reason: "Reloading the page reads the buckets again." },
    [Feature.UPLOAD_FOLDER]: { miss: "upload-folder", reason: "Browsers hand over files, not folders." },
    [Feature.DOWNLOAD_FOLDER]: { miss: "download", reason: "A browser saves one file at a time." },
    [Feature.DOWNLOAD_ALL]: {
      miss: "download",
      reason: "A browser saves one file at a time, and only the server can name the files of a frozen selection."
    },
    [Feature.IMAGE_GUARD]: {
      miss: "preview",
      instead: { kind: PreviewKind.IMAGE },
      reason: "A browser decodes an image before it tells its dimensions."
    },
    [Feature.WINDOW]: { miss: "quit", reason: "The window belongs to the browser." }
  },
  [Platform.MAC]: DesktopGap,
  [Platform.WINDOWS]: DesktopGap,
  [Platform.LINUX]: DesktopGap
} as const satisfies Record<Platform, Partial<Record<Feature, Gap>>>
