import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import { dirname, join, resolve } from "node:path"

import { Clock, Effect, Layer, Option } from "effect"

import { DataFolder, DataPath } from "@/shared/config/app.config"
import { HostName } from "@/shared/config/host.config"

import { IsPlainName } from "./disk-name.adapter"
import {
  CodeOf,
  IsTemporary,
  PlaceNew,
  PlaceOver,
  SyncFolder,
  SyncHandle,
  TemporaryIn,
  WhileShared,
  WriteWhole
} from "./durable.bun.adapter"
import { File, FileError, FileReason } from "./file.adapter"
import { HostBun } from "./host.bun.adapter"
import { Privacy, PrivacyCode, PrivacyKind, type PrivacyError, type PrivacyInterface } from "./privacy.adapter"
import { PrivacyBunLayer } from "./privacy.bun.adapter"

const encoder = new TextEncoder()

const reasonOf = (code: string, otherwise: FileError["reason"]) => (code === "EEXIST" ? FileReason.EXISTS : otherwise)

/** Error codes only. System messages quote the absolute path. */
const failure = (reason: FileError["reason"], name: string, code: string) =>
  new FileError({ reason: reasonOf(code, reason), name, detail: `Cannot ${reason} ${name}: ${code}` })

/** Why Find3r does not read a file with a secret, although it could. */
const refusal: Readonly<Record<string, string>> = {
  [PrivacyCode.OPEN]: "is open to other users or groups, so Find3r does not use it. The log says how to close it.",
  [PrivacyCode.LINK]: "only leads to another file, so Find3r does not use it. Put the file itself there."
}

/** Fails with the code of the system. */
const step = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: CodeOf })
const coded = <A>(work: Effect.Effect<A, PrivacyError>) => Effect.mapError(work, ({ code }) => code)
const orThere = (work: Effect.Effect<void, string>) =>
  Effect.catchIf(
    work,
    (code) => code === PrivacyCode.EXISTS,
    () => Effect.void
  )

const isThere = async (path: string) => {
  try {
    await fs.stat(path)
    return true
  } catch (error) {
    if (CodeOf(error) === "ENOENT") return false
    throw error
  }
}

/** Writes into a file that is there and still empty. */
const fill = async (path: string, content: string) => {
  const handle = await fs.open(path, "r+")
  try {
    await WriteWhole(handle, encoder.encode(content))
    await SyncHandle(handle)
  } finally {
    await handle.close()
  }
}

/** To add to a file. Whoever makes it here makes it private, which only Windows cannot do in the same step. */
const isWindows = HostBun === HostName.WINDOWS
const openEnd = (path: string) => (isWindows ? fs.open(path, "r+") : fs.open(path, "a", 0o600))

const addTo = async (path: string, content: string) => {
  const handle = await openEnd(path)
  try {
    const { size } = await handle.stat()
    const fresh = size === 0
    await WriteWhole(handle, encoder.encode(content), isWindows ? size : undefined)
    await SyncHandle(handle)
    return fresh
  } finally {
    await handle.close()
  }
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
    await WhileShared(() => fs.unlink(path))
  } catch (error) {
    if (CodeOf(error) === "ENOENT") return
    throw error
  }
  await SyncFolder(dirname(path))
}

/** Files this process has locked. SQLite's lock does not exclude a second holder within one process everywhere. */
const held = new Set<string>()

/** In milliseconds. */
const LockConfig = {
  /** For a holder that only looks whether somebody else wants the directory, and lets go at once. */
  BLINK: 50,
  LOOK: 25,
  /** For one that is about to end. An orderly end takes eight seconds at most (`stop.bun.adapter.ts`). */
  WAIT: 9_000
} as const

interface Lock {
  readonly path: string
  readonly database: Database
}
const drop = ({ database, path }: Lock) => {
  database.close()
  held.delete(path)
}

/** Removes what a killed process left. Such files can hold a master key or sealed credentials. */
const sweep = async (folder: string) => {
  const name = await fs.readdir(folder).catch(() => [])
  for (const value of name.filter(IsTemporary)) await fs.rm(join(folder, value), { force: true })
}

const locked = () =>
  new FileError({ reason: FileReason.LOCKED, name: "", detail: "Another Find3r process uses this data directory." })

const makeStep = (privacy: PrivacyInterface, wait: number) => {
  const create = (path: string, kind: PrivacyKind) => coded(privacy.create(path, kind))

  /** Creates missing folders and makes their entries durable, from the first new one down. */
  const ensureFolder = Effect.fnUntraced(function* (folder: string) {
    const missing: string[] = []
    // The top is its own parent. On Windows it may be a drive that is not there.
    for (let path = folder; !(yield* step(() => isThere(path))); path = dirname(path)) {
      missing.push(path)
      if (path === dirname(path)) break
    }
    for (const path of missing.reverse()) {
      yield* orThere(create(path, PrivacyKind.FOLDER))
      yield* step(() => SyncFolder(dirname(path)))
    }
  })

  /** Leaves the whole content under a temporary name, then hands it to `place`. An empty new file needs none of that. */
  const store = Effect.fnUntraced(function* (
    path: string,
    content: string,
    place: (temporary: string) => Promise<void>,
    fresh = false
  ) {
    const folder = dirname(path)
    yield* ensureFolder(folder)
    if (fresh && content === "") {
      // Nothing to write or flush in the file itself, and the name is made exclusively and then made durable.
      yield* create(path, PrivacyKind.FILE)
      yield* step(() => SyncFolder(folder))
      return
    }
    const temporary = TemporaryIn(folder)
    yield* create(temporary, PrivacyKind.FILE).pipe(
      Effect.andThen(step(() => fill(temporary, content))),
      Effect.andThen(step(() => place(temporary))),
      Effect.onError(() => Effect.ignore(step(() => fs.rm(temporary, { force: true }))))
    )
    yield* step(() => SyncFolder(folder))
  })

  const append = Effect.fnUntraced(function* (path: string, content: string) {
    const folder = dirname(path)
    yield* ensureFolder(folder)
    const add = step(() => addTo(path, content))
    const fresh = yield* Effect.catchIf(
      add,
      (code) => code === PrivacyCode.ABSENT,
      () => Effect.andThen(orThere(create(path, PrivacyKind.FILE)), add)
    )
    if (fresh) yield* step(() => SyncFolder(folder))
  })

  /**
   * Makes everything of ours private that somebody or something, such as a restored backup, has opened to others. The
   * data directory itself stays as the user made it. It shows our names only. Returns the names of what is still open.
   */
  const close = Effect.fnUntraced(function* (directory: string) {
    const folder: ReadonlySet<string> = new Set(Object.values(DataFolder))
    const left: DataPath[] = []
    for (const name of Object.values(DataPath)) {
      const path = join(directory, name)
      const kind = folder.has(name) ? PrivacyKind.FOLDER : PrivacyKind.FILE
      const found = yield* Effect.promise(() => fs.lstat(path).catch(() => undefined))
      if (name === DataPath.MASTER_KEY && found?.isSymbolicLink()) {
        // Whoever made the link looks after what it leads to, but shall know when others can read that.
        const real = yield* Effect.promise(() => fs.realpath(path).catch(() => undefined))
        if (real && !(yield* Effect.orElseSucceed(privacy.isClosed(real), () => false))) left.push(name)
      }
      if (!found || !(kind === PrivacyKind.FOLDER ? found.isDirectory() : found.isFile())) continue
      if (yield* Effect.orElseSucceed(privacy.isClosed(path), () => false)) continue
      // Whoever may use the directory without owning it can only leave that to its owner.
      yield* Effect.catch(privacy.close(path, kind), () => Effect.sync(() => void left.push(name)))
    }
    return left
  })

  /**
   * The kernel drops a lock with the process, however it ends, so there is no stale lock to judge. A file with a
   * process id could not tell a dead holder from a new process with the same id, and in a container every id is 1.
   * SQLite is used only for its portable lock call. The file stays empty. None when somebody else holds it.
   */
  const claim = Effect.fnUntraced(function* (path: string) {
    // As long as SQLite waits for another process.
    yield* step(async () => {
      const until = performance.now() + LockConfig.BLINK
      while (held.has(path) && performance.now() < until) await Bun.sleep(5)
    })
    if (held.has(path)) return Option.none()
    held.add(path)
    let database: Database | undefined
    return yield* Effect.gen(function* () {
      const opened = yield* step(async () => {
        // SQLite would be content to read a file it may not write, and then its lock keeps nobody out.
        await (await fs.open(path, "a")).close()
        database = new Database(path)
        database.run(`PRAGMA busy_timeout = ${LockConfig.BLINK}`)
        database.run("PRAGMA journal_mode = MEMORY")
        database.run("BEGIN EXCLUSIVE")
        return database
      })
      return Option.some<Lock>({ path, database: opened })
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          database?.close()
          held.delete(path)
        })
      ),
      Effect.catchIf(
        (code) => /^SQLITE_(?:BUSY|LOCKED)/.test(code),
        () => Effect.succeedNone
      )
    )
  })

  /**
   * Two locks, always in this order. A Find3r at work holds both, so another fails at the first. One that is about to
   * end has given that up, and sees by it that the directory is wanted. Older versions take only the second.
   */
  const acquire = Effect.fnUntraced(function* (directory: string) {
    yield* ensureFolder(directory)
    const real = yield* step(() => fs.realpath(directory))
    for (const name of [DataPath.LIVE, DataPath.LOCK]) {
      if (!(yield* step(() => isThere(join(real, name))))) yield* orThere(create(join(real, name), PrivacyKind.FILE))
    }
    // First, for a lock file from a backup may be one that cannot be written.
    const left = yield* close(real)
    const live = yield* claim(join(real, DataPath.LIVE))
    if (Option.isNone(live)) return Option.none()
    return yield* Effect.gen(function* () {
      const until = (yield* Clock.currentTimeMillis) + wait
      let lock = yield* claim(join(real, DataPath.LOCK))
      while (Option.isNone(lock) && (yield* Clock.currentTimeMillis) < until) {
        yield* Effect.sleep(LockConfig.LOOK)
        lock = yield* claim(join(real, DataPath.LOCK))
      }
      if (Option.isNone(lock)) {
        drop(live.value)
        return Option.none()
      }
      const data = lock.value
      yield* step(async () => {
        // Only the holder may do this: elsewhere a temporary file can be a write in progress.
        const place = [DataPath.REMOTE, DataPath.JOB, DataPath.GIFT].map((name) => join(real, name))
        for (const folder of [real, ...place]) await sweep(folder)
      }).pipe(Effect.onError(() => Effect.sync(() => drop(data))))
      return Option.some({ real, live: live.value, data, keyIsOpen: left.includes(DataPath.MASTER_KEY) })
    }).pipe(Effect.onError(() => Effect.sync(() => drop(live.value))))
  })

  /** Ends when somebody else holds the lock at this path, or when that cannot be told. */
  const wanted = (path: string) =>
    Effect.sleep(LockConfig.LOOK).pipe(
      Effect.andThen(
        claim(path).pipe(
          Effect.tap(Option.match({ onNone: () => Effect.void, onSome: (lock) => Effect.sync(() => drop(lock)) })),
          // A look that is cut short could still take the lock, and nobody would let go of it.
          Effect.uninterruptible
        )
      ),
      Effect.repeat({ until: Option.isNone }),
      Effect.ignore
    )
  return { store, append, acquire, wanted }
}

/**
 * `privacy` decides how the files are kept to the user. `wait` is for a holder that is about to end, in milliseconds. An
 * entrypoint takes `FileBunFrom`.
 */
export const FileFrom = (directory: string, wait: number = LockConfig.WAIT) =>
  Layer.effect(
    File,
    Effect.map(Privacy, (privacy) => {
      const root = resolve(directory)
      const { acquire, append, store, wanted } = makeStep(privacy, wait)
      /** The first of the two locks, while this holder is not about to end. */
      let live: Lock | undefined
      let path: string | undefined
      const leave = Effect.sync(() => {
        if (live) drop(live)
        live = undefined
      })
      /** Runs to the end once started, so an interrupted fiber never leaves a half-done write behind. */
      const at = <A>(name: string, reason: FileError["reason"], work: (path: string) => Effect.Effect<A, string>) =>
        Effect.suspend(() =>
          IsPlainName(name, HostBun)
            ? Effect.uninterruptible(Effect.mapError(work(join(root, name)), (code) => failure(reason, name, code)))
            : Effect.fail(
                new FileError({ reason: FileReason.NAME, name, detail: "The name leaves the data directory." })
              )
        )
      /**
       * Refusing to start would lock out everybody whose key was restored by another user, so they are told how to
       * repair it. The path is for the log of the machine alone.
       */
      let warned = false
      const warnOfKey = (real: string) => {
        if (warned) return Effect.void
        warned = true
        return Effect.logWarning(
          `The master key is open to other users or groups, and Find3r could not close it, usually because another user owns the file. Run this as an administrator: ${privacy.repair(join(real, DataPath.MASTER_KEY))}`
        )
      }
      /** Never judges another file than the one it reads. */
      const readKey = coded(privacy.read(join(root, DataPath.MASTER_KEY))).pipe(
        Effect.asSome,
        Effect.catchIf(
          (code) => code === PrivacyCode.ABSENT,
          () => Effect.succeedNone
        ),
        Effect.tapError((code) => (code === PrivacyCode.OPEN ? Effect.suspend(() => warnOfKey(root)) : Effect.void)),
        Effect.mapError((code) => {
          const [name, why] = [DataPath.MASTER_KEY, refusal[code]]
          return why
            ? new FileError({ reason: FileReason.READ, name, detail: `${name} ${why}` })
            : failure(FileReason.READ, name, code)
        }),
        Effect.uninterruptible
      )

      return File.of({
        lock: Effect.acquireRelease(
          acquire(root).pipe(
            Effect.mapError((code) => failure(FileReason.WRITE, DataPath.LOCK, code)),
            Effect.flatMap(
              Option.match({ onNone: () => Effect.fail(locked()), onSome: (lock) => Effect.succeed(lock) })
            ),
            Effect.tap((lock) =>
              Effect.sync(() => {
                live = lock.live
                path = lock.live.path
              })
            ),
            Effect.tap(({ keyIsOpen, real }) => (keyIsOpen ? warnOfKey(real) : Effect.void))
          ),
          ({ data }) =>
            Effect.andThen(
              Effect.sync(() => drop(data)),
              leave
            )
        ).pipe(Effect.asVoid),
        leave,
        wanted: Effect.andThen(
          leave,
          Effect.suspend(() => (path === undefined ? Effect.never : wanted(path)))
        ),
        read: (name) =>
          name === DataPath.MASTER_KEY ? readKey : at(name, FileReason.READ, (path) => step(() => read(path))),
        modified: (name) => at(name, FileReason.READ, (path) => step(() => modified(path))),
        write: (name, content) =>
          at(name, FileReason.WRITE, (path) => store(path, content, (temporary) => PlaceOver(temporary, path))),
        create: (name, content) =>
          at(name, FileReason.WRITE, (path) => store(path, content, (temporary) => PlaceNew(temporary, path), true)),
        append: (name, content) => at(name, FileReason.WRITE, (path) => append(path, content)),
        list: (folder) => at(folder, FileReason.READ, (path) => step(() => list(path))),
        remove: (name) => at(name, FileReason.WRITE, (path) => step(() => remove(path)))
      })
    })
  )

export const FileBunFrom = (directory: string) => FileFrom(directory).pipe(Layer.provide(PrivacyBunLayer))
