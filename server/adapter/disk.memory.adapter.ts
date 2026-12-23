import { Clock, Context, Effect, Layer, Stream } from "effect"

import { DiskError, DiskReason, type DiskFile } from "../entity/disk.entity"
import { Disk } from "./disk.adapter"

export interface DiskMemoryInterface {
  /** Writes a file at an absolute path, creating its folders. */
  readonly plant: (path: string, byte: Uint8Array) => Effect.Effect<void>
  /** Makes a symlink. A save through it fails when it leaves the chosen folder. */
  readonly link: (path: string, target: string) => Effect.Effect<void>
  /** Bytes at an absolute path. Undefined when absent. */
  readonly byte: (path: string) => Effect.Effect<Uint8Array | undefined>
  /** Absolute paths of every file, sorted. */
  readonly path: Effect.Effect<ReadonlyArray<string>>
  /** Absolute paths of the files that nobody may write, sorted. */
  readonly locked: Effect.Effect<ReadonlyArray<string>>
  /** Deletes a file whatever it is. */
  readonly erase: (path: string) => Effect.Effect<void>
  /** Changes a file in the middle of the next read of it. */
  readonly touchDuringRead: (path: string) => Effect.Effect<void>
}

export class DiskMemory extends Context.Service<DiskMemory, DiskMemoryInterface>()("find3r/DiskMemory") {}

interface Node {
  readonly byte: Uint8Array | null
  readonly modifiedEpoch: number
  readonly locked?: boolean
}

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"))
// APFS compares names without regard to case or Unicode form.
const fold = (path: string) => path.normalize("NFC").toLowerCase()

const make = Effect.sync(() => {
  const node = new Map<string, Node & { readonly path: string }>()
  const link = new Map<string, string>()
  const touched = new Set<string>()
  let serial = 0

  const failure = (reason: DiskReason, path: string) => new DiskError({ reason, path, detail: `${reason}: ${path}` })
  const get = (path: string) => node.get(fold(path))
  const addFolder = (path: string, modifiedEpoch: number): void => {
    if (path === "" || get(path)) return
    addFolder(parentOf(path), modifiedEpoch)
    node.set(fold(path), { path, byte: null, modifiedEpoch })
  }
  const addFile = (path: string, byte: Uint8Array, modifiedEpoch: number) => {
    addFolder(parentOf(path), modifiedEpoch)
    // Like a real rename onto an existing entry, the first spelling of the name stays.
    node.set(fold(path), { path: get(path)?.path ?? path, byte: byte.slice(), modifiedEpoch })
  }
  const describe = (path: string, found: Node, name: string): DiskFile => ({
    path,
    name,
    folder: found.byte === null,
    size: found.byte?.length ?? 0,
    modifiedEpoch: found.modifiedEpoch
  })
  const resolve = (directory: string, name: string) =>
    Effect.suspend(() => {
      const part = name.split("/")
      const plain = !name.includes("\0") && part.every((value) => value !== "" && value !== "." && value !== "..")
      const path = `${directory}/${name}`
      const leaves = part.some((_, index) => {
        const target = link.get(fold(`${directory}/${part.slice(0, index + 1).join("/")}`))
        return target !== undefined && !`${target}/`.startsWith(`${directory}/`)
      })
      return plain && !leaves ? Effect.succeed(path) : Effect.fail(failure(DiskReason.UNSAFE, path))
    })

  const disk = Disk.of({
    walk: (path) =>
      Stream.suspend(() => {
        const root = get(path)
        if (!root) return Stream.fail(failure(DiskReason.NOT_FOUND, path))
        const base = parentOf(root.path).length + 1
        return Stream.fromIterable(
          Array.from(node.values())
            .filter((item) => item.path === root.path || item.path.startsWith(`${root.path}/`))
            .sort((left, right) => (left.path < right.path ? -1 : 1))
            .map((item) => describe(item.path, item, item.path.slice(base)))
        )
      }),
    read: (file, { end, start }) => {
      const check = Effect.suspend(() => {
        const now = get(file.path)
        if (!now?.byte) return Effect.fail(failure(DiskReason.NOT_FOUND, file.path))
        const same = now.byte.length === file.size && now.modifiedEpoch === file.modifiedEpoch
        return same ? Effect.succeed(now.byte) : Effect.fail(failure(DiskReason.CHANGED, file.path))
      })
      const interfere = Effect.sync(() => {
        const now = get(file.path)
        if (now && touched.delete(fold(file.path))) {
          node.set(fold(file.path), { ...now, modifiedEpoch: now.modifiedEpoch + 1 })
        }
      })
      return Stream.fromEffect(Effect.map(check, (byte) => byte.slice(start, end + 1))).pipe(
        Stream.concat(Stream.fromEffectDrain(Effect.andThen(interfere, check)))
      )
    },
    exist: (directory, name) =>
      Effect.sync(() =>
        name.flatMap((value) => {
          const found = get(`${directory}/${value}`)
          return found ? [describe(found.path, found, value)] : []
        })
      ),
    collide: (name) => Array.from(Map.groupBy(name, fold).values()).filter((group) => group.length > 1),
    save: Effect.fnUntraced(function* (input, body) {
      const path = yield* resolve(input.directory, input.name)
      const chunk = yield* Stream.runCollect(body)
      const byte = Uint8Array.from(chunk.flatMap((part) => Array.from(part)))
      if (byte.length !== input.size) return yield* failure(DiskReason.BYTE_COUNT, path)
      const found = get(path)
      const { replace } = input
      const agreed = found?.byte?.length === replace?.size && found?.modifiedEpoch === replace?.modifiedEpoch
      if (found && !(found.byte && replace && agreed)) return yield* failure(DiskReason.EXISTS, path)
      const now = yield* Clock.currentTimeMillis
      addFile(path, byte, now)
      if (input.locked) node.set(fold(path), { path, byte, modifiedEpoch: now, locked: true })
      return { path, name: input.name, folder: false, size: byte.length, modifiedEpoch: now }
    }),
    makeFolder: (directory, name) =>
      Effect.gen(function* () {
        const path = yield* resolve(directory, name)
        if (get(path)?.byte) return yield* failure(DiskReason.EXISTS, path)
        addFolder(path, yield* Clock.currentTimeMillis)
      }),
    digest: (file) =>
      Effect.map(Stream.runCollect(disk.read(file, { start: 0, end: file.size - 1 })), (chunk) =>
        chunk.map((part) => part.join(" ")).join(" ")
      ),
    move: (file, directory, name) =>
      Effect.gen(function* () {
        const path = yield* resolve(directory, name)
        const found = get(file.path)
        if (!found) return yield* failure(DiskReason.NOT_FOUND, file.path)
        if (get(path)) return yield* failure(DiskReason.EXISTS, path)
        for (const one of Array.from(node.values())) {
          if (!`${one.path}/`.startsWith(`${found.path}/`)) continue
          node.delete(fold(one.path))
          const next = `${path}${one.path.slice(found.path.length)}`
          node.set(fold(next), { path: next, byte: one.byte, modifiedEpoch: one.modifiedEpoch })
        }
      }),
    remove: (file) =>
      Effect.suspend(() => {
        const found = get(file.path)
        if (!found) return Effect.void
        const full = Array.from(node.values()).some(({ path }) => path.startsWith(`${found.path}/`))
        if (full) return Effect.fail(failure(DiskReason.EXISTS, file.path))
        const same = found.byte?.length === file.size && found.modifiedEpoch === file.modifiedEpoch
        if (!file.folder && !same) return Effect.fail(failure(DiskReason.CHANGED, file.path))
        node.delete(fold(file.path))
        return Effect.void
      }),
    temporary: Effect.acquireRelease(
      Effect.map(Clock.currentTimeMillis, (now) => {
        const path = `/private/tmp/find3r-${++serial}`
        addFolder(path, now)
        return path
      }),
      (path) =>
        Effect.sync(() => {
          for (const key of node.keys()) if (`${key}/`.startsWith(`${path}/`)) node.delete(key)
        })
    )
  })

  const memory = DiskMemory.of({
    plant: (path, byte) => Effect.map(Clock.currentTimeMillis, (now) => addFile(path, byte, now)),
    link: (path, target) => Effect.sync(() => void link.set(fold(path), target)),
    byte: (path) => Effect.sync(() => get(path)?.byte ?? undefined),
    path: Effect.sync(() =>
      Array.from(node.values())
        .filter(({ byte }) => byte !== null)
        .map(({ path }) => path)
        .sort()
    ),
    locked: Effect.sync(() =>
      Array.from(node.values())
        .flatMap(({ locked, path }) => (locked ? [path] : []))
        .sort()
    ),
    erase: (path) => Effect.sync(() => void node.delete(fold(path))),
    touchDuringRead: (path) => Effect.sync(() => void touched.add(fold(path)))
  })
  return Context.empty().pipe(Context.add(Disk, disk), Context.add(DiskMemory, memory))
})

/** A case-insensitive disk like the Mac's default. */
export const DiskMemoryLayer = Layer.effectContext(make)
