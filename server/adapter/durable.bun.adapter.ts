import { dlopen, FFIType } from "bun:ffi"
import { randomBytes } from "node:crypto"
import fs, { type FileHandle } from "node:fs/promises"
import { join } from "node:path"

import { HostName } from "@/shared/config/host.config"

import { PartialPrefix } from "../entity/disk.entity"
import { HostBun } from "./host.bun.adapter"
import type { LockMark } from "./lock-mark.adapter"
import { WindowsMark } from "./windows.bun.adapter"

/**
 * Promise-based steps shared by the private data directory and the user's disk. Adapters wrap them in Effects.
 * They use `fs.<name>` on the default import, so a check can stop the process between two steps.
 */

const isWindows = HostBun === HostName.WINDOWS

const fullSyncCommand = 51

// On macOS fsync only hands data to the drive, whose cache a power cut empties. F_FULLFSYNC waits for the medium.
// Bun has no call for it. Linux's fsync already waits, and so does what Windows has.
const library =
  process.platform === "darwin"
    ? dlopen("libSystem.B.dylib", { fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } })
    : undefined

export const SyncHandle = async (handle: FileHandle) => {
  // Some network and USB file systems refuse the stronger call.
  if (library?.symbols.fcntl(handle.fd, fullSyncCommand) !== 0) await handle.sync()
}

/**
 * Makes the names in a folder durable. Windows wants the folder opened for writing, which macOS refuses. It promises
 * nothing for folders though, and a share or a folder like `C:\` may refuse, so there a refusal is no failure: the
 * content of each file is durable by itself.
 */
export const SyncFolder = async (path: string) => {
  try {
    const handle = await fs.open(path, isWindows ? "r+" : "r")
    try {
      await SyncHandle(handle)
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (!isWindows) throw error
  }
}

/**
 * Writes every byte. One write call may take only a part. `start` is where to begin in the file, otherwise where the
 * handle stands.
 */
export const WriteWhole = async (handle: FileHandle, byte: Uint8Array, start?: number) => {
  for (let offset = 0; offset < byte.length;) {
    const at = start === undefined ? null : start + offset
    offset += (await handle.write(byte, offset, byte.length - offset, at)).bytesWritten
  }
}

export const TemporaryIn = (folder: string) => join(folder, `${PartialPrefix}${randomBytes(8).toString("hex")}`)
export const IsTemporary = (name: string) => name.startsWith(PartialPrefix)

export const CodeOf = (error: unknown): string =>
  error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "UNKNOWN"

/** For files that not even the user may write. On Windows it sets the mark "read-only". */
export const LockedMode = 0o400

/** Waits between tries, in milliseconds. Together a little more than a second. */
const SharedWait = [10, 20, 50, 100, 200, 300, 500] as const
/** What Windows says while another program, often a virus scanner, has the file open. It does not tell it from a denial. */
const shared: ReadonlySet<string> = new Set(isWindows ? ["EPERM", "EBUSY", "EACCES"] : [])

/**
 * Does something with a name, and on Windows tries again for a moment while another program may have the file open.
 * Elsewhere an open file is in nobody's way. It waits by the real clock, so a test with a clock of its own cannot hang.
 */
export const WhileShared = async <A>(work: () => Promise<A>): Promise<A> => {
  for (const wait of shared.size > 0 ? SharedWait : []) {
    try {
      return await work()
    } catch (error) {
      if (!shared.has(CodeOf(error))) throw error
    }
    await new Promise((resume) => setTimeout(resume, wait))
  }
  return await work()
}

/**
 * Gives a finished file the name of another one, which goes. `check` runs right before each try and stops it by
 * throwing, since the file may have changed while the last try waited. `mark` is for a system that replaces no read-only
 * file. Elsewhere the folder alone decides.
 */
export const PlaceOverFrom =
  (mark?: LockMark) =>
  async (temporary: string, path: string, check: () => Promise<unknown> = async () => {}) => {
    const place = () =>
      WhileShared(async () => {
        await check()
        await fs.rename(temporary, path)
      })
    const old = mark ? await fs.lstat(path).catch(() => undefined) : undefined
    if (!mark || !old?.isFile() || (old.mode & 0o200) !== 0) return await place()
    await check()
    const id = await mark.take(path)
    try {
      await place()
    } catch (error) {
      if (id !== undefined) await mark.restore(path, id).catch(() => undefined)
      throw error
    }
  }
export const PlaceOver = PlaceOverFrom(isWindows ? WindowsMark : undefined)

// The last one is how Windows says it of a disk without them.
const linkUnsupported = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK", "EISDIR"])

/** Claims the name first, which keeps the rename from replacing a file. */
const placeByRename = async (from: string, path: string) => {
  await (await fs.open(path, "wx", 0o600)).close()
  try {
    await WhileShared(() => fs.rename(from, path))
  } catch (failed) {
    await fs.rm(path, { force: true })
    throw failed
  }
}

/** Moves a finished file into place, and fails with EEXIST rather than replace anything. */
export const PlaceNew = async (temporary: string, path: string) => {
  try {
    await fs.link(temporary, path)
  } catch (error) {
    if (!linkUnsupported.has(CodeOf(error))) throw error
    // exFAT and some shares have no hard links.
    return await placeByRename(temporary, path)
  }
  await WhileShared(() => fs.unlink(temporary))
}

/** Moves a folder to a name that was free a moment ago. */
export const PlaceFolder = async (from: string, path: string) => {
  // A rename replaces an empty folder, and only this one can be there: making it fails when the name is taken.
  // Windows never replaces a folder, not even that one, so there the rename itself keeps what is there.
  if (!isWindows) await fs.mkdir(path)
  await WhileShared(() => fs.rename(from, path))
}

/** Moves a symlink itself to a name that was free a moment ago. */
export const PlaceLink = async (from: string, path: string) => {
  // On Windows a link to a folder is a folder too, and cannot take the place of the file that claims the name.
  await (isWindows ? WhileShared(() => fs.rename(from, path)) : placeByRename(from, path))
}
