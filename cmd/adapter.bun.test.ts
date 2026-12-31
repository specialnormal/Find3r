import { dlopen } from "bun:ffi"
import { Database } from "bun:sqlite"
import { writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import { join } from "node:path"
import { inflateSync } from "node:zlib"

import { expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Logger, Option, Redacted, Schema, Stream } from "effect"
import { HttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { vi } from "vitest"

import { Cache } from "@/server/adapter/cache.adapter"
import { CacheBunFrom } from "@/server/adapter/cache.bun.adapter"
import { CacheSuite } from "@/server/adapter/cache.suite.adapter"
import { CompressBunLayer } from "@/server/adapter/compress.bun.adapter"
import { CompressSuite } from "@/server/adapter/compress.suite.adapter"
import { Disk } from "@/server/adapter/disk.adapter"
import { DiskBunLayer } from "@/server/adapter/disk.bun.adapter"
import { DiskSuite } from "@/server/adapter/disk.suite.adapter"
import { CodeOf, PlaceOver, PlaceOverFrom } from "@/server/adapter/durable.bun.adapter"
import { File, FileReason } from "@/server/adapter/file.adapter"
import { FileBunFrom, FileFrom } from "@/server/adapter/file.bun.adapter"
import { FileSuite } from "@/server/adapter/file.suite.adapter"
import { HostBun } from "@/server/adapter/host.bun.adapter"
import { KeyReason, KeySource } from "@/server/adapter/key.adapter"
import { KeyBunFrom } from "@/server/adapter/key.bun.adapter"
import { KeySuite } from "@/server/adapter/key.suite.adapter"
import { LinkHttpLayer } from "@/server/adapter/link.bun.adapter"
import type { LockMark } from "@/server/adapter/lock-mark.adapter"
import { PlaceBunLayer } from "@/server/adapter/place.bun.adapter"
import { PlaceSuite } from "@/server/adapter/place.suite.adapter"
import { Privacy, PrivacyCode, PrivacyError, PrivacyKind, SecretSize } from "@/server/adapter/privacy.adapter"
import { PrivacyBunLayer } from "@/server/adapter/privacy.bun.adapter"
import { PrivacySuite } from "@/server/adapter/privacy.suite.adapter"
import { RefusalOf } from "@/server/adapter/refusal.suite.adapter"
import { S3HttpLayer } from "@/server/adapter/s3.bun.adapter"
import { Store, StoreReason } from "@/server/adapter/store.adapter"
import { StoreBunFrom } from "@/server/adapter/store.bun.adapter"
import { StoreSuite } from "@/server/adapter/store.suite.adapter"
import { WindowsMark } from "@/server/adapter/windows.bun.adapter"
import { CacheKind } from "@/server/config/cache.config"
import { DiskReason } from "@/server/entity/disk.entity"
import { DataFolder, DataPath, KeySourceName } from "@/shared/config/app.config"

import { Sample } from "./sample.bun"
import { AccountOf, Expose, Folder, IsPrivate, IsWindows, IsWritable, OnlyUser } from "./stage.bun"

it("makes PNG samples a browser can open", () => {
  for (const { body, key } of Sample.file.filter(({ key }) => key.endsWith(".png"))) {
    const png = Buffer.from(body)
    const at = png.indexOf("IDAT")
    const row = png.readUInt32BE(16) * 3 + 1
    const pixel = inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)))
    expect(pixel.length, key).toBe(row * png.readUInt32BE(20))
  }
})

it.effect(
  "reads stored bytes as they are, whatever other client the app has, and in whatever order they are made",
  () =>
    Effect.gen(function* () {
      const body = Bun.gzipSync(new TextEncoder().encode("a line of a log\n".repeat(50)))
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({ port: 0, fetch: () => new Response(body, { headers: { "content-encoding": "gzip" } }) })
        ),
        (open) => Effect.promise(() => open.stop(true))
      )
      class Stored extends Context.Service<Stored, HttpClient.HttpClient>()("find3r/test/Stored") {}
      class Asked extends Context.Service<Asked, HttpClient.HttpClient>()("find3r/test/Asked") {}
      const stored = Layer.effect(Stored, HttpClient.HttpClient).pipe(Layer.provide(S3HttpLayer))
      const asked = Layer.effect(Asked, HttpClient.HttpClient).pipe(Layer.provide(LinkHttpLayer))
      for (const both of [Layer.provideMerge(stored, asked), Layer.provideMerge(asked, stored)]) {
        const length = Effect.gen(function* () {
          const answer = yield* (yield* Stored).get(server.url)
          return (yield* answer.arrayBuffer).byteLength
        })
        expect(yield* Effect.provide(length, both)).toBe(body.byteLength)
      }
    }).pipe(Effect.scoped)
)

/** The suites the memory layers pass, against the real disk and key store. Run by `bun run test:live`. */

const fileLayer = Layer.unwrap(Effect.map(Folder, FileBunFrom))
const none = { masterKey: Option.none(), masterKeyFile: Option.none() }

DiskSuite("Bun", DiskBunLayer, HostBun)
FileSuite("Bun", fileLayer)
const storeIn = (directory: string) => StoreBunFrom(directory).pipe(Layer.provideMerge(FileBunFrom(directory)))

PlaceSuite("Bun", PlaceBunLayer, Folder)
StoreSuite("Bun", Layer.unwrap(Effect.map(Folder, storeIn)))
KeySuite("data file", KeyBunFrom({ ...none, keychain: false }).pipe(Layer.provide(fileLayer)), KeySourceName.DATA_FILE)
PrivacySuite(
  "Bun",
  PrivacyBunLayer,
  Effect.map(Folder, (folder) => ({
    path: (name: string) => join(folder, name),
    expose: (path: string, kind: PrivacyKind) =>
      Effect.andThen(
        Effect.promise(
          async () => void (kind === PrivacyKind.FOLDER ? await fs.mkdir(path) : await fs.writeFile(path, ""))
        ),
        Expose(path, kind)
      )
  }))
)

/** Who may do what, below a folder. Only POSIX says it in the mode. */
const modeOf = (directory: string, name: string) =>
  Effect.promise(async () => ((await fs.lstat(join(directory, name))).mode & 0o777).toString(8))
/** What most people have: whatever does not ask for less can be read by everybody. */
const usual = Effect.acquireRelease(
  Effect.sync(() => process.umask(0o022)),
  (before) => Effect.sync(() => process.umask(before))
)
const expectPrivate = Effect.fnUntraced(function* (directory: string, name: string, mode: string) {
  expect(yield* IsPrivate(join(directory, name)), name).toBe(true)
  if (!IsWindows) expect(yield* modeOf(directory, name), name).toBe(mode)
})
const expectOpen = Effect.fnUntraced(function* (directory: string, name: string, mode: string) {
  expect(yield* IsPrivate(join(directory, name)), name).toBe(false)
  if (!IsWindows) expect(yield* modeOf(directory, name), name).toBe(mode)
})

it.effect("shares nothing private, also in folders that are there already", () =>
  Effect.gen(function* () {
    yield* usual
    const disk = yield* Disk
    const directory = yield* Folder
    yield* Effect.promise(() => fs.mkdir(join(directory, "open")))
    yield* expectOpen(directory, "open", "755")
    yield* disk.makeFolder(directory, "open/one", { private: true })
    const look = Effect.gen(function* () {
      const [name = ""] = yield* Effect.promise(() => fs.readdir(join(directory, "open/one")))
      yield* expectPrivate(directory, `open/one/${name}`, "600")
      return new Uint8Array(1)
    })
    const input = { directory, size: 1, replace: null }
    const saved = yield* disk.save({ ...input, name: "open/one/a", private: true }, Stream.fromEffect(look))
    yield* expectPrivate(directory, "open/one/a", "600")
    for (const name of ["open", "open/one"]) yield* expectPrivate(directory, name, "700")

    // Whatever an app made of it, what is moved belongs to the user alone.
    yield* Expose(saved.path)
    yield* disk.move(saved, { directory, name: "b", locked: true })
    yield* expectPrivate(directory, "b", "400")
    expect(yield* IsWritable(join(directory, "b"))).toBe(false)
    yield* disk.move({ ...saved, path: join(directory, "b") }, { directory, name: "c" })
    yield* expectPrivate(directory, "c", "600")
    expect(yield* IsWritable(join(directory, "c"))).toBe(true)
    // The user's own downloads are as the user's settings say.
    yield* disk.save({ ...input, name: "mine/a" }, Stream.make(new Uint8Array(1)))
    yield* expectOpen(directory, "mine", "755")
    yield* expectOpen(directory, "mine/a", "644")
  }).pipe(Effect.scoped, Effect.provide(DiskBunLayer))
)

it.effect("leaves a new store empty until the first write, which makes the tables with its row", () =>
  Effect.gen(function* () {
    yield* usual
    const directory = yield* Folder
    const path = join(directory, DataPath.STORE)
    const size = () => Effect.promise(() => fs.stat(path).then((found) => found.size))
    yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* Store
        expect(yield* size()).toBe(0)
        expect(yield* store.record).toEqual(Option.none())
        yield* store.begin("record", [])
        expect(yield* store.record).toEqual(Option.some("record"))
        expect(yield* size()).toBeGreaterThan(0)
      }).pipe(Effect.provide(storeIn(directory)))
    )
  }).pipe(Effect.scoped)
)

it.effect("keeps the database private and across starts, and nothing of what was removed", () =>
  Effect.gen(function* () {
    yield* usual
    const directory = yield* Folder
    yield* Effect.gen(function* () {
      const store = yield* Store
      yield* store.begin("record", [
        { id: "a", sealed: "kept" },
        { id: "b", sealed: "gone-gone-gone" }
      ])
      yield* store.remove("b")
    }).pipe(Effect.provide(storeIn(directory)))
    yield* expectPrivate(directory, DataPath.STORE, "600")
    const byte = yield* Effect.promise(() => fs.readFile(join(directory, DataPath.STORE), "latin1"))
    expect(byte).not.toContain("gone-gone-gone")
    expect((yield* Effect.promise(() => fs.readdir(directory))).filter((name) => name.includes("-journal"))).toEqual([])
    yield* Effect.gen(function* () {
      const store = yield* Store
      expect([yield* store.record, yield* store.read("a")]).toEqual([Option.some("record"), Option.some("kept")])
    }).pipe(Effect.provide(storeIn(directory)))
  }).pipe(Effect.scoped)
)

it.effect("opens no database of another program, of a newer version or that is damaged, and leaves it as it is", () =>
  Effect.gen(function* () {
    const make = (change: string) => (path: string) => {
      const database = new Database(path)
      database.run(change)
      database.close()
    }
    const newer = make("PRAGMA application_id = 1181627250; PRAGMA user_version = 2; CREATE TABLE vault (id INTEGER)")
    const plant = [
      make("CREATE TABLE note (text TEXT)"),
      make("PRAGMA journal_mode = WAL; CREATE TABLE note (text TEXT)"),
      newer,
      make("PRAGMA journal_mode = WAL; PRAGMA application_id = 1181627250; CREATE TABLE vault (id INTEGER)"),
      (path: string) => writeFileSync(path, "not a database, and longer than its header would be ".repeat(40))
    ]
    for (const put of plant) {
      const directory = yield* Folder
      const path = join(directory, DataPath.STORE)
      put(path)
      const before = yield* Effect.promise(() => fs.readFile(path))
      const failed = yield* RefusalOf(Effect.scoped(Layer.build(storeIn(directory))))
      const reason = put === newer ? StoreReason.NEWER : StoreReason.CORRUPT
      expect(failed).toMatchObject({ _tag: "StoreError", reason })
      expect(yield* Effect.promise(() => fs.readFile(path))).toEqual(before)
    }

    // The other program may be in the middle of its work. Even closing such a database would move its log into it.
    const directory = yield* Folder
    const path = join(directory, DataPath.STORE)
    const other = yield* Effect.acquireRelease(
      Effect.sync(() => new Database(join(directory, "other.db"))),
      (database) => Effect.sync(() => database.close())
    )
    other.run("PRAGMA journal_mode = WAL; CREATE TABLE note (text TEXT); INSERT INTO note VALUES ('a')")
    const part = ["", "-wal"]
    const read = Effect.promise(() => Promise.all(part.map((end) => fs.readFile(path + end))))
    yield* Effect.promise(() =>
      Promise.all(part.map((end) => fs.copyFile(join(directory, `other.db${end}`), path + end)))
    )
    const [before, left] = [yield* read, (yield* Effect.promise(() => fs.readdir(directory))).toSorted()]
    const failed = yield* RefusalOf(Effect.scoped(Layer.build(storeIn(directory))))
    expect(failed).toMatchObject({ _tag: "StoreError", reason: StoreReason.CORRUPT })
    expect(yield* read).toEqual(before)
    expect((yield* Effect.promise(() => fs.readdir(directory))).toSorted()).toEqual(left)
  }).pipe(Effect.scoped)
)

CompressSuite("Bun", CompressBunLayer)

const cacheIn = (directory: string) => CacheBunFrom(directory).pipe(Layer.provide(FileBunFrom(directory)))
CacheSuite("Bun", Layer.unwrap(Effect.map(Folder, cacheIn)))

const cacheTotal = (database: Database) =>
  Schema.decodeUnknownSync(Schema.Struct({ size: Schema.Finite }))(
    database.query("SELECT total(size) AS size FROM entry").get()
  ).size

it.effect("opens the cache only when something asks for it", () =>
  Effect.gen(function* () {
    const directory = yield* Folder
    const path = join(directory, DataPath.CACHE)
    const exists = () =>
      Effect.promise(() =>
        fs.stat(path).then(
          () => true,
          () => false
        )
      )
    yield* Effect.scoped(
      Effect.gen(function* () {
        const cache = yield* Cache
        expect(yield* exists()).toBe(false)
        expect(yield* cache.size).toEqual(Option.some(0))
        expect(yield* exists()).toBe(true)
      }).pipe(Effect.provide(cacheIn(directory)))
    )
  }).pipe(Effect.scoped)
)

it.effect("keeps the cache private and across starts, and wipes a remote that goes", () =>
  Effect.gen(function* () {
    yield* usual
    const directory = yield* Folder
    const read = Effect.promise(() => fs.readFile(join(directory, DataPath.CACHE), "latin1"))
    const row = (fill: number, remote: string, text: string) => ({
      place: new Uint8Array(32).fill(fill),
      remote,
      kind: CacheKind.LISTING,
      used: 1,
      sealed: new TextEncoder().encode(text)
    })
    yield* Effect.gen(function* () {
      const cache = yield* Cache
      yield* cache.write(row(1, "one", "kept"))
      yield* cache.write(row(2, "two", "gone-gone-gone"))
      expect(yield* read).toContain("gone-gone-gone")
      yield* cache.clear("two")
      expect(yield* read).not.toContain("gone-gone-gone")
    }).pipe(Effect.provide(cacheIn(directory)))
    yield* expectPrivate(directory, DataPath.CACHE, "600")
    const kept = Effect.flatMap(Cache, (cache) => cache.read(new Uint8Array(32).fill(1)))
    expect(Option.isSome(yield* Effect.provide(kept, cacheIn(directory)))).toBe(true)
  }).pipe(Effect.scoped)
)

it.effect("empties the cache once for each who asks, and goes on with the file that is there", () =>
  Effect.gen(function* () {
    const directory = yield* Folder
    const place = new Uint8Array(32).fill(1)
    yield* Effect.gen(function* () {
      const cache = yield* Cache
      yield* Effect.all([cache.renew, cache.renew, cache.renew], { concurrency: "unbounded" })
      yield* cache.write({ place, remote: "one", kind: CacheKind.PREVIEW, used: 1, sealed: Uint8Array.of(1) })
    }).pipe(Effect.provide(cacheIn(directory)))
    // Read by another start, so it is in the file and not in one that nobody can open again.
    const kept = Effect.flatMap(Cache, (cache) => cache.read(place))
    expect(Option.isSome(yield* Effect.provide(kept, cacheIn(directory)))).toBe(true)
  }).pipe(Effect.scoped)
)

it.effect("makes a cache anew that is damaged or has another format, at the start and later", () =>
  Effect.gen(function* () {
    const make = (change: string) => (path: string) => {
      const database = new Database(path)
      database.run(change)
      database.close()
    }
    const plant = [
      make("CREATE TABLE note (text TEXT)"),
      make("PRAGMA application_id = 1177764657; PRAGMA user_version = 2; CREATE TABLE entry (place INTEGER)"),
      (path: string) => writeFileSync(path, "not a database, and longer than its header would be ".repeat(40))
    ]
    const place = new Uint8Array(32).fill(1)
    const works = Effect.gen(function* () {
      const cache = yield* Cache
      yield* cache.write({ place, remote: "one", kind: CacheKind.PREVIEW, used: 1, sealed: Uint8Array.of(1) })
      expect(yield* cache.read(place)).toEqual(Option.some(Uint8Array.of(1)))
    })
    for (const put of plant) {
      const directory = yield* Folder
      put(join(directory, DataPath.CACHE))
      yield* Effect.provide(works, cacheIn(directory))
    }

    const directory = yield* Folder
    yield* Effect.gen(function* () {
      yield* works
      const cache = yield* Cache
      // Longer than what SQLite holds in memory, so that it has to read the damaged part.
      const sealed = new Uint8Array(6 * 1024 * 1024)
      yield* cache.write({ place, remote: "one", kind: CacheKind.PREVIEW, used: 1, sealed })
      writeFileSync(join(directory, DataPath.CACHE), "x".repeat(8 * 1024 * 1024))
      expect(yield* cache.read(place)).toEqual(Option.none())
      yield* works
    }).pipe(Effect.provide(cacheIn(directory)))
  }).pipe(Effect.scoped, Effect.provideService(Logger.CurrentLoggers, new Set()))
)

it.effect("loads the cache totals on start and trims an over-limit cache in one pass", () =>
  Effect.gen(function* () {
    const directory = yield* Folder
    const place = (n: number) => {
      const byte = new Uint8Array(32)
      new DataView(byte.buffer).setUint32(0, n)
      return byte
    }
    const row = (n: number, used: number) => ({
      place: place(n),
      remote: "one",
      kind: CacheKind.PREVIEW,
      used,
      sealed: new Uint8Array(100).fill(n & 255)
    })
    yield* Effect.gen(function* () {
      const cache = yield* Cache
      for (let n = 0; n < 100; n++) yield* cache.write(row(n, n))
      yield* cache.drop(place(0))
      expect(yield* cache.size).toEqual(Option.some(9_900))
    }).pipe(Effect.provide(cacheIn(directory)))

    // A new start must know what the rows take without scanning them for every later write.
    yield* Effect.gen(function* () {
      const cache = yield* Cache
      expect(yield* cache.size).toEqual(Option.some(9_900))
      expect(yield* cache.trim([CacheKind.PREVIEW], 250)).toBe(9_700)
      expect(yield* cache.size).toEqual(Option.some(200))
      expect(yield* cache.read(place(96))).toEqual(Option.none())
      expect(yield* cache.read(place(97))).toEqual(Option.none())
      expect(Option.isSome(yield* cache.read(place(98)))).toBe(true)
      expect(Option.isSome(yield* cache.read(place(99)))).toBe(true)
      expect(yield* cache.trim([CacheKind.PREVIEW], 250)).toBe(0)
    }).pipe(Effect.provide(cacheIn(directory)))
  }).pipe(Effect.scoped)
)

it.effect("keeps cache totals exact after a failed write and with concurrent writes and renews", () =>
  Effect.gen(function* () {
    const directory = yield* Folder
    const path = join(directory, DataPath.CACHE)
    const place = (n: number) => {
      const byte = new Uint8Array(32)
      new DataView(byte.buffer).setUint32(0, n)
      return byte
    }
    const row = (n: number, used: number) => ({
      place: place(n),
      remote: "one",
      kind: CacheKind.PREVIEW,
      used,
      sealed: new Uint8Array(100).fill(n & 255)
    })
    yield* Effect.gen(function* () {
      const cache = yield* Cache
      yield* cache.write(row(1, 1))
      yield* cache.write(row(2, 2))
      expect(yield* cache.size).toEqual(Option.some(200))

      const refuse = new Database(path)
      try {
        refuse.run("CREATE TRIGGER refuse BEFORE INSERT ON entry BEGIN SELECT RAISE(ABORT, 'full'); END")
      } finally {
        refuse.close()
      }
      yield* cache.write(row(3, 3))
      expect(yield* cache.size).toEqual(Option.some(200))
      expect(yield* cache.trim([CacheKind.PREVIEW], 150)).toBe(100)
      expect(yield* cache.size).toEqual(Option.some(100))
      const allow = new Database(path)
      try {
        allow.run("DROP TRIGGER refuse")
      } finally {
        allow.close()
      }
      yield* cache.write(row(3, 3))
      expect(yield* cache.size).toEqual(Option.some(200))

      yield* Effect.all(
        Array.from({ length: 40 }, (_, index) => cache.write(row(10 + index, 10 + index))),
        { concurrency: "unbounded" }
      )
      expect(yield* cache.size).toEqual(Option.some(4_200))
      const raw = new Database(path, { readonly: true })
      try {
        expect(cacheTotal(raw)).toBe(4_200)
      } finally {
        raw.close()
      }
      expect(yield* cache.trim([CacheKind.PREVIEW], 0)).toBe(4_200)
      expect(yield* cache.size).toEqual(Option.some(0))

      yield* Effect.all([cache.renew, ...Array.from({ length: 5 }, (_, index) => cache.write(row(100 + index, 1)))], {
        concurrency: "unbounded"
      })
      const left = Option.getOrElse(yield* cache.size, () => 0)
      const check = new Database(path, { readonly: true })
      try {
        expect(left).toBe(cacheTotal(check))
      } finally {
        check.close()
      }
      // One renewal at the end leaves a cache that works from exact totals.
      yield* cache.renew
      yield* cache.write(row(200, 1))
      expect(yield* cache.trim([CacheKind.PREVIEW], 0)).toBe(100)
      expect(yield* cache.size).toEqual(Option.some(0))
    }).pipe(Effect.provide(cacheIn(directory)))
  }).pipe(Effect.scoped, Effect.provideService(Logger.CurrentLoggers, new Set()))
)

it.effect("closes a data directory that was open to others", () =>
  Effect.gen(function* () {
    yield* usual
    const directory = yield* Folder
    const [inner, own] = [
      Object.values(DataFolder),
      [DataPath.STORE, DataPath.VAULT, DataPath.MASTER_KEY, DataPath.DESK, DataPath.LOCK]
    ]
    yield* Effect.promise(async () => {
      for (const name of inner) {
        await fs.mkdir(join(directory, name))
        await fs.writeFile(join(directory, name, "old"), "")
      }
      for (const name of [...own, "note.txt"]) await fs.writeFile(join(directory, name), "")
    })
    yield* Effect.flatMap(File, (file) => file.lock).pipe(Effect.provide(FileBunFrom(directory)))
    for (const name of inner) {
      yield* expectPrivate(directory, name, "700")
      // On Windows a closed folder keeps nobody from what is in it, so that must be closed as well.
      if (IsWindows) expect(yield* AccountOf(join(directory, name, "old")), name).toEqual(yield* OnlyUser)
    }
    for (const name of own) yield* expectPrivate(directory, name, "600")
    // The user chose the folder itself, and this file is not ours.
    yield* expectOpen(directory, ".", "755")
    yield* expectOpen(directory, "note.txt", "644")
  }).pipe(Effect.scoped)
)

// SQLite would open such a file for reading only, and then its exclusive lock keeps nobody out.
it.effect("does not start over a lock file that it may not write", () =>
  Effect.gen(function* () {
    const directory = yield* Folder
    const path = join(directory, DataPath.LOCK)
    const lock = Effect.flatMap(File, (file) => file.lock).pipe(Effect.scoped, Effect.provide(FileBunFrom(directory)))
    // Read-only and open to others, as from a backup. It is made private like everything else, and with that writable.
    yield* Effect.promise(() => fs.writeFile(path, ""))
    yield* Effect.promise(() => fs.chmod(path, 0o444))
    yield* lock
    expect([yield* IsPrivate(path), yield* IsWritable(path)]).toEqual([true, true])

    // Private already, so nothing touches it. No mode keeps the superuser out.
    if (process.getuid?.() === 0) return
    yield* Effect.promise(() => fs.chmod(path, 0o400))
    const code = IsWindows ? "EPERM" : "EACCES"
    expect(yield* RefusalOf(lock)).toMatchObject({
      reason: FileReason.WRITE,
      name: DataPath.LOCK,
      detail: `Cannot write ${DataPath.LOCK}: ${code}`
    })
    // It starts once the file is writable, so the failure has left nothing behind.
    yield* Effect.promise(() => fs.chmod(path, 0o600))
    yield* lock
  }).pipe(Effect.scoped)
)

// Older versions hold the second lock only, and so does a helper that hangs while it ends.
it.effect("gives up on a holder that has left and does not end, and leaves nothing locked", () =>
  Effect.gen(function* () {
    const directory = yield* Folder
    const file = yield* Effect.provide(File, FileFrom(directory, 200).pipe(Layer.provide(PrivacyBunLayer)))
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* file.lock
        yield* file.leave
        const next = yield* Effect.provide(File, FileFrom(directory, 200).pipe(Layer.provide(PrivacyBunLayer)))
        expect((yield* RefusalOf(Effect.scoped(next.lock))).reason).toBe(FileReason.LOCKED)
      })
    )
    yield* Effect.scoped(file.lock)
    for (const name of [DataPath.LIVE, DataPath.LOCK]) expect(yield* IsPrivate(join(directory, name))).toBe(true)
  }).pipe(TestClock.withLive, Effect.scoped)
)

/** A system on which only somebody else may change who can read a file. */
const denied = Layer.effect(
  Privacy,
  Effect.map(Privacy, (privacy) =>
    Privacy.of({ ...privacy, close: (path) => Effect.fail(new PrivacyError({ path, code: PrivacyCode.DENIED })) })
  )
).pipe(Layer.provide(PrivacyBunLayer))

it.effect("says how to close a key file that belongs to somebody else, and starts all the same", () =>
  Effect.gen(function* () {
    yield* usual
    const directory = join(yield* Folder, "it's here")
    const key = join(directory, DataPath.MASTER_KEY)
    yield* Effect.promise(async () => {
      await fs.mkdir(directory)
      await fs.writeFile(key, "", { mode: 0o644 })
      await fs.writeFile(join(directory, DataPath.VAULT), "", { mode: 0o644 })
    })
    const said: string[] = []
    const logger = Logger.layer([
      Logger.make(({ logLevel, message }) => void said.push(`${logLevel} ${String(message)}`))
    ])
    const start = (privacy: Layer.Layer<Privacy>) =>
      Effect.flatMap(File, (file) => file.lock).pipe(
        Effect.scoped,
        Effect.provide([FileFrom(directory).pipe(Layer.provide(privacy)), logger])
      )
    yield* start(denied)
    const real = yield* Effect.promise(() => fs.realpath(key))
    expect(said).toEqual([expect.stringMatching(/^Warn The master key is open to other users or groups/)])
    if (IsWindows) {
      const command = said[0]?.split("administrator: ")[1] ?? ""
      expect(command).toContain(`takeown /F "${real}" && icacls "${real}" /reset && `)
      // It does what it says, in the shell that administrators have.
      const file = join(directory, "repair.cmd")
      yield* Effect.promise(() => fs.writeFile(file, `@${command}\r\n`))
      expect((yield* Effect.promise(() => Bun.$`cmd.exe /c ${file}`.quiet().nothrow())).exitCode).toBe(0)
      expect(yield* IsPrivate(key)).toBe(true)
    } else {
      const quoted = `'${real.replace("'", String.raw`'\''`)}'`
      expect(said[0]).toContain(`chown ${process.getuid?.()} ${quoted} && chmod 600 ${quoted}`)
    }
    // It is quiet once the file is closed.
    yield* start(PrivacyBunLayer)
    expect(said).toHaveLength(1)
    yield* expectPrivate(directory, DataPath.MASTER_KEY, "600")
  }).pipe(Effect.scoped)
)

it.effect("uses no key on Windows that others may read or that a link leads to, and tells of it elsewhere", () =>
  Effect.gen(function* () {
    yield* usual
    const [directory, other] = [yield* Folder, yield* Folder]
    const [path, target] = [join(directory, DataPath.MASTER_KEY), join(other, "key")]
    const content = "ab".repeat(32)
    const said: string[] = []
    const logger = Logger.layer([Logger.make(({ message }) => void said.push(String(message)))])
    /** Starts over this directory and reads the key, as the first start and every later one do. */
    const start = (privacy: Layer.Layer<Privacy>) => {
      const file = FileFrom(directory).pipe(Layer.provide(privacy))
      const key = KeyBunFrom({ ...none, keychain: false }).pipe(Layer.provideMerge(file))
      return Effect.gen(function* () {
        yield* (yield* File).lock
        return Option.isSome(yield* (yield* KeySource).read(KeySourceName.DATA_FILE))
      }).pipe(Effect.scoped, Effect.provide([key, logger]))
    }
    const refused = { reason: KeyReason.UNAVAILABLE, source: KeySourceName.DATA_FILE }

    yield* Effect.promise(() => fs.writeFile(path, content))
    if (IsWindows) {
      const detail = expect.stringMatching(/^master\.key is open to other users or groups/)
      expect(yield* RefusalOf(start(denied))).toMatchObject({ ...refused, detail })
    } else expect(yield* start(denied)).toBe(true)
    expect(said).toEqual([expect.stringContaining("Run this as an administrator: ")])
    // Once it could be closed, it is a key like any other.
    expect(yield* start(PrivacyBunLayer)).toBe(true)
    expect(said).toHaveLength(1)

    yield* Effect.promise(async () => {
      await fs.rename(path, target)
      await fs.symlink(target, path)
    })
    if (IsWindows) {
      const detail = expect.stringMatching(/^master\.key only leads to another file/)
      expect(yield* RefusalOf(start(PrivacyBunLayer))).toMatchObject({ ...refused, detail })
    } else expect(yield* start(PrivacyBunLayer)).toBe(true)
    expect(said).toHaveLength(1)
    // Nobody changes what a link leads to, but it does not stay unsaid.
    yield* Expose(target)
    yield* Effect.exit(start(PrivacyBunLayer))
    expect(said).toHaveLength(2)
    expect(yield* IsPrivate(target)).toBe(false)
  }).pipe(Effect.scoped)
)

it.effect("adds to a private journal, also when it vanishes right before", () =>
  Effect.gen(function* () {
    yield* usual
    const directory = yield* Folder
    const path = join(directory, "job/a")
    const file = yield* File.pipe(Effect.provide(FileBunFrom(directory)))
    yield* file.append("job/a", "old")
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const open = fs.open
        return vi.spyOn(fs, "open").mockImplementationOnce(async (...input) => {
          await fs.unlink(path)
          return await open(...input)
        })
      }),
      (spy) => Effect.sync(() => spy.mockRestore())
    )
    yield* file.append("job/a", "ไทย")
    yield* file.append("job/a", " and more")
    expect(yield* file.read("job/a")).toEqual(Option.some("ไทย and more"))
    yield* expectPrivate(directory, "job/a", "600")
  }).pipe(Effect.scoped)
)

/** Does through a handle of Node what `WindowsMark` does, so that every system checks what surrounds it. */
const withHandle = async <A>(path: string, work: (handle: fs.FileHandle, id: string) => Promise<A>) => {
  const handle = await fs.open(path, "r")
  try {
    const { dev, ino } = await handle.stat({ bigint: true })
    return await work(handle, `${dev} ${ino}`)
  } finally {
    await handle.close()
  }
}
const lockMark: LockMark = IsWindows
  ? WindowsMark
  : {
      take: (path) =>
        withHandle(path, async (handle, id) => {
          await handle.chmod(0o600)
          return id
        }),
      restore: (path, id) =>
        withHandle(path, async (handle, now) => {
          if (now === id) await handle.chmod(0o400)
        })
    }

it.effect("locks a file again that it could not replace, but never another that took its name", () =>
  Effect.gen(function* () {
    const directory = yield* Folder
    const [path, temporary] = [join(directory, "a"), join(directory, "new")]
    /** Another program gives the name to a file of its own at one of these moments, or never. */
    const Moment = { NEVER: "never", TAKE: "take", CHECK: "check", RESTORE: "restore" } as const
    for (const moment of Object.values(Moment)) {
      yield* Effect.promise(async () => {
        await fs.writeFile(temporary, "new")
        await fs.writeFile(path, "old")
        await fs.chmod(path, 0o400)
        const arrive = async (now: string, mode: number) => {
          if (now !== moment) return
          // The first one stays under another name, so that its number is not given again.
          const kept = join(directory, `kept-${moment}`)
          await fs.rename(path, kept)
          await fs.chmod(kept, 0o600)
          await fs.writeFile(path, "other")
          await fs.chmod(path, mode)
        }
        let look = 0
        const place = PlaceOverFrom({
          take: async (at) => {
            await arrive(Moment.TAKE, 0o400)
            return await lockMark.take(at)
          },
          restore: async (at, id) => {
            await arrive(Moment.RESTORE, 0o600)
            await lockMark.restore(at, id)
          }
        })
        // It looks once before it takes the mark away, and again before it moves.
        const placed = place(temporary, path, async () => {
          if (++look < 2) return
          await arrive(Moment.CHECK, 0o600)
          throw new Error("changed")
        })
        await expect(placed).rejects.toThrow("changed")
      })
      expect(yield* Effect.promise(() => fs.readFile(path, "utf8"))).toBe(moment === Moment.NEVER ? "old" : "other")
      // Each is as it was, or as the other program made it.
      expect(yield* IsWritable(path), moment).toBe(moment === Moment.CHECK || moment === Moment.RESTORE)
      yield* Effect.promise(() => fs.chmod(path, 0o600))
    }
    yield* Effect.promise(async () => {
      await fs.chmod(path, 0o400)
      await PlaceOver(temporary, path)
    })
    expect(yield* Effect.promise(() => fs.readFile(path, "utf8"))).toBe("new")
    expect(yield* IsWritable(path)).toBe(true)
  }).pipe(Effect.scoped)
)

it.effect("takes no key file that is over the limit or has more behind the key", () =>
  Effect.gen(function* () {
    const directory = yield* Folder
    const path = join(directory, DataPath.MASTER_KEY)
    const file = FileBunFrom(directory)
    const read = Effect.gen(function* () {
      yield* (yield* File).lock
      return Option.isSome(yield* (yield* KeySource).read(KeySourceName.DATA_FILE))
    }).pipe(Effect.scoped, Effect.provide(KeyBunFrom({ ...none, keychain: false }).pipe(Layer.provideMerge(file))))
    const key = "ab".repeat(32)
    yield* Effect.promise(() => fs.writeFile(path, key.padEnd(SecretSize, "\n")))
    expect(yield* read).toBe(true)
    const refused = { reason: KeyReason.INVALID, source: KeySourceName.DATA_FILE }
    const long = key.padEnd(SecretSize + 1, "\n")
    for (const content of [`${key.padEnd(SecretSize - 1, "\n")}x`, long, `${long}x`, long.repeat(100)]) {
      yield* Effect.promise(() => fs.writeFile(path, content))
      expect(yield* RefusalOf(read), String(content.length)).toMatchObject(refused)
    }
  }).pipe(Effect.scoped)
)

it.effect("stores no key on a disk that cannot keep others out", () =>
  Effect.gen(function* () {
    const directory = yield* Folder
    const open = Layer.effect(
      Privacy,
      Effect.map(Privacy, (privacy) =>
        Privacy.of({
          ...privacy,
          create: (path, kind) =>
            kind === PrivacyKind.FILE
              ? Effect.fail(new PrivacyError({ path, code: PrivacyCode.OPEN }))
              : privacy.create(path, kind)
        })
      )
    ).pipe(Layer.provide(PrivacyBunLayer))
    const key = KeyBunFrom({ ...none, keychain: false }).pipe(Layer.provide(FileFrom(directory)), Layer.provide(open))
    const error = yield* RefusalOf(
      Effect.flatMap(KeySource, (source) => source.create(KeySourceName.DATA_FILE)).pipe(Effect.provide(key))
    )
    expect(error.reason).toBe(KeyReason.UNAVAILABLE)
    expect(yield* Effect.promise(() => fs.readdir(directory))).toEqual([])
  }).pipe(Effect.scoped)
)

const text = (value: string) => Stream.make(new TextEncoder().encode(value))

it.effect("replaces a file that another program has open for a moment, and gives up on one that stays open", () =>
  Effect.gen(function* () {
    const disk = yield* Disk
    const directory = yield* Folder
    const path = join(directory, "a")
    const old = yield* disk.save({ directory, name: "a", size: 3, replace: null }, text("old"))
    const reader = yield* Effect.promise(() => fs.open(path, "r"))
    setTimeout(() => void reader.close(), 150)
    const next = yield* disk.save({ directory, name: "a", size: 4, replace: old }, text("next"))
    expect(yield* Effect.promise(() => fs.readFile(path, "utf8"))).toBe("next")

    const holder = yield* Effect.acquireRelease(
      Effect.promise(() => fs.open(path, "r")),
      (handle) => Effect.promise(() => handle.close())
    )
    const last = yield* Effect.exit(disk.save({ directory, name: "a", size: 4, replace: next }, text("last")))
    expect(yield* Effect.promise(() => fs.readFile(path, "utf8"))).toBe(IsWindows ? "next" : "last")
    expect(yield* Effect.promise(() => fs.readdir(directory))).toEqual(["a"])
    if (IsWindows) expect(yield* RefusalOf(last)).toMatchObject({ reason: DiskReason.DENIED })
    // Reading on is no concern of the one who replaced it.
    expect(yield* Effect.promise(() => holder.readFile("utf8"))).toBe("next")
  }).pipe(Effect.scoped, Effect.provide(DiskBunLayer))
)

it.effect("follows no link while it reads, walks or saves", () =>
  Effect.gen(function* () {
    const disk = yield* Disk
    const [directory, other] = [yield* Folder, yield* Folder]
    const mine = yield* disk.save({ directory: other, name: "mine", size: 1, replace: null }, text("1"))
    yield* Effect.promise(async () => {
      await fs.symlink(mine.path, join(directory, "file"))
      await fs.symlink(other, join(directory, "folder"), "junction")
    })
    const link = { ...mine, path: join(directory, "file") }
    const read = Stream.runDrain(disk.read(link, { start: 0, end: 0 }))
    expect((yield* RefusalOf(read)).reason).toBe(DiskReason.UNSAFE)
    expect((yield* Stream.runCollect(disk.walk(directory))).map(({ folder }) => folder)).toEqual([true])
    const out = disk.save({ directory, name: "folder/a", size: 1, replace: null }, text("1"))
    expect((yield* RefusalOf(out)).reason).toBe(DiskReason.UNSAFE)
    // A link is moved as the link it is, whatever it leads to.
    for (const file of yield* disk.child(directory)) {
      yield* disk.move(file, { directory, name: `kept-${file.name}` })
      const aim = yield* Effect.promise(() => fs.lstat(join(directory, `kept-${file.name}`)))
      expect(aim.isSymbolicLink()).toBe(true)
    }
    expect(yield* disk.digest(mine)).toHaveLength(64)
  }).pipe(Effect.scoped, Effect.provide(DiskBunLayer))
)

it.effect("works below a path longer than 260 characters", () =>
  Effect.gen(function* () {
    const disk = yield* Disk
    const directory = yield* Folder
    const folder = Array.from({ length: 6 }, (_, index) => `${index}`.repeat(50)).join("/")
    const input = { directory, size: 1, replace: null, private: true, foreign: true }
    const saved = yield* disk.save({ ...input, name: `${folder}/ไฟล์.txt` }, text("1"))
    yield* expectPrivate(directory, `${folder}/ไฟล์.txt`, "600")
    yield* disk.move(saved, { directory, name: `${folder}/moved.txt`, locked: true })
    const [moved] = yield* disk.exist(directory, [`${folder}/moved.txt`])
    expect(moved).toMatchObject({ size: 1, modifiedEpoch: saved.modifiedEpoch })
    if (moved) yield* disk.remove(moved)
    expect(yield* disk.exist(directory, [`${folder}/moved.txt`])).toEqual([])
  }).pipe(Effect.scoped, Effect.provide(DiskBunLayer))
)

it.effect("tells Windows that a file came from elsewhere, and records the time after that", () =>
  Effect.gen(function* () {
    const disk = yield* Disk
    const directory = yield* Folder
    const input = { directory, size: 5, replace: null }
    const given = yield* disk.save({ ...input, name: "given.txt", foreign: true }, text("hello"))
    yield* disk.save({ ...input, name: "own.txt" }, text("hello"))
    expect((yield* disk.child(directory)).map(({ name, size }) => [name, size])).toEqual([
      ["given.txt", 5],
      ["own.txt", 5]
    ])
    expect(yield* disk.digest(given)).toHaveLength(64)
    if (!IsWindows) return
    yield* disk.move(given, { directory, name: "moved.txt", locked: true })
    const markOf = (name: string) =>
      Effect.promise(() => fs.readFile(join(directory, `${name}:Zone.Identifier`), "utf8").catch(() => ""))
    expect(yield* markOf("moved.txt")).toBe("[ZoneTransfer]\r\nZoneId=3\r\n")
    expect(yield* markOf("own.txt")).toBe("")
  }).pipe(Effect.scoped, Effect.provide(DiskBunLayer))
)

if (IsWindows) {
  it.effect("takes back what belongs to somebody else, or is closed only through the folder above", () =>
    Effect.gen(function* () {
      const privacy = yield* Privacy
      const folder = join(yield* Folder, "own")
      yield* privacy.create(folder, PrivacyKind.FOLDER)
      for (const kind of Object.values(PrivacyKind)) {
        const path = join(folder, kind)
        yield* privacy.create(path, kind)
        // `S-1-5-32-545` are all users of this computer. The list stays as it is.
        for (const change of [["/setowner", "*S-1-5-32-545"], ["/inheritance:e"]]) {
          yield* Effect.promise(() => Bun.$`icacls ${path} ${change}`.quiet())
          expect(yield* AccountOf(path), change[0]).toEqual(yield* OnlyUser)
          expect(yield* privacy.isClosed(path), change[0]).toBe(false)
          if (kind === PrivacyKind.FILE) expect((yield* RefusalOf(privacy.read(path))).code).toBe(PrivacyCode.OPEN)
          yield* privacy.close(path, kind)
          expect(yield* privacy.isClosed(path), change[0]).toBe(true)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(PrivacyBunLayer))
  )

  // This is why `PlaceOver` closes its handle first. Should it fail one day, the handle can stay open over the move.
  it.effect("moves nothing over a file while a handle is open that could only change its marks", () =>
    Effect.gen(function* () {
      const directory = yield* Folder
      const [path, temporary] = [join(directory, "a"), join(directory, "new")]
      yield* Effect.promise(async () => {
        await fs.writeFile(path, "old")
        await fs.writeFile(temporary, "new")
      })
      const kernel = dlopen("kernel32.dll", {
        CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
        CloseHandle: { args: ["u64"], returns: "i32" }
      }).symbols
      yield* Effect.scoped(
        Effect.gen(function* () {
          // FILE_WRITE_ATTRIBUTES, shared for reading, writing and deleting, OPEN_EXISTING
          yield* Effect.acquireRelease(
            Effect.sync(() => kernel.CreateFileW(Buffer.from(`${path}\0`, "utf16le"), 0x100, 7, null, 3, 0, 0)),
            (handle) => Effect.sync(() => kernel.CloseHandle(handle))
          )
          const moved = yield* Effect.promise(() => fs.rename(temporary, path).then(() => "moved", CodeOf))
          expect(moved).toMatch(/^(?:EPERM|EACCES|EBUSY)$/)
        })
      )
      yield* Effect.promise(() => fs.rename(temporary, path))
      expect(yield* Effect.promise(() => fs.readFile(path, "utf8"))).toBe("new")
    }).pipe(Effect.scoped)
  )

  it.effect("another program of Windows sees the same access list", () =>
    Effect.gen(function* () {
      const disk = yield* Disk
      const directory = yield* disk.temporary
      yield* disk.save({ directory, name: "a", size: 1, replace: null, private: true }, text("1"))
      for (const path of [directory, join(directory, "a")]) {
        expect(yield* AccountOf(path)).toEqual(yield* OnlyUser)
      }
    }).pipe(Effect.scoped, Effect.provide(DiskBunLayer))
  )

  it.effect("reads and writes on a network share", () =>
    Effect.gen(function* () {
      const disk = yield* Disk
      const share = (yield* Folder).replace(/^([A-Za-z]):/, "\\\\localhost\\$1$")
      const saved = yield* disk.save({ directory: share, name: "photo/a", size: 1, replace: null }, text("1"))
      const file = yield* Stream.runCollect(disk.walk(join(share, "photo")))
      expect(file.map(({ name }) => name)).toEqual(["photo", "photo/a"])
      expect(yield* disk.digest(saved)).toHaveLength(64)
    }).pipe(Effect.scoped, Effect.provide(DiskBunLayer))
  )
}

// An SSH session cannot open the Keychain or the Credential Manager, and Linux has neither.
if (process.platform !== "linux" && process.env["SSH_CONNECTION"] === undefined) {
  /** Never the app's own item, which holds the key to real credentials. */
  const keychainItem = { service: "homelab.find3r.test", name: crypto.randomUUID() }
  it.effect("reads the key that an older version left in the password store, and writes none there", () =>
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => Bun.secrets.delete(keychainItem)))
      const key = yield* KeySource
      expect(yield* key.read(KeySourceName.KEYCHAIN)).toEqual(Option.none())
      expect((yield* RefusalOf(key.create(KeySourceName.KEYCHAIN))).reason).toBe(KeyReason.REFUSED)
      const value = Buffer.from(new Uint8Array(32).fill(7)).toString("base64")
      yield* Effect.promise(() => Bun.secrets.set({ ...keychainItem, value }))
      const found = Option.getOrThrow(yield* key.read(KeySourceName.KEYCHAIN))
      expect(Redacted.value(found)).toEqual(new Uint8Array(32).fill(7))
    }).pipe(
      Effect.scoped,
      Effect.provide(KeyBunFrom({ ...none, keychain: true, keychainItem }).pipe(Layer.provide(fileLayer)))
    )
  )
}
