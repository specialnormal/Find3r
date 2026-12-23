import { Database, SQLiteError } from "bun:sqlite"
import fs from "node:fs/promises"
import { dirname, join, resolve } from "node:path"

import { Effect, Layer, Option } from "effect"

import { DataFolder, DataPath } from "@/shared/config/app.config"

import { IsPlainName } from "./disk-name.adapter"
import {
  CodeOf,
  IsTemporary,
  PlaceNew,
  PrivateMode,
  SyncFolder,
  SyncHandle,
  TemporaryIn,
  WriteWhole
} from "./durable.bun.adapter"
import { File, FileError, FileReason } from "./file.adapter"
import { HostBun } from "./host.bun.adapter"

const encoder = new TextEncoder()

const reasonOf = (error: unknown, otherwise: FileError["reason"]) =>
  CodeOf(error) === "EEXIST" ? FileReason.EXISTS : otherwise

/** Error codes only. System messages quote the absolute path. */
const failure = (reason: FileError["reason"], name: string, error: unknown) =>
  new FileError({ reason: reasonOf(error, reason), name, detail: `Cannot ${reason} ${name}: ${CodeOf(error)}` })

/** Creates missing folders and makes their entries durable, from the first new one down. */
const ensureFolder = async (folder: string) => {
  const first = await fs.mkdir(folder, { recursive: true, mode: PrivateMode.FOLDER })
  if (first === undefined) return
  const top = dirname(first)
  for (let path = dirname(folder); ; path = dirname(path)) {
    await SyncFolder(path)
    if (path === top) return
  }
}

/** Leaves the whole content under a temporary name, then hands it to `place`. */
const store = async (path: string, content: string, place: (temporary: string) => Promise<void>) => {
  const folder = dirname(path)
  await ensureFolder(folder)
  const temporary = TemporaryIn(folder)
  try {
    const handle = await fs.open(temporary, "wx", PrivateMode.FILE)
    try {
      await WriteWhole(handle, encoder.encode(content))
      await SyncHandle(handle)
    } finally {
      await handle.close()
    }
    await place(temporary)
  } catch (error) {
    await fs.rm(temporary, { force: true })
    throw error
  }
  await SyncFolder(folder)
}

const append = async (path: string, content: string) => {
  const folder = dirname(path)
  await ensureFolder(folder)
  const handle = await fs.open(path, "a", PrivateMode.FILE)
  let fresh: boolean
  try {
    fresh = (await handle.stat()).size === 0
    await WriteWhole(handle, encoder.encode(content))
    await SyncHandle(handle)
  } finally {
    await handle.close()
  }
  if (fresh) await SyncFolder(folder)
}

const read = async (path: string) => {
  try {
    return Option.some(await fs.readFile(path, "utf8"))
  } catch (error) {
    if (CodeOf(error) === "ENOENT") return Option.none<string>()
    throw error
  }
}

const modified = async (path: string) => {
  try {
    return Option.some(Math.trunc((await fs.stat(path)).mtimeMs))
  } catch (error) {
    if (CodeOf(error) === "ENOENT") return Option.none<number>()
    throw error
  }
}

const list = async (path: string) => {
  try {
    const entry = await fs.readdir(path, { withFileTypes: true })
    return entry.flatMap((item) => (item.isDirectory() || IsTemporary(item.name) ? [] : [item.name])).sort()
  } catch (error) {
    if (CodeOf(error) === "ENOENT") return []
    throw error
  }
}

const remove = async (path: string) => {
  try {
    await fs.unlink(path)
  } catch (error) {
    if (CodeOf(error) === "ENOENT") return
    throw error
  }
  await SyncFolder(dirname(path))
}

/**
 * Makes everything of ours private that somebody or something, such as a restored backup, has opened to others. The
 * data directory itself stays as the user made it. It shows our names only. Returns the names of what is still open.
 */
const close = async (directory: string) => {
  const folder: ReadonlySet<string> = new Set(Object.values(DataFolder))
  const left: DataPath[] = []
  for (const name of Object.values(DataPath)) {
    const path = join(directory, name)
    const found = await fs.lstat(path).catch(() => undefined)
    if (!found || !(folder.has(name) ? found.isDirectory() : found.isFile()) || (found.mode & 0o077) === 0) continue
    // Whoever may use the directory without owning it can only leave that to its owner.
    await fs.chmod(path, folder.has(name) ? PrivateMode.FOLDER : PrivateMode.FILE).catch(() => left.push(name))
  }
  return left
}

/**
 * Refusing to start would lock out everybody whose key was restored by another user, so they are told how to repair it.
 * The path is for the log of the machine alone.
 */
const warnOfKey = (directory: string) => {
  const path = `'${join(directory, DataPath.MASTER_KEY).replaceAll("'", String.raw`'\''`)}'`
  const repair = `chown ${process.getuid?.() ?? "<user>"} ${path} && chmod 600 ${path}`
  return Effect.logWarning(
    `The master key is open to other users or groups, and Find3r could not close it, usually because another user owns the file. Run this as an administrator: ${repair}`
  )
}

/** Directories this process holds. SQLite's lock does not exclude a second holder within one process everywhere. */
const held = new Set<string>()

/**
 * The kernel drops the lock with the process, however it ends, so there is no stale lock to judge. A file with a
 * process id could not tell a dead holder from a new process with the same id, and in a container every id is 1.
 * SQLite is used only for its portable lock call. The file stays empty.
 */
const acquire = async (directory: string) => {
  await ensureFolder(directory)
  const real = await fs.realpath(directory)
  if (held.has(real)) return undefined
  held.add(real)
  let database: Database | undefined
  try {
    const path = join(real, DataPath.LOCK)
    await (await fs.open(path, "a", PrivateMode.FILE)).close()
    const left = await close(real)
    database = new Database(path)
    database.run("PRAGMA busy_timeout = 0")
    database.run("PRAGMA journal_mode = MEMORY")
    database.run("BEGIN EXCLUSIVE")
    // Only the holder may do this: elsewhere a temporary file can be a write in progress.
    const place = [DataPath.REMOTE, DataPath.JOB, DataPath.GIFT].map((name) => join(real, name))
    for (const folder of [real, ...place]) await sweep(folder)
    return { real, database, keyIsOpen: left.includes(DataPath.MASTER_KEY) }
  } catch (error) {
    database?.close()
    held.delete(real)
    if (error instanceof SQLiteError && /^SQLITE_(?:BUSY|LOCKED)/.test(error.code ?? "")) return undefined
    throw error
  }
}

/** Removes what a killed process left. Such files can hold a master key or sealed credentials. */
const sweep = async (folder: string) => {
  const name = await fs.readdir(folder).catch(() => [])
  for (const value of name.filter(IsTemporary)) await fs.rm(join(folder, value), { force: true })
}

const locked = () =>
  new FileError({ reason: FileReason.LOCKED, name: "", detail: "Another Find3r process uses this data directory." })

export const FileBunFrom = (directory: string) =>
  Layer.sync(File, () => {
    const root = resolve(directory)
    /** Runs to the end once started, so an interrupted fiber never leaves a half-done write behind. */
    const at = <A>(name: string, reason: FileError["reason"], work: (path: string) => Promise<A>) =>
      Effect.suspend(() =>
        IsPlainName(name, HostBun)
          ? Effect.uninterruptible(
              Effect.tryPromise({ try: () => work(join(root, name)), catch: (error) => failure(reason, name, error) })
            )
          : Effect.fail(new FileError({ reason: FileReason.NAME, name, detail: "The name leaves the data directory." }))
      )

    return File.of({
      lock: Effect.acquireRelease(
        Effect.tryPromise({
          try: () => acquire(root),
          catch: (error) => failure(FileReason.WRITE, DataPath.LOCK, error)
        }).pipe(
          Effect.filterOrFail((lock) => lock !== undefined, locked),
          Effect.tap(({ keyIsOpen, real }) => (keyIsOpen ? warnOfKey(real) : Effect.void))
        ),
        ({ database, real }) =>
          Effect.sync(() => {
            database.close()
            held.delete(real)
          })
      ).pipe(Effect.asVoid),
      read: (name) => at(name, FileReason.READ, read),
      modified: (name) => at(name, FileReason.READ, modified),
      write: (name, content) =>
        at(name, FileReason.WRITE, (path) => store(path, content, (temporary) => fs.rename(temporary, path))),
      create: (name, content) =>
        at(name, FileReason.WRITE, (path) => store(path, content, (temporary) => PlaceNew(temporary, path))),
      append: (name, content) => at(name, FileReason.WRITE, (path) => append(path, content)),
      list: (folder) => at(folder, FileReason.READ, list),
      remove: (name) => at(name, FileReason.WRITE, remove)
    })
  })
