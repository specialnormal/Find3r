/** What Settings, and the lines about updates and reports below the sidebar, say in every app. `{…}` is filled in. */
export const SettingText = {
  TITLE: "Settings",
  OPEN: "Settings…",
  VERSION: "Version {version}",
  DONE: "Done",

  UPDATE: "Updates",
  DAILY: "Look for new versions once a day",
  ASK: "Look for new versions once a day?",
  YES: "Look for Updates",
  NO: "No Thanks",
  CHECK: "Check Now",
  CHECKING: "Checking…",
  AVAILABLE: "Find3r {version} is available.",
  DOWNLOAD: "Open Download Page",
  UNKNOWN: "Find3r could not ask github.com. Try again later.",

  REPORT: "Reports",
  SEND: "Send error reports, usage counts, timings and transfer totals",
  // Whoever changes what is named here raises `ReportNotice`, so that everybody is told.
  NOTICE:
    "Find3r sends error reports, usage counts, timings, and totals of files, bytes and storage requests to its developer through sentry.io.",
  PROMISE: "They never contain file names, buckets, addresses or keys.",
  AGREE: "OK",
  DECLINE: "Turn Off",
  ABSENT: "This build sends no reports.",

  CACHE: "Cache",
  USED: "{size} used",
  CLEAR: "Clear Cache",
  CLEARING: "Clearing…",
  CLEARED: "Cleared.",
  UNUSED: "The cache is not in use. Restart Find3r to use it again."
} as const

/** The web app speaks of the computer that runs Find3r, which need not be the one it is seen on. */
export const SettingPlaceText = {
  PRIVACY: {
    web: "Find3r asks github.com, which sees this server’s IP address but nothing about you or your files.",
    desktop: "Find3r asks github.com, which sees this computer’s IP address but nothing about you or your files."
  },
  NEWEST: {
    web: "You have the newest version for this server.",
    desktop: "You have the newest version for this computer."
  },
  OFF: {
    web: "Update checks are turned off for this server.",
    desktop: "Update checks are turned off for this computer."
  },
  SENT: {
    web: "This applies to everyone who uses this server. sentry.io sees this server’s IP address, and Find3r asks it not to store it.",
    desktop: "sentry.io sees this computer’s IP address, and Find3r asks it not to store it."
  },
  SILENT: {
    web: "Reports are turned off for this server.",
    desktop: "Reports are turned off for this computer."
  },
  KEPT: {
    web: "Folders and previews you looked at are kept on the computer that runs Find3r, encrypted, so that they open at once.",
    desktop: "Folders and previews you looked at are kept on this computer, encrypted, so that they open at once."
  }
} as const satisfies Record<string, Readonly<Record<"web" | "desktop", string>>>
