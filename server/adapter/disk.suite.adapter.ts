import { expect, it } from "@effect/vitest"
import { Effect, Stream, type Layer } from "effect"
import { describe } from "vitest"

import { DiskReason, type DiskError, type DiskVersion } from "../entity/disk.entity"
import { Disk } from "./disk.adapter"

const byte = (text: string) => new TextEncoder().encode(text)

/** What every `Disk` implementation must do. It works inside the implementation's own temporary folder. */
export const DiskSuite = <E>(name: string, layer: Layer.Layer<Disk, E>) =>
  describe(`${name} disk`, () => {
    const save = (
      directory: string,
      file: string,
      text: string,
      option: { size?: number; replace?: DiskVersion } = {}
    ) =>
      Effect.flatMap(Disk, (disk) =>
        disk.save(
          { directory, name: file, size: option.size ?? byte(text).length, replace: option.replace ?? null },
          Stream.make(byte(text))
        )
      )

    it.effect("saves files, walks a folder parents first and reads a range", () =>
      Effect.gen(function* () {
        const disk = yield* Disk
        const directory = yield* disk.temporary
        yield* disk.makeFolder(directory, "photo/empty")
        const saved = yield* save(directory, "photo/a.txt", "0123456789")
        const file = yield* Stream.runCollect(disk.walk(`${directory}/photo`))
        expect(file.map((item) => [item.name, item.folder, item.size]).filter(([, folder]) => !folder)).toEqual([
          ["photo/a.txt", false, 10]
        ])
        expect(file.map((item) => item.name)).toEqual(["photo", "photo/a.txt", "photo/empty"])
        const part = disk.read(saved, { start: 2, end: 4 })
        expect(yield* Stream.mkString(Stream.decodeText(part))).toBe("234")
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("lists what is directly in a folder and nothing below", () =>
      Effect.gen(function* () {
        const disk = yield* Disk
        const directory = yield* disk.temporary
        const saved = yield* save(directory, "b.txt", "12")
        yield* save(directory, "a/deep.txt", "1")
        const [folder, file, ...rest] = yield* disk.child(directory)
        expect([file, rest]).toEqual([saved, []])
        expect(folder).toMatchObject({ path: `${directory}/a`, name: "a", folder: true, size: 0 })
        for (const [path, reason] of [
          [`${directory}/none`, DiskReason.NOT_FOUND],
          [saved.path, DiskReason.UNSAFE]
        ] as const) {
          expect((yield* Effect.flip(disk.child(path))).reason).toBe(reason)
        }
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("tells how much is free", () =>
      Effect.gen(function* () {
        const disk = yield* Disk
        expect(yield* disk.free(yield* disk.temporary)).toBeGreaterThan(0)
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("never replaces without permission and leaves nothing after a short body", () =>
      Effect.gen(function* () {
        const disk = yield* Disk
        const directory = yield* disk.temporary
        yield* save(directory, "a", "old")
        expect((yield* Effect.flip(save(directory, "a", "new"))).reason).toBe(DiskReason.EXISTS)
        const [old] = yield* disk.exist(directory, ["a"])
        if (!old) return yield* Effect.die("The file is not there.")
        yield* save(directory, "a", "newer", { replace: old })
        // That permission was for the old file only.
        expect((yield* Effect.flip(save(directory, "a", "newest", { replace: old }))).reason).toBe(DiskReason.EXISTS)
        yield* save(directory, "gone", "new", { replace: old })
        expect((yield* Effect.flip(save(directory, "b", "short", { size: 9 }))).reason).toBe(DiskReason.BYTE_COUNT)
        expect((yield* disk.exist(directory, ["a", "b", "gone"])).map((file) => file.name)).toEqual(["a", "gone"])
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("keeps a file that someone changes, adds or removes while its replacement arrives", () =>
      Effect.gen(function* () {
        const disk = yield* Disk
        const directory = yield* disk.temporary
        const approved = yield* save(directory, "a", "old")
        /** Saves "new" and lets something happen between its first and its last byte. */
        const during = (file: string, replace: DiskVersion | null, happen: Effect.Effect<unknown, DiskError, Disk>) =>
          disk.save(
            { directory, name: file, size: 3, replace },
            Stream.concat(Stream.make(byte("ne")), Stream.fromEffect(Effect.as(happen, byte("w"))))
          )
        const edit = save(directory, "a", "edited", { replace: approved })
        expect((yield* Effect.flip(during("a", approved, edit))).reason).toBe(DiskReason.EXISTS)
        const add = save(directory, "b", "added")
        expect((yield* Effect.flip(during("b", null, add))).reason).toBe(DiskReason.EXISTS)
        expect((yield* Effect.flip(during("c", approved, disk.makeFolder(directory, "c")))).reason).toBe(
          DiskReason.EXISTS
        )
        const left = yield* Stream.runCollect(disk.walk(directory))
        expect(left.slice(1).map(({ folder, name, size }) => [name.split("/").at(-1), folder, size])).toEqual([
          ["a", false, 6],
          ["b", false, 5],
          ["c", true, 0]
        ])
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("refuses names that leave the folder and paths that do not exist", () =>
      Effect.gen(function* () {
        const disk = yield* Disk
        const directory = yield* disk.temporary
        for (const bad of ["../a", "/a", "a/../../b", "a\0"]) {
          expect((yield* Effect.flip(save(directory, bad, ""))).reason).toBe(DiskReason.UNSAFE)
        }
        const absent = yield* Effect.flip(Stream.runDrain(disk.walk(`${directory}/none`)))
        expect(absent.reason).toBe(DiskReason.NOT_FOUND)
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("tells content apart, moves without replacing and removes only what was described", () =>
      Effect.gen(function* () {
        const disk = yield* Disk
        const directory = yield* disk.temporary
        const first = yield* save(directory, "a", "old")
        const second = yield* save(directory, "b", "new")
        const same = yield* save(directory, "c", "old")
        const digest = yield* Effect.forEach([first, second, same], disk.digest)
        expect([digest[0] === digest[1], digest[0] === digest[2]]).toEqual([false, true])
        expect(yield* disk.digest(yield* save(directory, "empty", ""))).not.toBe(digest[0])

        yield* disk.makeFolder(directory, "kept")
        const kept = `${directory}/kept`
        yield* disk.move(first, { directory: kept, name: "a", locked: true })
        for (const [from, name] of [
          [second, "a"],
          [first, "z"]
        ] as const) {
          const reason = from === second ? DiskReason.EXISTS : DiskReason.NOT_FOUND
          expect((yield* Effect.flip(disk.move(from, { directory: kept, name }))).reason).toBe(reason)
        }
        yield* disk.makeFolder(directory, "pack")
        yield* save(directory, "pack/one", "1")
        const top = Effect.map(Stream.runCollect(disk.walk(directory)), (file) =>
          file.filter(({ name }) => name.split("/").length === 2)
        )
        const pack = (yield* top).find(({ name }) => name.endsWith("/pack"))
        if (!pack) return yield* Effect.die("The folder is not there.")
        // A folder with something in it never goes, and moves as a whole.
        expect((yield* Effect.flip(disk.remove(pack))).reason).toBe(DiskReason.EXISTS)
        expect((yield* Effect.flip(disk.move(pack, { directory: kept, name: "a" }))).reason).toBe(DiskReason.EXISTS)
        yield* disk.move(pack, { directory: kept, name: "pack" })
        expect((yield* disk.exist(kept, ["a", "pack", "pack/one"])).map(({ size }) => size)).toEqual([3, 0, 1])

        // Another file may still take the place of one that nobody may write.
        const [moved] = yield* disk.exist(kept, ["a"])
        if (!moved) return yield* Effect.die("The file is not there.")
        yield* save(kept, "a", "newer", { replace: moved })
        expect((yield* Effect.flip(disk.remove(moved))).reason).toBe(DiskReason.CHANGED)
        yield* disk.remove(second)
        yield* disk.remove(second)
        expect((yield* top).map(({ name }) => name.split("/").at(-1))).toEqual(["c", "empty", "kept"])
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("groups names that one Mac folder cannot hold together", () =>
      Effect.gen(function* () {
        const disk = yield* Disk
        expect(disk.collide(["A.txt", "a.txt", "b", "\u00e9", "e\u0301"])).toEqual([
          ["A.txt", "a.txt"],
          ["\u00e9", "e\u0301"]
        ])
      }).pipe(Effect.provide(layer))
    )
  })
