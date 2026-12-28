import { writeFileSync } from "node:fs"

/**
 * The helper of an update that looks right and does not start, for `windows-update.bun.ts`. It answers the installer's
 * question before the exchange, and ends at once below the window that an update has opened. Never part of a release.
 */
const tried = process.env["FIND3R_TRIED"]
if (tried !== undefined && process.env["FIND3R_LINGER"] === "false") {
  writeFileSync(tried, "")
  process.exit(1)
}
await import("../app/desktop/main.bun")
