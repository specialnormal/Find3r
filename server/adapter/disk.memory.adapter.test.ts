import { expect, it } from "@effect/vitest"
import { Effect, Stream } from "effect"

import { HostName } from "@/shared/config/host.config"

import { DiskReason } from "../entity/disk.entity"
import { Disk } from "./disk.adapter"
import { DiskMemory, DiskMemoryFrom, DiskMemoryLayer } from "./disk.memory.adapter"
import { DiskSuite } from "./disk.suite.adapter"

DiskSuite("memory", DiskMemoryLayer)
DiskSuite("Windows memory", DiskMemoryFrom(HostName.WINDOWS), HostName.WINDOWS)

it.effect("notices a file that changes while it is read", () =>
  Effect.gen(function* () {
    const [disk, memory] = [yield* Disk, yield* DiskMemory]
    yield* memory.plant("/home/a", new Uint8Array([1, 2]))
    const [file] = yield* Stream.runCollect(disk.walk("/home/a"))
    if (!file) return expect.unreachable()
    yield* memory.touchDuringRead("/home/a")
    const read = Stream.runDrain(disk.read(file, { start: 0, end: 1 }))
    expect((yield* Effect.flip(read)).reason).toBe(DiskReason.CHANGED)
    expect((yield* Effect.flip(read)).reason).toBe(DiskReason.CHANGED)
    const gone = Stream.runDrain(disk.read({ ...file, path: "/home/b" }, { start: 0, end: 1 }))
    expect((yield* Effect.flip(gone)).reason).toBe(DiskReason.NOT_FOUND)
  }).pipe(Effect.provide(DiskMemoryLayer))
)

it.effect("stops a symlink from leading a save outside the folder", () =>
  Effect.gen(function* () {
    const [disk, memory] = [yield* Disk, yield* DiskMemory]
    yield* memory.link("/home/save/out", "/etc")
    const save = disk.save({ directory: "/home/save", name: "out/passwd", size: 0, replace: null }, Stream.empty)
    expect((yield* Effect.flip(save)).reason).toBe(DiskReason.UNSAFE)
    expect(yield* memory.path).toEqual([])
  }).pipe(Effect.provide(DiskMemoryLayer))
)

it.effect("treats two spellings as one file, as APFS does", () =>
  Effect.gen(function* () {
    const [disk, memory] = [yield* Disk, yield* DiskMemory]
    yield* memory.plant("/home/Photo.JPG", new Uint8Array([1]))
    expect(yield* disk.exist("/home", ["photo.jpg"])).toMatchObject([{ path: "/home/Photo.JPG", name: "photo.jpg" }])
    expect(yield* memory.byte("/home/photo.jpg")).toEqual(new Uint8Array([1]))
    expect((yield* Effect.flip(disk.makeFolder("/home", "photo.jpg"))).reason).toBe(DiskReason.EXISTS)
  }).pipe(Effect.provide(DiskMemoryLayer))
)
