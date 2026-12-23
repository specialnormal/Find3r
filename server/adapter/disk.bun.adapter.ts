import { createHash } from "node:crypto"
import type { BigIntStats } from "node:fs"
import fs, { constants, type FileHandle } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

import { Effect, Layer, Option, Stream } from "effect"

import { IsBelow, IsRooted, NameBelow } from "@/shared/dto/path.dto"

import {
  DiskError,
  DiskReason,
  type DiskFile,
  type DiskMoveInput,
  type DiskSaveInput,
  type DiskShare
} from "../entity/disk.entity"
import { CollideName, FitName, IsPlainName } from "./disk-name.adapter"
import { Disk } from "./disk.adapter"
import {
  CodeOf,
  PlaceByRename,
  PlaceNew,
  PrivateMode,
  SyncFolder,
  SyncHandle,
  TemporaryIn,
  WriteWhole
} from "./durable.bun.adapter"
import { HostBun } from "./host.bun.adapter"

const ChunkSize = 256 * 1024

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
  ENOSPC: DiskReason.FULL,
  EDQUOT: DiskReason.FULL
} as const
const isKnown = (code: string): code is keyof typeof reasonOf => code in reasonOf

const failure = (reason: DiskReason, path: string, detail: string) => new DiskError({ reason, path, detail })
const unsafe = (path: string) => failure(DiskReason.UNSAFE, path, "The path leaves the chosen folder.")
const changed = (path: string) => failure(DiskReason.CHANGED, path, "The file changed while it was read.")

const attempt = <A>(path: string, work: () => Promise<A>) =>
  Effect.tryPromise({
    try: work,
    catch: (error) => {
      if (error instanceof DiskError) return error
      const code = CodeOf(error)
      return failure(isKnown(code) ? reasonOf[code] : DiskReason.IO, path, code)
    }
  })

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

/**
 * Follows folder names below `directory` one at a time, so that no symlink can lead outside it, and returns the
 * real path. Missing folders are created, or reported as undefined. Of private ones, no link is followed at all.
 */
const enter = async (
  directory: string,
  part: ReadonlyArray<string>,
  create: boolean,
  { private: closed = false }: DiskShare = {}
) => {
  const root = await fs.realpath(directory)
  let folder = root
  for (const name of part) {
    const next = join(folder, name)
    if (create && !(await orAbsent(stat(next)))) {
      // Two items of one job may create the same folder at once.
      await fs.mkdir(next, closed ? PrivateMode.FOLDER : 0o777).catch((error: unknown) => {
        if (CodeOf(error) !== "EEXIST") throw error
      })
      await SyncFolder(folder)
    }
    const real = await orAbsent(fs.realpath(next))
    // While creating, only a link to nowhere is still absent.
    if (real === undefined && create) throw unsafe(next)
    if (real === undefined) return undefined
    if (!IsBelow(real, root)) throw unsafe(next)
    if (create && !(await stat(real)).isDirectory()) {
      throw failure(DiskReason.EXISTS, next, "A file has the name of a folder.")
    }
    if (closed) {
      const found = await stat(next)
      if (!found.isDirectory()) throw unsafe(next)
      if ((Number(found.mode) & 0o777) !== PrivateMode.FOLDER) await fs.chmod(next, PrivateMode.FOLDER)
    }
    folder = real
  }
  return folder
}

const partOf = (directory: string, name: string) => {
  if (!IsRooted(directory, HostBun) || !IsPlainName(name, HostBun)) throw unsafe(join(directory, name))
  return name.split("/")
}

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

const read = (file: DiskFile, range: { readonly start: number; readonly end: number }) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { path } = file
      // Without following a link, and without waiting for a writer should the name now be a pipe.
      const flag = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      const handle = yield* Effect.acquireRelease(
        attempt(path, () => fs.open(path, flag)),
        (opened) => Effect.promise(() => opened.close())
      )
      const before = yield* attempt(path, () => handle.stat({ bigint: true }))
      if (!before.isFile() || Number(before.size) !== file.size || epochOf(before) !== file.modifiedEpoch) {
        return yield* changed(path)
      }
      const end = Math.min(range.end + 1, file.size)
      const body = Stream.paginate(range.start, (offset) =>
        attempt(path, async () => {
          if (offset >= end) return [[], Option.none<number>()] as const
          const buffer = new Uint8Array(Math.min(ChunkSize, end - offset))
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
          if (bytesRead === 0) throw changed(path)
          return [[buffer.subarray(0, bytesRead)], Option.some(offset + bytesRead)] as const
        })
      )
      // The open file and the name must both still be what was planned.
      const check = attempt(path, async () => {
        const [open, named] = [await handle.stat({ bigint: true }), await orAbsent(stat(path))]
        if (!named || !isSame(before, open) || !isSame(before, named)) throw changed(path)
      })
      return Stream.concat(body, Stream.fromEffectDrain(check))
    })
  )

const exist = (directory: string, name: ReadonlyArray<string>) =>
  attempt(directory, async () => {
    const file: DiskFile[] = []
    for (const value of name) {
      const folder = await enter(directory, partOf(directory, value).slice(0, -1), false)
      if (folder === undefined) continue
      const path = join(folder, basename(value))
      const found = await orAbsent(stat(path))
      if (!found) continue
      // The disk may know the file under another spelling, and that one is worth showing.
      const spelling = found.isSymbolicLink() ? path : await fs.realpath(path)
      file.push(describe(join(directory, dirname(value), basename(spelling)), value, found))
    }
    return file
  })

const save = <E, R>(input: DiskSaveInput, body: Stream.Stream<Uint8Array, E, R>) => {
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

  const open = attempt(target, async () => {
    const folder = await enter(input.directory, partOf(input.directory, input.name).slice(0, -1), true, input)
    if (folder === undefined) throw unsafe(target)
    const path = join(folder, basename(input.name))
    // Only saves a pointless transfer. The look before the rename and `PlaceNew` are what count.
    await mayReplace(path)
    const temporary = TemporaryIn(folder)
    return { folder, path, temporary, handle: await fs.open(temporary, "wx", input.private ? PrivateMode.FILE : 0o666) }
  })
  const fill = Effect.fnUntraced(function* (handle: FileHandle) {
    let size = 0
    yield* Stream.runForEach(body, (chunk) => {
      size += chunk.length
      return size > input.size ? Effect.fail(count(size)) : attempt(target, () => WriteWhole(handle, chunk))
    })
    if (size !== input.size) return yield* count(size)
    yield* attempt(target, () => SyncHandle(handle))
  })

  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const { folder, handle, path, temporary } = yield* open
      const place = attempt(target, async () => {
        // The download may have taken an hour, and the user may have edited the file meanwhile.
        await ((await mayReplace(path)) ? fs.rename(temporary, path) : PlaceNew(temporary, path))
        await SyncFolder(folder)
        return describe(target, input.name, await stat(path))
      })
      return yield* restore(fill(handle)).pipe(
        Effect.ensuring(Effect.promise(() => handle.close())),
        Effect.andThen(place),
        Effect.onError(() => Effect.ignore(attempt(temporary, () => fs.rm(temporary, { force: true }))))
      )
    })
  )
}

const makeFolder = (directory: string, name: string, share?: DiskShare) =>
  attempt(join(directory, name), async () => {
    await enter(directory, partOf(directory, name), true, share)
  })

const digest = (file: DiskFile) =>
  Effect.suspend(() => {
    const hash = createHash("sha256")
    return Stream.runForEach(read(file, { start: 0, end: file.size - 1 }), (chunk) =>
      Effect.sync(() => void hash.update(chunk))
    ).pipe(Effect.map(() => hash.digest("hex")))
  })

const move = ({ path }: DiskFile, { directory, locked, name }: DiskMoveInput) =>
  attempt(path, async () => {
    const found = await stat(path)
    const parent = await enter(directory, partOf(directory, name).slice(0, -1), true)
    if (parent === undefined) throw unsafe(join(directory, name))
    const target = join(parent, basename(name))
    if (await orAbsent(stat(target))) throw failure(DiskReason.EXISTS, target, "Something with this name exists.")
    const right = Number(found.mode) & 0o700
    // Neither its mode nor another name may be given to what a symlink leads to.
    if (found.isSymbolicLink()) await PlaceByRename(path, target)
    else if (found.isDirectory()) {
      await fs.chmod(path, right | PrivateMode.FOLDER)
      // A rename replaces an empty folder, and only this one can be there: making it fails when the name is taken.
      await fs.mkdir(target)
      await fs.rename(path, target)
    } else {
      await fs.chmod(path, locked ? PrivateMode.LOCKED : right | PrivateMode.FILE)
      await PlaceNew(path, target)
    }
    await SyncFolder(parent)
    await SyncFolder(dirname(path))
  }).pipe(Effect.uninterruptible)

const remove = (file: DiskFile) =>
  attempt(file.path, async () => {
    const found = await orAbsent(stat(file.path))
    if (!found) return
    if (file.folder) await fs.rmdir(file.path)
    else {
      if (!found.isFile() || Number(found.size) !== file.size || epochOf(found) !== file.modifiedEpoch) {
        throw changed(file.path)
      }
      await fs.unlink(file.path)
    }
    await SyncFolder(dirname(file.path))
  }).pipe(Effect.uninterruptible)

const free = (path: string) =>
  attempt(path, async () => {
    const { bavail, bsize } = await fs.statfs(path)
    return bavail * bsize
  })

const temporary = Effect.acquireRelease(
  attempt(tmpdir(), async () => fs.mkdtemp(join(await fs.realpath(tmpdir()), "find3r-"))),
  (path) => Effect.ignore(attempt(path, () => fs.rm(path, { recursive: true, force: true })))
)

/** The user's own files. Nothing here follows a symlink out of a folder the user chose. */
export const DiskBunLayer = Layer.succeed(
  Disk,
  Disk.of({
    walk,
    child,
    read,
    exist,
    fit: (name) => FitName(name, HostBun),
    collide: (name) => CollideName(name, HostBun),
    save,
    makeFolder,
    digest,
    move,
    remove,
    free,
    temporary
  })
)
