import fs from "node:fs/promises"

import { Effect, Layer } from "effect"

import { HostName } from "@/shared/config/host.config"

import { RepairText } from "./access-list.adapter"
import { CodeOf } from "./durable.bun.adapter"
import { HostBun } from "./host.bun.adapter"
import { Privacy, PrivacyError, PrivacyKind } from "./privacy.adapter"
import { WindowsAccess } from "./windows.bun.adapter"

const PrivateMode = { [PrivacyKind.FOLDER]: 0o700, [PrivacyKind.FILE]: 0o600 } as const

/** Each step throws an error with a `code`. */
interface Step {
  readonly create: (path: string, kind: PrivacyKind) => Promise<void>
  readonly close: (path: string, kind: PrivacyKind) => Promise<void>
  readonly isClosed: (path: string) => Promise<boolean>
  readonly read: (path: string) => Promise<string>
  readonly user: () => string
}

const step = {
  [HostName.POSIX]: {
    // The mode is there from the first moment, and the umask can only take more away.
    create: async (path, kind) => {
      if (kind === PrivacyKind.FOLDER) await fs.mkdir(path, PrivateMode[kind])
      else await (await fs.open(path, "wx", PrivateMode[kind])).close()
    },
    close: async (path, kind) => {
      const { mode } = await fs.lstat(path)
      await fs.chmod(path, (mode & 0o700) | PrivateMode[kind])
    },
    isClosed: async (path) => ((await fs.lstat(path)).mode & 0o077) === 0,
    read: (path) => fs.readFile(path, "utf8"),
    user: () => String(process.getuid?.() ?? "<user>")
  },
  // Modes are always 666 or 444 there, so `chmod` proves nothing.
  [HostName.WINDOWS]: WindowsAccess
} as const satisfies Record<HostName, Step>

const attempt = <A>(path: string, work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (error) => new PrivacyError({ path, code: CodeOf(error) }) })

const { close, create, isClosed, read, user }: Step = step[HostBun]

export const PrivacyBunLayer = Layer.succeed(
  Privacy,
  Privacy.of({
    create: (path, kind) => attempt(path, () => create(path, kind)),
    close: (path, kind) => attempt(path, () => close(path, kind)),
    isClosed: (path) => attempt(path, () => isClosed(path)),
    read: (path) => attempt(path, () => read(path)),
    repair: (path) => RepairText(HostBun, path, user())
  })
)
