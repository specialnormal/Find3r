import { createHash, randomBytes } from "node:crypto"
import type { BigIntStats } from "node:fs"
import fs, { constants, type FileHandle } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

import { Effect, Exit, Layer, Option, Stream } from "effect"

import { HostName } from "@/shared/config/host.config"
import { IsBelow, IsRooted, NameBelow } from "@/shared/dto/path.dto"

import {
  DiskError,
  DiskReason,
  type DiskFile,
  type DiskMoveInput,
  type DiskRangePart,
  type DiskSaveInput,
  type DiskShare
} from "../entity/disk.entity"
import { CollideName, FitName, IsPlainName } from "./disk-name.adapter"
import { Disk } from "./disk.adapter"
import {
  CodeOf,
  LockedMode,
  PlaceLink,
  PlaceFolder,
  PlaceNew,
  PlaceOver,
  SyncFolder,
  SyncHandle,
  TemporaryIn,
  WhileShared,
  WriteWhole
} from "./durable.bun.adapter"
import { HostBun } from "./host.bun.adapter"
import { Privacy, PrivacyKind, type PrivacyError, type PrivacyInterface } from "./privacy.adapter"
import { PrivacyBunLayer } from "./privacy.bun.adapter"

const ReadChunkSize = 16 * 1024 * 1024
const WriteBufferSize = 2 * 1024 * 1024

const reasonOf = {
  ENOENT: DiskReason.NOT_FOUND,
  ENOTDIR: DiskReason.NOT_FOUND,
  EEXIST: DiskReason.EXISTS,
  EISDIR: DiskReason.EXISTS,
  ENOTEMPTY: DiskReason.EXISTS,
  ELOOP: DiskReason.UNSAFE,
  ENAMETOOLONG: DiskReason.UNSAFE,
  EILSEQ: DiskReason.UNSAFE,
  EACCES: DiskReason.DENIED,
  EPERM: DiskReason.DENIED,
  EROFS: DiskReason.DENIED,
  /** Another program has it open, which stops nobody but on Windows. */
  EBUSY: DiskReason.DENIED,
  ENOSPC: DiskReason.FULL,
  EDQUOT: DiskReason.FULL
} as const
const isKnown = (code: string): code is keyof typeof reasonOf => code in reasonOf

const failure = (reason: DiskReason, path: string, detail: string) => new DiskError({ reason, path, detail })
const unsafe = (path: string) => failure(DiskReason.UNSAFE, path, "The path leaves the chosen folder.")
const changed = (path: string) => failure(DiskReason.CHANGED, path, "The file changed while it was read.")

const ofCode = (path: string, code: string) => failure(isKnown(code) ? reasonOf[code] : DiskReason.IO, path, code)
const attempt = <A>(path: string, work: () => Promise<A>) =>
  Effect.tryPromise({
    try: work,
    catch: (error) => (error instanceof DiskError ? error : ofCode(path, CodeOf(error)))
  })
const guarded = <A>(work: Effect.Effect<A, PrivacyError>) =>
  Effect.mapError(work, ({ code, path }) => ofCode(path, code))

const stat = (path: string) => fs.lstat(path, { bigint: true })
const epochOf = (found: BigIntStats) => Number(found.mtimeMs)
const describe = (path: string, name: string, found: BigIntStats): DiskFile => ({
  path,
  name,
  folder: found.isDirectory(),
  size: found.isDirectory() ? 0 : Number(found.size),
  modifiedEpoch: epochOf(found)
})

const orAbsent = async <A>(work: Promise<A>): Promise<A | undefined> => {
  try {
    return await work
  } catch (error) {
    if (CodeOf(error) === "ENOENT" || CodeOf(error) === "ENOTDIR") return undefined
    throw error
  }
}

const partOf = (directory: string, name: string) =>
  IsRooted(directory, HostBun) && IsPlainName(name, HostBun)
    ? Effect.succeed(name.split("/"))
    : Effect.fail(unsafe(join(directory, name)))

/** A folder's entries in name order, without anything that is neither a file nor a folder. */
const childOf = async (path: string) =>
  (await fs.readdir(path, { withFileTypes: true }))
    .filter((item) => item.isFile() || item.isDirectory())
    .map((item) => join(path, item.name))
    .sort((left, right) => (left < right ? -1 : 1))

const child = (path: string) =>
  attempt(path, async () => {
    if (!IsRooted(path, HostBun) || !(await stat(path)).isDirectory()) throw unsafe(path)
    const file: DiskFile[] = []
    for (const name of (await fs.readdir(path)).sort()) {
      const found = await orAbsent(stat(join(path, name)))
      if (found) file.push(describe(join(path, name), name, found))
    }
    return file
  })

const walk = (path: string) =>
  Stream.suspend(() => {
    if (!IsRooted(path, HostBun)) return Stream.fail(unsafe(path))
    const root = resolve(path)
    const name = (item: string) => NameBelow(dirname(root), item)
    return Stream.paginate([root], (pending: ReadonlyArray<string>) =>
      attempt(pending.at(-1) ?? root, async () => {
        const item = pending.at(-1)
        if (item === undefined) return [[], Option.none()] as const
        const rest = pending.slice(0, -1)
        // A child that is gone was deleted during the walk. The root must exist.
        const found = item === root ? await stat(item) : await orAbsent(stat(item))
        if (!found || (item !== root && !found.isDirectory() && !found.isFile()))
          return [[], Option.some(rest)] as const
        if (!found.isDirectory() && !found.isFile()) {
          throw failure(DiskReason.UNSAFE, item, "Only files and folders can be read.")
        }
        if (!found.isDirectory()) return [[describe(item, name(item), found)], Option.some(rest)] as const
        const child = await childOf(item)
        return [[describe(item, name(item), found)], Option.some([...rest, ...child.reverse()])] as const
      })
    )
  })

const isSame = (left: BigIntStats, right: BigIntStats) =>
  left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs

const openVerified = (file: DiskFile) =>
  Effect.gen(function* () {
    const { path } = file
    // Without following a link, and without waiting for a writer should the name now be a pipe. Windows has neither
    // flag, so there the look before and the comparison after opening tell a link.
    const flag = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    const named = yield* attempt(path, () => stat(path))
    if (named.isSymbolicLink()) return yield* unsafe(path)
    const handle = yield* Effect.acquireRelease(
      attempt(path, () => fs.open(path, flag)),
      (opened) => Effect.promise(() => opened.close())
    )
    const before = yield* attempt(path, () => handle.stat({ bigint: true }))
    if (
      !before.isFile() ||
      !isSame(before, named) ||
      Number(before.size) !== file.size ||
      epochOf(before) !== file.modifiedEpoch
    ) {
      return yield* changed(path)
    }
    return { handle, before }
  })

/** The open file and the name must both still be what was planned. */
const verifyOpen = (path: string, handle: FileHandle, before: BigIntStats) =>
  attempt(path, async () => {
    const [open, named] = [await handle.stat({ bigint: true }), await orAbsent(stat(path))]
    if (!named || !isSame(before, open) || !isSame(before, named)) throw changed(path)
  })

const readIntoBuffer = async (path: string, handle: FileHandle, buffer: Uint8Array, length: number, offset: number) => {
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled)
    if (bytesRead === 0) throw changed(path)
    filled += bytesRead
  }
}

const read = (file: DiskFile, range: { readonly start: number; readonly end: number }, into?: Uint8Array) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { path } = file
      const { before, handle } = yield* openVerified(file)
      const end = Math.min(range.end + 1, file.size)
      const total = Math.max(0, end - range.start)
      const body =
        into !== undefined && total > 0 && into.length >= total
          ? Stream.fromEffect(
              attempt(path, async () => {
                await readIntoBuffer(path, handle, into, total, range.start)
                return into.subarray(0, total)
              })
            )
          : Stream.paginate(range.start, (offset) =>
              attempt(path, async () => {
                if (offset >= end) return [[], Option.none<number>()] as const
                const wanted = Math.min(ReadChunkSize, end - offset)
                const buffer = new Uint8Array(wanted)
                await readIntoBuffer(path, handle, buffer, wanted, offset)
                return [[buffer], Option.some(offset + wanted)] as const
              })
            )
      return Stream.concat(body, Stream.fromEffectDrain(verifyOpen(path, handle, before)))
    })
  )

/** Tells Windows that a file came from elsewhere, so that it asks before it runs it and Office opens it for reading. */
const markForeign = async (path: string) => {
  if (HostBun !== HostName.WINDOWS) return
  const handle = await fs.open(`${path}:Zone.Identifier`, "w")
  try {
    await WriteWhole(handle, new TextEncoder().encode("[ZoneTransfer]\r\nZoneId=3\r\n"))
    await SyncHandle(handle)
  } finally {
    await handle.close()
  }
}

const digest = (file: DiskFile) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { before, handle } = yield* openVerified(file)
      const hash = createHash("sha256")
      if (file.size > 0) {
        const buffer = new Uint8Array(Math.min(WriteBufferSize, file.size))
        yield* attempt(file.path, async () => {
          for (let offset = 0; offset < file.size;) {
            const wanted = Math.min(buffer.length, file.size - offset)
            await readIntoBuffer(file.path, handle, buffer, wanted, offset)
            hash.update(wanted === buffer.length ? buffer : buffer.subarray(0, wanted))
            offset += wanted
          }
        })
      }
      yield* verifyOpen(file.path, handle, before)
      return hash.digest("hex")
    })
  )

const remove = (file: DiskFile) =>
  attempt(file.path, async () => {
    const found = await orAbsent(stat(file.path))
    if (!found) return
    if (file.folder) await WhileShared(() => fs.rmdir(file.path))
    else {
      if (!found.isFile() || Number(found.size) !== file.size || epochOf(found) !== file.modifiedEpoch) {
        throw changed(file.path)
      }
      await WhileShared(() => fs.unlink(file.path))
    }
    await SyncFolder(dirname(file.path))
  }).pipe(Effect.uninterruptible)

const free = (path: string) =>
  attempt(path, async () => {
    const { bavail, bsize } = await fs.statfs(path)
    return bavail * bsize
  })

const make = (privacy: PrivacyInterface) => {
  /**
   * Follows folder names below `directory` one at a time, so that no symlink can lead outside it, and returns the
   * real path. Missing folders are created, or reported as undefined. Of private ones, no link is followed at all.
   */
  const enter = Effect.fnUntraced(function* (
    directory: string,
    part: ReadonlyArray<string>,
    create: boolean,
    { private: closed = false }: DiskShare = {}
  ) {
    const root = yield* attempt(directory, () => fs.realpath(directory))
    let folder = root
    for (const name of part) {
      const next = join(folder, name)
      if (create && !(yield* attempt(next, () => orAbsent(stat(next))))) {
        const made = closed
          ? guarded(privacy.create(next, PrivacyKind.FOLDER))
          : Effect.asVoid(attempt(next, () => fs.mkdir(next)))
        // Two items of one job may create the same folder at once.
        yield* Effect.catchIf(
          made,
          ({ reason }) => reason === DiskReason.EXISTS,
          () => Effect.void
        )
        yield* attempt(folder, () => SyncFolder(folder))
      }
      const real = yield* attempt(next, () => orAbsent(fs.realpath(next)))
      // While creating, only a link to nowhere is still absent.
      if (real === undefined) return create ? yield* unsafe(next) : undefined
      if (!IsBelow(real, root)) return yield* unsafe(next)
      if (create && !(yield* attempt(real, () => stat(real))).isDirectory()) {
        return yield* failure(DiskReason.EXISTS, next, "A file has the name of a folder.")
      }
      if (closed) {
        if (!(yield* attempt(next, () => stat(next))).isDirectory()) return yield* unsafe(next)
        if (!(yield* guarded(privacy.isClosed(next)))) yield* guarded(privacy.close(next, PrivacyKind.FOLDER))
      }
      folder = real
    }
    return folder
  })
  /** Like `enter` for the folder of a name, which is there afterwards. */
  const makeParent = Effect.fnUntraced(function* (directory: string, name: string, share?: DiskShare) {
    const part = yield* partOf(directory, name)
    const folder = yield* enter(directory, part.slice(0, -1), true, share)
    return folder ?? (yield* unsafe(join(directory, name)))
  })

  const exist = Effect.fnUntraced(function* (directory: string, name: ReadonlyArray<string>) {
    const file: DiskFile[] = []
    for (const value of name) {
      const folder = yield* enter(directory, (yield* partOf(directory, value)).slice(0, -1), false)
      if (folder === undefined) continue
      const path = join(folder, basename(value))
      const found = yield* attempt(path, () => orAbsent(stat(path)))
      if (!found) continue
      // The disk may know the file under another spelling, and that one is worth showing.
      const spelling = found.isSymbolicLink() ? path : yield* attempt(path, () => fs.realpath(path))
      file.push(describe(join(directory, dirname(value), basename(spelling)), value, found))
    }
    return file
  })

  const saveWith = <E, R>(
    input: DiskSaveInput,
    fill: (handle: FileHandle, count: (size: number) => DiskError) => Effect.Effect<void, DiskError | E, R>
  ) => {
    const target = join(input.directory, input.name)
    const exists = () => failure(DiskReason.EXISTS, target, "Something with this name exists.")
    const count = (size: number) =>
      failure(DiskReason.BYTE_COUNT, target, `Expected ${input.size} bytes and received ${size}.`)

    /** Whether the file at `path` is the one that may be replaced. Anything else there is not ours to touch. */
    const mayReplace = async (path: string) => {
      const found = await orAbsent(stat(path))
      if (!found) return false
      const { replace } = input
      const agreed =
        replace && found.isFile() && Number(found.size) === replace.size && epochOf(found) === replace.modifiedEpoch
      if (!agreed) throw exists()
      return true
    }
    const discard = (temporary: string) => Effect.ignore(attempt(temporary, () => fs.rm(temporary, { force: true })))

    const open = Effect.gen(function* () {
      const folder = yield* makeParent(input.directory, input.name, input)
      const path = join(folder, basename(input.name))
      // Only saves a pointless transfer. The look before the rename and `PlaceNew` are what count.
      yield* attempt(target, () => mayReplace(path))
      const temporary = TemporaryIn(folder)
      if (!input.private) {
        return { folder, path, temporary, handle: yield* attempt(target, () => fs.open(temporary, "wx")) }
      }
      // Closed while it is still empty.
      yield* guarded(privacy.create(temporary, PrivacyKind.FILE))
      const handle = yield* Effect.onError(
        attempt(target, () => fs.open(temporary, "r+")),
        () => discard(temporary)
      )
      return { folder, path, temporary, handle }
    })

    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { folder, handle, path, temporary } = yield* open
        const place = attempt(target, async () => {
          // Before the time is read, which it moves.
          if (input.foreign) await markForeign(temporary)
          // The download may have taken an hour, and the user may have edited the file meanwhile.
          await ((await mayReplace(path))
            ? PlaceOver(temporary, path, () => mayReplace(path))
            : PlaceNew(temporary, path))
          await SyncFolder(folder)
          return describe(target, input.name, await stat(path))
        })
        return yield* restore(fill(handle, count)).pipe(
          Effect.ensuring(Effect.promise(() => handle.close())),
          Effect.andThen(place),
          Effect.onError(() => discard(temporary))
        )
      })
    )
  }

  const save = <E, R>(input: DiskSaveInput, body: Stream.Stream<Uint8Array, E, R>) => {
    const target = join(input.directory, input.name)
    return saveWith(
      input,
      Effect.fnUntraced(function* (handle: FileHandle, count: (size: number) => DiskError) {
        let size = 0
        let buffered = 0
        let scratch: Uint8Array | undefined
        const flush = () => {
          if (buffered === 0 || scratch === undefined) return Effect.void
          const view = scratch.subarray(0, buffered)
          buffered = 0
          return attempt(target, () => WriteWhole(handle, view))
        }
        yield* Stream.runForEach(body, (chunk) => {
          if (chunk.length === 0) return Effect.void
          size += chunk.length
          if (size > input.size) return Effect.fail(count(size))
          if (buffered === 0 && chunk.length >= WriteBufferSize) {
            return attempt(target, () => WriteWhole(handle, chunk))
          }
          if (scratch === undefined) scratch = new Uint8Array(Math.min(WriteBufferSize, input.size))
          if (buffered + chunk.length <= scratch.length) {
            scratch.set(chunk, buffered)
            buffered += chunk.length
            return Effect.void
          }
          const pending = scratch.subarray(0, buffered)
          buffered = 0
          if (chunk.length >= scratch.length) {
            return attempt(target, async () => {
              await WriteWhole(handle, pending)
              await WriteWhole(handle, chunk)
            })
          }
          const targetScratch = scratch
          return attempt(target, async () => {
            await WriteWhole(handle, pending)
            targetScratch.set(chunk, 0)
            buffered = chunk.length
          })
        })
        if (size !== input.size) return yield* count(size)
        yield* flush()
        yield* attempt(target, () => SyncHandle(handle))
      })
    )
  }

  const saveRange = <E, R>(input: DiskSaveInput, range: ReadonlyArray<DiskRangePart<E, R>>, concurrency: number) => {
    const target = join(input.directory, input.name)
    return saveWith(
      input,
      Effect.fnUntraced(function* (handle: FileHandle, count: (size: number) => DiskError) {
        let total = 0
        const pool: Uint8Array[] = []
        yield* Effect.forEach(
          range,
          (part) =>
            Effect.scoped(
              Effect.gen(function* () {
                const expected = part.end - part.start + 1
                const stream = yield* part.body
                let written = 0
                let pos = part.start
                let buffered = 0
                let scratch: Uint8Array | undefined
                yield* Effect.gen(function* () {
                  yield* Stream.runForEach(stream, (chunk) => {
                    if (chunk.length === 0) return Effect.void
                    written += chunk.length
                    if (written > expected) return Effect.fail(count(total + written))
                    if (buffered === 0 && chunk.length >= WriteBufferSize) {
                      const writeAt = pos
                      pos += chunk.length
                      return attempt(target, () => WriteWhole(handle, chunk, writeAt))
                    }
                    if (scratch === undefined) {
                      const wanted = Math.min(WriteBufferSize, expected)
                      scratch =
                        wanted === WriteBufferSize ? (pool.pop() ?? new Uint8Array(wanted)) : new Uint8Array(wanted)
                    }
                    if (buffered + chunk.length <= scratch.length) {
                      scratch.set(chunk, buffered)
                      buffered += chunk.length
                      return Effect.void
                    }
                    const writeAt = pos
                    const pending = scratch.subarray(0, buffered)
                    pos += buffered
                    buffered = 0
                    if (chunk.length >= scratch.length) {
                      const chunkAt = pos
                      pos += chunk.length
                      return attempt(target, async () => {
                        await WriteWhole(handle, pending, writeAt)
                        await WriteWhole(handle, chunk, chunkAt)
                      })
                    }
                    const targetScratch = scratch
                    return attempt(target, async () => {
                      await WriteWhole(handle, pending, writeAt)
                      targetScratch.set(chunk, 0)
                      buffered = chunk.length
                    })
                  })
                  if (written !== expected) return yield* count(total + written)
                  if (buffered > 0 && scratch !== undefined) {
                    const writeAt = pos
                    const pending = scratch.subarray(0, buffered)
                    yield* attempt(target, () => WriteWhole(handle, pending, writeAt))
                  }
                  total += written
                }).pipe(
                  Effect.onExit((exit) =>
                    Effect.sync(() => {
                      if (
                        Exit.isSuccess(exit) &&
                        scratch !== undefined &&
                        scratch.length === WriteBufferSize &&
                        pool.length < concurrency
                      ) {
                        pool.push(scratch)
                      }
                      scratch = undefined
                    })
                  )
                )
              })
            ),
          { concurrency, discard: true }
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              pool.length = 0
            })
          )
        )
        if (total !== input.size) return yield* count(total)
        yield* attempt(target, () => SyncHandle(handle))
      })
    )
  }

  const makeFolder = Effect.fnUntraced(function* (directory: string, name: string, share?: DiskShare) {
    yield* enter(directory, yield* partOf(directory, name), true, share)
  })

  const move = (file: DiskFile, { directory, locked, name }: DiskMoveInput) =>
    Effect.gen(function* () {
      const { path } = file
      const found = yield* attempt(path, () => stat(path))
      const parent = yield* makeParent(directory, name)
      const target = join(parent, basename(name))
      if (yield* attempt(target, () => orAbsent(stat(target)))) {
        return yield* failure(DiskReason.EXISTS, target, "Something with this name exists.")
      }
      // Neither its rights nor another name may be given to what a symlink leads to.
      const kind = found.isDirectory() ? PrivacyKind.FOLDER : PrivacyKind.FILE
      if (!found.isSymbolicLink()) yield* guarded(privacy.close(path, kind))
      yield* attempt(path, async () => {
        if (found.isDirectory()) await PlaceFolder(path, target)
        else if (found.isSymbolicLink()) await PlaceLink(path, target)
        else {
          if (locked) await fs.chmod(path, LockedMode)
          await PlaceNew(path, target)
          // Windows takes the mark off to delete the old name, and both names are one file.
          if (locked && HostBun === HostName.WINDOWS) await fs.chmod(target, LockedMode)
        }
        await SyncFolder(parent)
        await SyncFolder(dirname(path))
      })
    }).pipe(Effect.uninterruptible)

  const temporary = Effect.acquireRelease(
    Effect.gen(function* () {
      const folder = yield* attempt(tmpdir(), () => fs.realpath(tmpdir()))
      const path = join(folder, `find3r-${randomBytes(8).toString("hex")}`)
      yield* guarded(privacy.create(path, PrivacyKind.FOLDER))
      return path
    }),
    (path) => Effect.ignore(attempt(path, () => fs.rm(path, { recursive: true, force: true })))
  )

  return Disk.of({
    walk,
    child,
    read,
    exist,
    fit: (name) => FitName(name, HostBun),
    collide: (name) => CollideName(name, HostBun),
    save,
    saveRange,
    makeFolder,
    digest,
    move,
    remove,
    free,
    temporary
  })
}

/** `Privacy` decides how private files are kept to the user. An entrypoint takes `DiskBunLayer`. */
export const DiskLayer = Layer.effect(Disk, Effect.map(Privacy, make))

/** The user's own files. Nothing here follows a symlink out of a folder the user chose. */
export const DiskBunLayer = DiskLayer.pipe(Layer.provide(PrivacyBunLayer))
