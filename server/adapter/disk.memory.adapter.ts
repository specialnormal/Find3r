import { Clock, Context, Effect, Layer, Stream } from "effect"

import { HostName } from "@/shared/config/host.config"
import { IsRooted, JoinPath, NameBelow, SlashPath } from "@/shared/dto/path.dto"

import { DiskError, DiskReason, type DiskFile } from "../entity/disk.entity"
import { CollideName, FitName, FoldName, IsPlainName } from "./disk-name.adapter"
import { Disk } from "./disk.adapter"

export interface DiskMemoryInterface {
  /** Writes a file at an absolute path, creating its folders. */
  readonly plant: (path: string, byte: Uint8Array) => Effect.Effect<void>
  /** Makes a symlink. A save through it fails when it leaves the chosen folder. */
  readonly link: (path: string, target: string) => Effect.Effect<void>
  /** Where each symlink leads, by its path. */
  readonly linked: Effect.Effect<Readonly<Record<string, string>>>
  /** Bytes at an absolute path. Undefined when absent. */
  readonly byte: (path: string) => Effect.Effect<Uint8Array | undefined>
  /** Absolute paths of every file, sorted. */
  readonly path: Effect.Effect<ReadonlyArray<string>>
  /** Absolute paths of the files that nobody may write, sorted. */
  readonly locked: Effect.Effect<ReadonlyArray<string>>
  /** How much is free from now on. Nothing that is written changes it. */
  readonly limit: (byte: number) => Effect.Effect<void>
  /** Nobody may look into this folder any more. */
  readonly deny: (path: string) => Effect.Effect<void>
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

const parentOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), 0))

/** Inside, every path has `/` separators and none at its end. Whoever asks gets it as the host writes it. */
const make = (host: HostName) => {
  const plain = (path: string) => SlashPath(path).replace(/\/$/, "")
  const fold = (path: string) => FoldName(plain(path), host)
  const written = (path: string) =>
    host === HostName.WINDOWS ? path.replaceAll("/", "\\").replace(/^[A-Za-z]:$/, "$&\\") : path
  const node = new Map<string, Node & { readonly path: string }>()
  const link = new Map<string, string>()
  const touched = new Set<string>()
  const denied = new Set<string>()
  let serial = 0
  let room = Number.POSITIVE_INFINITY

  const failure = (reason: DiskReason, path: string) =>
    new DiskError({ reason, path: written(path), detail: `${reason}: ${written(path)}` })
  /** Refuses a path of another host. */
  const own = (path: string) =>
    IsRooted(path, host) ? Effect.succeed(plain(path)) : Effect.fail(failure(DiskReason.UNSAFE, path))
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
    path: written(path),
    name,
    folder: found.byte === null,
    size: found.byte?.length ?? 0,
    modifiedEpoch: found.modifiedEpoch
  })
  const resolve = Effect.fnUntraced(function* (chosen: string, name: string) {
    const directory = yield* own(chosen)
    const part = name.split("/")
    const path = SlashPath(JoinPath(chosen, name))
    const leaves = part.some((_, index) => {
      const target = link.get(fold(`${directory}/${part.slice(0, index + 1).join("/")}`))
      return target !== undefined && !`${plain(target)}/`.startsWith(`${directory}/`)
    })
    return IsPlainName(name, host) && !leaves ? path : yield* failure(DiskReason.UNSAFE, path)
  })

  const disk = Disk.of({
    walk: (chosen) =>
      Stream.suspend(() => {
        if (!IsRooted(chosen, host)) return Stream.fail(failure(DiskReason.UNSAFE, chosen))
        const path = plain(chosen)
        const root = get(path)
        if (!root) return Stream.fail(failure(DiskReason.NOT_FOUND, path))
        for (const one of denied) {
          if (`${one}/`.startsWith(`${fold(path)}/`)) return Stream.fail(failure(DiskReason.DENIED, one))
        }
        const base = written(parentOf(root.path) || root.path)
        return Stream.fromIterable(
          Array.from(node.values())
            .filter((item) => item.path === root.path || item.path.startsWith(`${root.path}/`))
            .sort((left, right) => (left.path < right.path ? -1 : 1))
            .map((item) => describe(item.path, item, NameBelow(base, written(item.path))))
        )
      }),
    child: Effect.fnUntraced(function* (chosen) {
      const path = yield* own(chosen)
      return yield* Effect.suspend(() => {
        if (denied.has(fold(path))) return Effect.fail(failure(DiskReason.DENIED, path))
        const found = get(path)
        if (!found) return Effect.fail(failure(DiskReason.NOT_FOUND, path))
        if (found.byte) return Effect.fail(failure(DiskReason.UNSAFE, path))
        const file = Array.from(node.values())
          .filter((one) => parentOf(one.path) === found.path)
          .map((one) => describe(one.path, one, one.path.slice(found.path.length + 1)))
        const other = Array.from(link.keys())
          .filter((one) => parentOf(one) === fold(found.path))
          .map((one) => ({
            path: written(one),
            name: one.slice(one.lastIndexOf("/") + 1),
            folder: false,
            size: 0,
            modifiedEpoch: 0
          }))
        return Effect.succeed([...file, ...other].sort((left, right) => (left.name < right.name ? -1 : 1)))
      })
    }),
    read: (file, { end, start }, into) => {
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
      return Stream.fromEffect(
        Effect.map(check, (byte) => {
          const slice = byte.subarray(start, Math.min(end + 1, byte.length))
          if (into !== undefined && into.length >= slice.length) {
            into.set(slice, 0)
            return into.subarray(0, slice.length)
          }
          return slice.slice()
        })
      ).pipe(Stream.concat(Stream.fromEffectDrain(Effect.andThen(interfere, check))))
    },
    exist: (directory, name) =>
      Effect.sync(() =>
        name.flatMap((value) => {
          const found = get(JoinPath(directory, value))
          return found ? [describe(found.path, found, value)] : []
        })
      ),
    fit: (name) => FitName(name, host),
    collide: (name) => CollideName(name, host),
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
      return { path: written(path), name: input.name, folder: false, size: byte.length, modifiedEpoch: now }
    }),
    saveRange: Effect.fnUntraced(function* (input, range, concurrency) {
      const path = yield* resolve(input.directory, input.name)
      const foundBefore = get(path)
      const { replace } = input
      const agreedBefore =
        foundBefore?.byte?.length === replace?.size && foundBefore?.modifiedEpoch === replace?.modifiedEpoch
      if (foundBefore && !(foundBefore.byte && replace && agreedBefore)) return yield* failure(DiskReason.EXISTS, path)
      const byte = new Uint8Array(input.size)
      let total = 0
      yield* Effect.forEach(
        range,
        (part) =>
          Effect.scoped(
            Effect.gen(function* () {
              const expected = part.end - part.start + 1
              const stream = yield* part.body
              let writtenPart = 0
              yield* Stream.runForEach(stream, (chunk) => {
                if (chunk.length === 0) return Effect.void
                if (writtenPart + chunk.length > expected) return Effect.fail(failure(DiskReason.BYTE_COUNT, path))
                byte.set(chunk, part.start + writtenPart)
                writtenPart += chunk.length
                return Effect.void
              })
              if (writtenPart !== expected) return yield* failure(DiskReason.BYTE_COUNT, path)
              total += writtenPart
            })
          ),
        { concurrency, discard: true }
      )
      if (total !== input.size) return yield* failure(DiskReason.BYTE_COUNT, path)
      const found = get(path)
      const agreed = found?.byte?.length === replace?.size && found?.modifiedEpoch === replace?.modifiedEpoch
      if (found && !(found.byte && replace && agreed)) return yield* failure(DiskReason.EXISTS, path)
      const now = yield* Clock.currentTimeMillis
      addFile(path, byte, now)
      return { path: written(path), name: input.name, folder: false, size: byte.length, modifiedEpoch: now }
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
    move: (file, { directory, locked = false, name }) =>
      Effect.gen(function* () {
        const path = yield* resolve(directory, name)
        const [found, aim] = [get(file.path), link.get(fold(file.path))]
        if (aim !== undefined) {
          link.delete(fold(file.path))
          return void link.set(fold(path), aim)
        }
        if (!found) return yield* failure(DiskReason.NOT_FOUND, file.path)
        if (get(path)) return yield* failure(DiskReason.EXISTS, path)
        addFolder(parentOf(path), found.modifiedEpoch)
        for (const one of Array.from(node.values())) {
          if (!`${one.path}/`.startsWith(`${found.path}/`)) continue
          node.delete(fold(one.path))
          const next = `${path}${one.path.slice(found.path.length)}`
          node.set(fold(next), { path: next, byte: one.byte, modifiedEpoch: one.modifiedEpoch, locked })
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
    free: () => Effect.sync(() => room),
    temporary: Effect.acquireRelease(
      Effect.map(Clock.currentTimeMillis, (now) => {
        const path = `${host === HostName.WINDOWS ? "C:" : ""}/private/tmp/find3r-${++serial}`
        addFolder(path, now)
        return written(path)
      }),
      (path) =>
        Effect.sync(() => {
          for (const key of node.keys()) if (`${key}/`.startsWith(`${fold(path)}/`)) node.delete(key)
        })
    )
  })

  const memory = DiskMemory.of({
    plant: (path, byte) => Effect.map(Clock.currentTimeMillis, (now) => addFile(plain(path), byte, now)),
    link: (path, target) => Effect.sync(() => void link.set(fold(path), target)),
    linked: Effect.sync(() => Object.fromEntries(Array.from(link, ([path, target]) => [written(path), target]))),
    byte: (path) => Effect.sync(() => get(path)?.byte ?? undefined),
    path: Effect.sync(() =>
      Array.from(node.values())
        .filter(({ byte }) => byte !== null)
        .map(({ path }) => written(path))
        .sort()
    ),
    locked: Effect.sync(() =>
      Array.from(node.values())
        .flatMap(({ locked, path }) => (locked ? [written(path)] : []))
        .sort()
    ),
    erase: (path) => Effect.sync(() => void node.delete(fold(path))),
    limit: (byte) => Effect.sync(() => void (room = byte)),
    deny: (path) => Effect.sync(() => void denied.add(fold(path))),
    touchDuringRead: (path) => Effect.sync(() => void touched.add(fold(path)))
  })
  return Context.empty().pipe(Context.add(Disk, disk), Context.add(DiskMemory, memory))
}

/** A disk that ignores case, like the usual one of this host. */
export const DiskMemoryFrom = (host: HostName) => Layer.effectContext(Effect.sync(() => make(host)))

export const DiskMemoryLayer = DiskMemoryFrom(HostName.POSIX)
