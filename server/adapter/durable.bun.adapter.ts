import { dlopen, FFIType } from "bun:ffi"
import { randomBytes } from "node:crypto"
import fs, { type FileHandle } from "node:fs/promises"
import { join } from "node:path"

import { PartialPrefix } from "../entity/disk.entity"

/**
 * Promise-based steps shared by the private data directory and the user's disk. Adapters wrap them in Effects.
 * They use `fs.<name>` on the default import, so a check can stop the process between two steps.
 */

const fullSyncCommand = 51

// On macOS fsync only hands data to the drive, whose cache a power cut empties. F_FULLFSYNC waits for the medium.
// Bun has no call for it. Linux's fsync already waits.
const library =
  process.platform === "darwin"
    ? dlopen("libSystem.B.dylib", { fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } })
    : undefined

export const SyncHandle = async (handle: FileHandle) => {
  // Some network and USB file systems refuse the stronger call.
  if (library?.symbols.fcntl(handle.fd, fullSyncCommand) !== 0) await handle.sync()
}

export const SyncFolder = async (path: string) => {
  const handle = await fs.open(path, "r")
  try {
    await SyncHandle(handle)
  } finally {
    await handle.close()
  }
}

/** Writes every byte. One write call may take only a part. */
export const WriteWhole = async (handle: FileHandle, byte: Uint8Array) => {
  for (let offset = 0; offset < byte.length;) {
    offset += (await handle.write(byte, offset, byte.length - offset)).bytesWritten
  }
}

export const TemporaryIn = (folder: string) => join(folder, `${PartialPrefix}${randomBytes(8).toString("hex")}`)
export const IsTemporary = (name: string) => name.startsWith(PartialPrefix)

export const CodeOf = (error: unknown): string =>
  error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "UNKNOWN"

/** For folders and files that only the user may use. */
export const PrivateMode = { FOLDER: 0o700, FILE: 0o600, LOCKED: 0o400 } as const

const linkUnsupported = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"])

/** Claims the name first, which keeps the rename from replacing a file. */
export const PlaceByRename = async (from: string, path: string) => {
  await (await fs.open(path, "wx", PrivateMode.FILE)).close()
  try {
    await fs.rename(from, path)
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
    return await PlaceByRename(temporary, path)
  }
  await fs.unlink(temporary)
}
