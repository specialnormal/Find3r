import { join, resolve } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, FileSystem, Schema } from "effect"

import { RunIn } from "./git.bun"
import { MarkOf, NativeError, NativeLock, SumProblem, type Library } from "./native"

/** Fetches the C libraries of `edge/service/native/lock.json` beside it, unless they are there already. */
const folder = resolve(import.meta.dirname, "../edge/service/native")
const Place = { LOCK: join(folder, "lock.json"), VENDOR: join(folder, "vendor") } as const
/** Not the one of Git, which stands before it in the search path of a shell and takes `C:` for a computer. */
const Tar = process.platform === "win32" ? "C:\\Windows\\System32\\tar.exe" : "tar"

const fetchOne = Effect.fnUntraced(function* (library: Library) {
  const system = yield* FileSystem.FileSystem
  const home = join(Place.VENDOR, library.folder)
  const mark = join(home, ".find3r")
  const found = yield* system.readFileString(mark).pipe(Effect.orElseSucceed(() => ""))
  if (found === MarkOf(library)) return yield* Console.log(`${library.name} ${library.version} is there.`)
  const byte = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(library.url, { signal })
      if (!response.ok) throw new Error(`status ${response.status}`)
      return new Uint8Array(await response.arrayBuffer())
    },
    catch: (cause) => new NativeError({ message: `Cannot fetch ${library.name}: ${String(cause)}` })
  }).pipe(Effect.timeout("2 minutes"), Effect.retry({ times: 3 }))
  const problem = SumProblem(library, new Bun.CryptoHasher("sha256").update(byte).digest("hex"))
  if (problem) return yield* new NativeError({ message: problem })
  const archive = join(Place.VENDOR, library.url.slice(library.url.lastIndexOf("/") + 1))
  yield* system.remove(home, { recursive: true, force: true })
  yield* system.writeFile(archive, byte)
  yield* RunIn(Place.VENDOR, Tar, "-xf", archive)
  yield* system.remove(archive)
  yield* system.writeFileString(mark, MarkOf(library))
  yield* Console.log(`Fetched ${library.name} ${library.version}.`)
})

const program = Effect.gen(function* () {
  const system = yield* FileSystem.FileSystem
  const text = yield* system.readFileString(Place.LOCK)
  const { library } = yield* Schema.decodeEffect(Schema.fromJsonString(NativeLock))(text)
  yield* system.makeDirectory(Place.VENDOR, { recursive: true })
  yield* Effect.forEach(library, fetchOne, { concurrency: "unbounded", discard: true })
})

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)))
