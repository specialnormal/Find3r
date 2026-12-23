import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inflateSync } from "node:zlib"

import { expect, it } from "@effect/vitest"
import { Effect, Layer, Logger, Option, Stream } from "effect"
import { vi } from "vitest"

import { Disk } from "@/server/adapter/disk.adapter"
import { DiskBunLayer } from "@/server/adapter/disk.bun.adapter"
import { DiskSuite } from "@/server/adapter/disk.suite.adapter"
import { File } from "@/server/adapter/file.adapter"
import { FileBunFrom } from "@/server/adapter/file.bun.adapter"
import { FileSuite } from "@/server/adapter/file.suite.adapter"
import { KeyBunFrom } from "@/server/adapter/key.bun.adapter"
import { KeySuite } from "@/server/adapter/key.suite.adapter"
import { DataFolder, DataPath, KeySourceName } from "@/shared/config/app.config"

import { Sample } from "./sample.bun"

it("makes PNG samples a browser can open", () => {
  for (const { body, key } of Sample.file.filter(({ key }) => key.endsWith(".png"))) {
    const png = Buffer.from(body)
    const at = png.indexOf("IDAT")
    const row = png.readUInt32BE(16) * 3 + 1
    const pixel = inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)))
    expect(pixel.length, key).toBe(row * png.readUInt32BE(20))
  }
})

/** The suites the memory layers pass, against the real disk and Keychain. Run by `bun run test:live`. */

const folder = Effect.acquireRelease(
  Effect.promise(async () => fs.mkdtemp(join(await fs.realpath(tmpdir()), "find3r-live-"))),
  (directory) => Effect.promise(() => fs.rm(directory, { recursive: true, force: true }))
)
const fileLayer = Layer.unwrap(Effect.map(folder, FileBunFrom))
const none = { masterKey: Option.none(), masterKeyFile: Option.none() }

DiskSuite("Bun", DiskBunLayer)
FileSuite("Bun", fileLayer)
KeySuite("data file", KeyBunFrom({ ...none, keychain: false }).pipe(Layer.provide(fileLayer)), KeySourceName.DATA_FILE)

/** Who may do what, below a folder. */
const modeOf = (directory: string, name: string) =>
  Effect.promise(async () => ((await fs.lstat(join(directory, name))).mode & 0o777).toString(8))
/** What most people have: whatever does not ask for less can be read by everybody. */
const usual = Effect.acquireRelease(
  Effect.sync(() => process.umask(0o022)),
  (before) => Effect.sync(() => process.umask(before))
)

it.effect("shares nothing private, also in folders that are there already", () =>
  Effect.gen(function* () {
    yield* usual
    const disk = yield* Disk
    const directory = yield* folder
    yield* Effect.promise(() => fs.mkdir(join(directory, "open"), { mode: 0o755 }))
    yield* disk.makeFolder(directory, "open/one", { private: true })
    let early = ""
    const look = Effect.gen(function* () {
      const [name = ""] = yield* Effect.promise(() => fs.readdir(join(directory, "open/one")))
      early = yield* modeOf(directory, `open/one/${name}`)
      return new Uint8Array(1)
    })
    const input = { directory, size: 1, replace: null }
    const saved = yield* disk.save({ ...input, name: "open/one/a", private: true }, Stream.fromEffect(look))
    expect([early, yield* modeOf(directory, "open/one/a")]).toEqual(["600", "600"])
    expect([yield* modeOf(directory, "open"), yield* modeOf(directory, "open/one")]).toEqual(["700", "700"])

    // Whatever an app made of it, what is moved belongs to the user alone.
    yield* Effect.promise(() => fs.chmod(saved.path, 0o644))
    yield* disk.move(saved, { directory, name: "b", locked: true })
    expect(yield* modeOf(directory, "b")).toBe("400")
    yield* disk.move({ ...saved, path: join(directory, "b") }, { directory, name: "c" })
    expect(yield* modeOf(directory, "c")).toBe("600")
    // The user's own downloads are as the user's settings say.
    yield* disk.save({ ...input, name: "mine/a" }, Stream.make(new Uint8Array(1)))
    expect([yield* modeOf(directory, "mine"), yield* modeOf(directory, "mine/a")]).toEqual(["755", "644"])
  }).pipe(Effect.scoped, Effect.provide(DiskBunLayer))
)

it.effect("closes a data directory that was open to others", () =>
  Effect.gen(function* () {
    yield* usual
    const directory = yield* folder
    const [inner, own] = [
      Object.values(DataFolder),
      [DataPath.VAULT, DataPath.MASTER_KEY, DataPath.DESK, DataPath.LOCK]
    ]
    yield* Effect.promise(async () => {
      await fs.chmod(directory, 0o755)
      for (const name of inner) await fs.mkdir(join(directory, name))
      for (const name of own) await fs.writeFile(join(directory, name), "")
      await fs.writeFile(join(directory, "note.txt"), "")
    })
    yield* Effect.flatMap(File, (file) => file.lock).pipe(Effect.provide(FileBunFrom(directory)))
    for (const name of inner) expect(yield* modeOf(directory, name), name).toBe("700")
    for (const name of own) expect(yield* modeOf(directory, name), name).toBe("600")
    // The user chose the folder itself, and this file is not ours.
    expect([yield* modeOf(directory, "."), yield* modeOf(directory, "note.txt")]).toEqual(["755", "644"])
  }).pipe(Effect.scoped)
)

it.effect("says how to close a key file that belongs to somebody else, and starts all the same", () =>
  Effect.gen(function* () {
    yield* usual
    const directory = join(yield* folder, "it's here")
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
    const start = Effect.flatMap(File, (file) => file.lock).pipe(
      Effect.scoped,
      Effect.provide([FileBunFrom(directory), logger])
    )
    // Only the owner may change who can read a file.
    const chmod = vi.spyOn(fs, "chmod").mockRejectedValue(Object.assign(new Error(), { code: "EPERM" }))
    yield* Effect.ensuring(
      start,
      Effect.sync(() => chmod.mockRestore())
    )
    const real = yield* Effect.promise(() => fs.realpath(key))
    const quoted = `'${real.replace("'", String.raw`'\''`)}'`
    expect(said).toEqual([expect.stringMatching(/^Warn The master key is open to other users or groups/)])
    expect(said[0]).toContain(`chown ${process.getuid?.()} ${quoted} && chmod 600 ${quoted}`)
    // It is quiet once the file is closed.
    yield* start
    expect(said).toHaveLength(1)
    expect(yield* modeOf(directory, DataPath.MASTER_KEY)).toBe("600")
  }).pipe(Effect.scoped)
)

// An SSH session cannot open the Keychain, and Linux has none.
if (process.platform === "darwin" && process.env["SSH_CONNECTION"] === undefined) {
  /** Never the app's own item, which holds the key to real credentials. */
  const keychainItem = { service: "homelab.find3r.test", name: crypto.randomUUID() }
  const cleaned = Layer.effectDiscard(Effect.addFinalizer(() => Effect.promise(() => Bun.secrets.delete(keychainItem))))
  KeySuite(
    "Keychain",
    KeyBunFrom({ ...none, keychain: true, keychainItem }).pipe(Layer.provide(fileLayer), Layer.merge(cleaned)),
    KeySourceName.KEYCHAIN
  )
}
