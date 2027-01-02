import { expect, it } from "@effect/vitest"
import { Effect, Stream, type Layer } from "effect"
import { describe } from "vitest"

import { HostName } from "@/shared/config/host.config"
import { JoinPath } from "@/shared/dto/path.dto"

import { DiskReason, type DiskError, type DiskVersion } from "../entity/disk.entity"
import { Disk } from "./disk.adapter"
import { RefusalOf } from "./refusal.suite.adapter"

const byte = (text: string) => new TextEncoder().encode(text)

/** Spellings that some disk takes for one name and another for two. */
const spelling = [
  ["A.txt", "a.txt"],
  ["\u00c9", "\u00e9"],
  ["\u00e9", "e\u0301"],
  ["\u03a3", "\u03c3"],
  ["\u03c3", "\u03c2"],
  ["stra\u00dfe", "STRASSE"],
  ["\ufb01", "fi"],
  ["\u212a", "k"],
  ["\u0131", "I"],
  ["ก", "ข"]
] as const
/** Names that Windows cannot hold as they are. */
const awkward = ["10:00:00.log", "CON", "nul.txt", "x.", "space ", "a\\b", 'what?*<>|"', "2026:12/aux/b. ."]

/** What every `Disk` implementation must do. It works inside the implementation's own temporary folder. */
export const DiskSuite = <E>(name: string, layer: Layer.Layer<Disk, E>, host: HostName = HostName.POSIX) =>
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
        const file = yield* Stream.runCollect(disk.walk(JoinPath(directory, "photo")))
        expect(file.map((item) => [item.name, item.folder, item.size]).filter(([, folder]) => !folder)).toEqual([
          ["photo/a.txt", false, 10]
        ])
        expect(file.map((item) => item.name)).toEqual(["photo", "photo/a.txt", "photo/empty"])
        const part = disk.read(saved, { start: 2, end: 4 })
        expect(yield* Stream.mkString(Stream.decodeText(part))).toBe("234")
        const into = new Uint8Array(6).fill(0x7a)
        const direct = yield* Stream.runCollect(disk.read(saved, { start: 2, end: 4 }, into))
        expect(direct).toHaveLength(1)
        expect(direct[0]?.buffer).toBe(into.buffer)
        expect(new TextDecoder().decode(direct[0])).toBe("234")
        expect(into.subarray(3)).toEqual(Uint8Array.of(0x7a, 0x7a, 0x7a))
        const tiny = new Uint8Array(2)
        expect(yield* Stream.mkString(Stream.decodeText(disk.read(saved, { start: 2, end: 4 }, tiny)))).toBe("234")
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
        expect(folder).toMatchObject({ path: JoinPath(directory, "a"), name: "a", folder: true, size: 0 })
        for (const [path, reason] of [
          [JoinPath(directory, "none"), DiskReason.NOT_FOUND],
          [saved.path, DiskReason.UNSAFE]
        ] as const) {
          expect((yield* RefusalOf(disk.child(path))).reason).toBe(reason)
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
        expect((yield* RefusalOf(save(directory, "a", "new"))).reason).toBe(DiskReason.EXISTS)
        const [old] = yield* disk.exist(directory, ["a"])
        if (!old) return yield* Effect.die("The file is not there.")
        yield* save(directory, "a", "newer", { replace: old })
        // That permission was for the old file only.
        expect((yield* RefusalOf(save(directory, "a", "newest", { replace: old }))).reason).toBe(DiskReason.EXISTS)
        yield* save(directory, "gone", "new", { replace: old })
        expect((yield* RefusalOf(save(directory, "b", "short", { size: 9 }))).reason).toBe(DiskReason.BYTE_COUNT)
        expect((yield* disk.exist(directory, ["a", "b", "gone"])).map((file) => file.name)).toEqual(["a", "gone"])
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("saves disjoint byte ranges in parallel and leaves nothing on short range", () =>
      Effect.gen(function* () {
        const disk = yield* Disk
        const directory = yield* disk.temporary
        const saved = yield* disk.saveRange(
          { directory, name: "parallel.txt", size: 10, replace: null },
          [
            { start: 5, end: 9, body: Effect.succeed(Stream.make(byte("56"), byte("789"))) },
            { start: 0, end: 4, body: Effect.succeed(Stream.make(byte("01234"))) }
          ],
          2
        )
        expect(yield* Stream.mkString(Stream.decodeText(disk.read(saved, { start: 0, end: 9 })))).toBe("0123456789")
        const many = yield* disk.saveRange(
          { directory, name: "many.txt", size: 12, replace: null },
          [
            { start: 8, end: 11, body: Effect.succeed(Stream.make(byte("89"), byte("ab"))) },
            { start: 0, end: 3, body: Effect.succeed(Stream.make(byte("01"), byte("23"))) },
            { start: 4, end: 7, body: Effect.succeed(Stream.make(byte("4567"))) }
          ],
          2
        )
        expect(yield* Stream.mkString(Stream.decodeText(disk.read(many, { start: 0, end: 11 })))).toBe("0123456789ab")
        expect(
          (yield* RefusalOf(
            disk.saveRange(
              { directory, name: "parallel.txt", size: 4, replace: null },
              [{ start: 0, end: 3, body: Effect.succeed(Stream.make(byte("abcd"))) }],
              1
            )
          )).reason
        ).toBe(DiskReason.EXISTS)
        expect(
          (yield* RefusalOf(
            disk.saveRange(
              { directory, name: "broken.txt", size: 6, replace: null },
              [
                { start: 0, end: 2, body: Effect.succeed(Stream.make(byte("012"))) },
                { start: 3, end: 5, body: Effect.succeed(Stream.make(byte("34"))) }
              ],
              2
            )
          )).reason
        ).toBe(DiskReason.BYTE_COUNT)
        expect((yield* disk.exist(directory, ["parallel.txt", "broken.txt"])).map((file) => file.name)).toEqual([
          "parallel.txt"
        ])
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
        expect((yield* RefusalOf(during("a", approved, edit))).reason).toBe(DiskReason.EXISTS)
        const add = save(directory, "b", "added")
        expect((yield* RefusalOf(during("b", null, add))).reason).toBe(DiskReason.EXISTS)
        expect((yield* RefusalOf(during("c", approved, disk.makeFolder(directory, "c")))).reason).toBe(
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
          expect((yield* RefusalOf(save(directory, bad, ""))).reason).toBe(DiskReason.UNSAFE)
        }
        const absent = yield* RefusalOf(Stream.runDrain(disk.walk(JoinPath(directory, "none"))))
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
        const kept = JoinPath(directory, "kept")
        yield* disk.move(first, { directory: kept, name: "a", locked: true })
        for (const [from, name] of [
          [second, "a"],
          [first, "z"]
        ] as const) {
          const reason = from === second ? DiskReason.EXISTS : DiskReason.NOT_FOUND
          expect((yield* RefusalOf(disk.move(from, { directory: kept, name }))).reason).toBe(reason)
        }
        yield* disk.makeFolder(directory, "pack")
        yield* save(directory, "pack/one", "1")
        const top = Effect.map(Stream.runCollect(disk.walk(directory)), (file) =>
          file.filter(({ name }) => name.split("/").length === 2)
        )
        const pack = (yield* top).find(({ name }) => name.endsWith("/pack"))
        if (!pack) return yield* Effect.die("The folder is not there.")
        // A folder with something in it never goes, and moves as a whole.
        expect((yield* RefusalOf(disk.remove(pack))).reason).toBe(DiskReason.EXISTS)
        expect((yield* RefusalOf(disk.move(pack, { directory: kept, name: "a" }))).reason).toBe(DiskReason.EXISTS)
        yield* disk.move(pack, { directory: kept, name: "pack" })
        expect((yield* disk.exist(kept, ["a", "pack", "pack/one"])).map(({ size }) => size)).toEqual([3, 0, 1])

        // Another file may still take the place of one that nobody may write.
        const [moved] = yield* disk.exist(kept, ["a"])
        if (!moved) return yield* Effect.die("The file is not there.")
        yield* save(kept, "a", "newer", { replace: moved })
        expect((yield* RefusalOf(disk.remove(moved))).reason).toBe(DiskReason.CHANGED)
        yield* disk.remove(second)
        yield* disk.remove(second)
        expect((yield* top).map(({ name }) => name.split("/").at(-1))).toEqual(["c", "empty", "kept"])
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("groups the names that one folder cannot hold together, and no others on the usual disk", () =>
      Effect.gen(function* () {
        const disk = yield* Disk
        const directory = yield* disk.temporary
        const isOne = Effect.fnUntraced(function* (folder: string, first: string, second: string) {
          yield* save(directory, `${folder}/${first}`, "")
          return (yield* disk.exist(directory, [`${folder}/${second}`])).length > 0
        })
        // The usual disks of macOS and Windows take both cases for one name. Those of Linux do not, and some on a Mac.
        // There the rule stays careful: it may group too much, but must never miss a pair.
        const isUsual = yield* isOne("usual", "case", "CASE")
        if (host === HostName.WINDOWS) expect(isUsual).toBe(true)
        for (const [index, [first, second]] of spelling.entries()) {
          const pair = `${first} ${second}`
          const found = disk.collide([first, "other", second])
          if (yield* isOne(String(index), first, second)) expect(found, pair).toEqual([[first, second]])
          else if (isUsual) expect(found, pair).toEqual([])
        }
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("holds every name once it is fitted, and refuses it before", () =>
      Effect.gen(function* () {
        const disk = yield* Disk
        const directory = yield* disk.temporary
        for (const one of awkward) {
          const fitted = disk.fit(one)
          expect(fitted === one, one).toBe(host === HostName.POSIX)
          if (fitted !== one) expect((yield* RefusalOf(save(directory, one, "1"))).reason).toBe(DiskReason.UNSAFE)
          yield* save(directory, fitted, "1")
        }
        const file = yield* Stream.runCollect(disk.walk(directory))
        const found = file.flatMap(({ folder, name }) => (folder ? [] : [name.slice(name.indexOf("/") + 1)]))
        expect(found.sort()).toEqual(awkward.map(disk.fit).sort())
      }).pipe(Effect.scoped, Effect.provide(layer))
    )

    it.effect("refuses a path that is not absolute on this host", () =>
      Effect.gen(function* () {
        const disk = yield* Disk
        const foreign = host === HostName.POSIX ? "C:\\Users" : "/Users"
        for (const path of ["Users", foreign, "\\\\?\\C:\\Users"]) {
          for (const refused of [
            Stream.runDrain(disk.walk(path)),
            disk.child(path),
            save(path, "a", ""),
            disk.makeFolder(path, "a")
          ]) {
            expect((yield* RefusalOf(refused)).reason, path).toBe(DiskReason.UNSAFE)
          }
        }
      }).pipe(Effect.provide(layer))
    )
  })
