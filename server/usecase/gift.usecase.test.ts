import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect"
import { SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { StateReason } from "@/shared/config/error.config"
import { PreviewLimit } from "@/shared/config/preview.config"

import { DiskMemory, DiskMemoryLayer } from "../adapter/disk.memory.adapter"
import { FileMemory, FileMemoryLayer } from "../adapter/file.memory.adapter"
import { GiftAbsentLayer, GiftFrom, GiftRepository } from "../repository/gift.repository"
import { CareForGift, MakeGiver } from "./gift.usecase"

const byte = (text: string) => new TextEncoder().encode(text)
const layer = GiftFrom("/data").pipe(
  Layer.provideMerge(Layer.mergeAll(DiskMemoryLayer, FileMemoryLayer, SecureRandom.layerWebCrypto))
)

/** One run of the program, which knows nothing of the one before. Without `end` it was killed. */
const run = <A, E, R>(work: Effect.Effect<A, E, R>, end = true) =>
  Effect.provide(play(work, end), GiftFrom("/data"), { local: true })
const play = Effect.fnUntraced(function* <A, E, R>(work: Effect.Effect<A, E, R>, end: boolean) {
  const scope = yield* Scope.make()
  yield* Effect.provideService(CareForGift, Scope.Scope, scope)
  yield* TestClock.adjust("1 second")
  const result = yield* work
  // An app takes its time to change something.
  yield* TestClock.adjust("1 second")
  if (end) yield* Scope.close(scope, Exit.void)
  return result
})
const give = (name: string, text: string) =>
  Effect.flatMap(GiftRepository, (gift) => gift.create(name, byte(text).length, Stream.make(byte(text))))
const write = (path: string, text: string) => Effect.flatMap(DiskMemory, (disk) => disk.plant(path, byte(text)))
/** Every file that is left, by its path below the data directory. An id reads as "id". */
const left = Effect.gen(function* () {
  const disk = yield* DiskMemory
  const file = yield* disk.path
  const entry = yield* Effect.forEach(file, (path) =>
    Effect.map(disk.byte(path), (found) => [
      path.replace(/^\/data\//, "").replace(/[0-9a-f-]{36}/, "id"),
      new TextDecoder().decode(found)
    ])
  )
  return Object.fromEntries(entry)
})
const note = Effect.flatMap(FileMemory, (file) => Effect.map(file.content, (content) => Object.keys(content)))

it.effect("gives a file that nobody may write, and deletes it at the end when it is as it was", () =>
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    const { directory } = yield* run(
      Effect.tap(give("a.txt", "hello"), ({ directory }) =>
        Effect.gen(function* () {
          expect(yield* disk.locked).toEqual([`${directory}/a.txt`])
          expect(yield* left).toEqual({ "open/id/a.txt": "hello" })
        })
      )
    )
    expect(directory).toMatch(/^\/data\/open\/[0-9a-f-]{36}$/)
    expect([yield* left, yield* note]).toEqual([{}, []])
  }).pipe(Effect.provide(layer))
)

it.effect("keeps every file that an app changed, never over another one", () =>
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    yield* write("/data/kept/a.txt", "from last week")
    yield* run(
      Effect.gen(function* () {
        const edited = ["longer than before", "edits", "other"]
        for (const text of edited) yield* write(`${(yield* give("a.txt", "hello")).directory}/a.txt`, text)
        yield* give("same.txt", "hello")
        // An app may save beside the file, and may leave a folder there.
        const { directory } = yield* give("b.txt", "hello")
        yield* write(`${directory}/b copy.txt`, "copy")
        yield* write(`${directory}/pack/one.txt`, "one")
      })
    )
    expect(yield* left).toEqual({
      "kept/a.txt": "from last week",
      "kept/a (2).txt": expect.any(String),
      "kept/a (3).txt": expect.any(String),
      "kept/a (4).txt": expect.any(String),
      "kept/b copy.txt": "copy",
      "kept/pack/one.txt": "one"
    })
    const kept = yield* left
    expect(["a (2)", "a (3)", "a (4)"].map((name) => kept[`kept/${name}.txt`]).toSorted()).toEqual([
      "edits",
      "longer than before",
      "other"
    ])
    expect([yield* note, yield* disk.locked]).toEqual([[], []])
  }).pipe(Effect.provide(layer))
)

it.effect("goes by what is in a file, never by its name", () =>
  Effect.gen(function* () {
    const name = [".find3r-tmp-notes.txt", ".DS_Store", "._a.txt"]
    const edit = Effect.gen(function* () {
      for (const one of name) yield* write(`${(yield* give(one, "hello")).directory}/${one}`, "edits")
      // As it was given.
      yield* give(".find3r-tmp-same.txt", "hello")
    })
    yield* run(edit)
    expect(yield* left).toEqual(Object.fromEntries(name.map((one) => [`kept/${one}`, "edits"])))
    yield* run(edit, false)
    yield* run(Effect.void)
    expect(Object.values(yield* left)).toEqual(Array.from({ length: 6 }, () => "edits"))
    expect(yield* note).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("gives nobody a download that is not whole, and deletes it after a crash", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    yield* Effect.provideService(CareForGift, Scope.Scope, scope)
    let early: unknown
    const body = Stream.fromEffect(Effect.map(left, (found) => ((early = found), byte("hello"))))
    const gift = yield* GiftRepository
    const { directory } = yield* gift.create("a.txt", 5, body)
    expect([early, yield* left]).toEqual([{}, { "open/id/a.txt": "hello" }])
    // What a crash cut off, before and after its last byte arrived.
    const [cut, whole] = [crypto.randomUUID(), crypto.randomUUID()]
    yield* write(`/data/partial/${cut}/.find3r-tmp-0123`, "hel")
    yield* write(`/data/partial/${whole}/${whole}`, "hello")
    yield* write("/data/partial/readme.txt", "mine")
    yield* run(Effect.void)
    expect(yield* left).toEqual({ "partial/readme.txt": "mine" })
    expect(directory).toContain("/data/open/")
  }).pipe(Effect.provide(layer))
)

it.effect("looks at the content when size and time say that nothing changed", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    yield* Effect.provideService(CareForGift, Scope.Scope, scope)
    // The clock stands still, so the time is the same.
    yield* write(`${(yield* give("a.txt", "hello")).directory}/a.txt`, "edits")
    yield* Scope.close(scope, Exit.void)
    expect(yield* left).toEqual({ "kept/a.txt": "edits" })
  }).pipe(Effect.provide(layer))
)

it.effect("does the same at the next start after a crash, and keeps what it knows nothing about", () =>
  Effect.gen(function* () {
    const file = yield* FileMemory
    yield* run(
      Effect.gen(function* () {
        yield* give("same.txt", "hello")
        yield* write(`${(yield* give("edited.txt", "hello")).directory}/edited.txt`, "edits")
        for (const [name, text] of [
          ["torn.txt", "{"],
          ["later.txt", '{"version":2}']
        ] as const) {
          const { id } = yield* give(name, "hello")
          yield* file.plant(`gift/${id}.json`, text)
        }
        // A note whose folder is gone.
        yield* file.plant(`gift/${crypto.randomUUID()}.json`, "{}")
        // Nothing of ours.
        yield* write("/data/open/readme.txt", "mine")
      }),
      false
    )
    // The files of a run that has just begun are not leftovers.
    yield* run(
      Effect.gen(function* () {
        const kept = { "kept/edited.txt": "edits", "kept/later.txt": "hello", "kept/torn.txt": "hello" }
        expect(yield* left).toEqual({ ...kept, "open/readme.txt": "mine" })
        expect(yield* note).toEqual([])
        yield* give("new.txt", "hello")
        expect(yield* left).toHaveProperty("open/id/new.txt")
      })
    )
    expect(yield* left).not.toHaveProperty("open/id/new.txt")
  }).pipe(Effect.provide(layer))
)

it.effect("lets no file or folder that it cannot read stop the others", () =>
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    let closed = ""
    yield* run(
      Effect.gen(function* () {
        const { directory } = yield* give("a.txt", "hello")
        yield* write(`${directory}/secret/one.txt`, "one")
        yield* disk.deny(`${directory}/secret`)
        closed = (yield* give("closed.txt", "hello")).directory
        yield* write(`${closed}/closed.txt`, "closed")
        yield* disk.deny(closed)
        // Links are what they are, wherever they lead.
        const other = yield* give("b.txt", "hello")
        yield* disk.erase(`${other.directory}/b.txt`)
        yield* write("/Users/h/b.txt", "hello")
        yield* disk.link(`${other.directory}/b.txt`, "/Users/h/b.txt")
        yield* write(`${(yield* give("z.txt", "hello")).directory}/z.txt`, "edits")
      }),
      false
    )
    yield* run(Effect.void)
    expect(yield* left).toEqual({
      "/Users/h/b.txt": "hello",
      "kept/secret/one.txt": "one",
      "kept/z.txt": "edits",
      "open/id/closed.txt": "closed"
    })
    expect(yield* disk.linked).toEqual({ "/data/kept/b.txt": "/Users/h/b.txt" })
    expect(yield* note).toEqual([closed.replace("/data/open", "gift") + ".json"])
  }).pipe(Effect.provide(layer))
)

it.effect("lets the program start while a slow disk is still being looked at", () =>
  Effect.gen(function* () {
    const gift = yield* GiftRepository
    const slow = GiftRepository.of({ ...gift, list: Effect.never, earlier: Effect.never, clear: Effect.never })
    const scope = yield* Scope.make()
    yield* CareForGift.pipe(Effect.provideService(GiftRepository, slow), Effect.provideService(Scope.Scope, scope))
  }).pipe(Effect.provide(layer))
)

it.effect("leaves everything in place when it cannot be kept, and tries again at the next start", () =>
  Effect.gen(function* () {
    const disk = yield* DiskMemory
    yield* run(
      Effect.gen(function* () {
        yield* write(`${(yield* give("a.txt", "hello")).directory}/a.txt`, "edits")
        yield* give("same.txt", "hello")
        // A file where the folder should be.
        yield* write("/data/kept", "")
      })
    )
    expect(yield* left).toEqual({ kept: "", "open/id/a.txt": "edits" })
    expect(yield* note).toHaveLength(1)
    yield* disk.erase("/data/kept")
    yield* run(Effect.void)
    expect([yield* left, yield* note]).toEqual([{ "kept/a.txt": "edits" }, []])
  }).pipe(Effect.provide(layer))
)

it.effect("keeps the room of a file until it is whole, also when all of it has arrived", () =>
  Effect.gen(function* () {
    const gift = yield* GiftRepository
    const [arrived, wait] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    // Bytes that have arrived may still wait to be written, and until then the disk says that it has room for them.
    const slow = GiftRepository.of({
      ...gift,
      free: Effect.succeed(PreviewLimit.RESERVE_BYTE + 9),
      create: (name, size, body) =>
        Effect.gen(function* () {
          const whole = yield* Stream.runCollect(body)
          yield* Deferred.succeed(arrived, undefined)
          yield* Deferred.await(wait)
          return yield* gift.create(name, size, Stream.fromIterable(whole))
        })
    })
    yield* Effect.gen(function* () {
      const give = yield* MakeGiver
      const read = Effect.succeed(Stream.make(byte("hello")))
      const first = yield* Effect.forkChild(give("a.txt", 5, read))
      yield* Deferred.await(arrived)
      expect(yield* Effect.flip(give("b.txt", 5, read))).toMatchObject({ reason: StateReason.FULL })
      yield* Deferred.succeed(wait, undefined)
      yield* Fiber.join(first)
      yield* give("b.txt", 5, read)
      expect(Object.keys(yield* left).toSorted()).toEqual(["open/id/a.txt", "open/id/b.txt"])
    }).pipe(Effect.scoped, Effect.provideService(GiftRepository, slow))
  }).pipe(Effect.provide(layer))
)

it.effect("counts a file that became whole while the disk was still asked for its room", () =>
  Effect.gen(function* () {
    const gift = yield* GiftRepository
    const [arrived, wait] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    const [asked, answer] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    let round = 0
    const slow = GiftRepository.of({
      ...gift,
      // The second answer was true when it was asked for, and comes after the first file is whole.
      free: Effect.gen(function* () {
        if (++round > 1) {
          yield* Deferred.succeed(asked, undefined)
          yield* Deferred.await(answer)
        }
        return PreviewLimit.RESERVE_BYTE + 9
      }),
      create: (name, size, body) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(arrived, undefined)
          yield* Deferred.await(wait)
          return yield* gift.create(name, size, body)
        })
    })
    yield* Effect.gen(function* () {
      const give = yield* MakeGiver
      const read = Effect.succeed(Stream.make(byte("hello")))
      const first = yield* Effect.forkChild(give("a.txt", 5, read))
      yield* Deferred.await(arrived)
      const second = yield* Effect.forkChild(Effect.flip(give("b.txt", 5, read)))
      yield* Deferred.await(asked)
      yield* Deferred.succeed(wait, undefined)
      yield* Fiber.join(first)
      yield* Deferred.succeed(answer, undefined)
      expect(yield* Fiber.join(second)).toMatchObject({ reason: StateReason.FULL })
    }).pipe(Effect.scoped, Effect.provideService(GiftRepository, slow))
  }).pipe(Effect.provide(layer))
)

it.effect("gives nothing without a note of what it was", () =>
  Effect.gen(function* () {
    const file = yield* FileMemory
    yield* file.failAfter(0)
    expect(yield* Effect.flip(give("a.txt", "hello"))).toMatchObject({ reason: StateReason.WRITE })
    expect(yield* left).toEqual({})
  }).pipe(Effect.provide(layer))
)

it.effect("has nothing to give and nothing to care for on the web server", () =>
  Effect.gen(function* () {
    yield* play(Effect.void, true)
    const gift = yield* GiftRepository
    const file = { path: "/a", name: "a", folder: false, size: 0, modifiedEpoch: 0 }
    for (const refused of [
      give("a.txt", "hello"),
      gift.find("a"),
      gift.digest(file),
      gift.keep(file, "a"),
      gift.remove(file),
      gift.forget("a")
    ]) {
      expect(yield* Effect.flip(refused)).toMatchObject({ reason: "denied" })
    }
  }).pipe(Effect.provide(GiftAbsentLayer))
)
