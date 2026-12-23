import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Effect } from "effect"

import { HostBun } from "@/server/adapter/host.bun.adapter"
import { Privacy, type PrivacyKind } from "@/server/adapter/privacy.adapter"
import { PrivacyBunLayer } from "@/server/adapter/privacy.bun.adapter"
import { HostName } from "@/shared/config/host.config"

/** What the live suites need from a real macOS, Linux or Windows. */

export const IsWindows = HostBun === HostName.WINDOWS

/** An empty folder with its real path, as open to others as the system makes one. */
export const Folder = Effect.acquireRelease(
  Effect.promise(async () => {
    const path = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "find3r-live-"))
    // Windows lets administrators into the temporary folder, which is open enough.
    if (!IsWindows) await fs.chmod(path, 0o755)
    return path
  }),
  (path) => Effect.promise(() => fs.rm(path, { recursive: true, force: true }))
)

/** Lets everybody read what is there. `S-1-1-0` is everybody on Windows, in every language. */
export const Expose = (path: string, kind?: PrivacyKind) =>
  Effect.promise(async () => {
    if (IsWindows) await Bun.$`icacls ${path} /grant *S-1-1-0:R`.quiet()
    else await fs.chmod(path, kind === "folder" ? 0o755 : 0o644)
  })

/** Whether nobody but the user may do anything with what lies here. */
export const IsPrivate = (path: string) =>
  Effect.flatMap(Privacy, (privacy) => privacy.isClosed(path)).pipe(Effect.provide(PrivacyBunLayer), Effect.orDie)

/** Whether the user may change the file. */
export const IsWritable = (path: string) => Effect.promise(async () => ((await fs.lstat(path)).mode & 0o200) !== 0)

const inherited = ["PATH", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA"]

/** For a process that shall see little of ours. Without the later ones a program on Windows has no network. */
export const Environment = (own: Readonly<Record<string, string>>) => ({
  ...Object.fromEntries(inherited.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : []))),
  ...own
})
