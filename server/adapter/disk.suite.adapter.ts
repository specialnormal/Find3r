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
