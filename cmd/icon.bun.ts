import { join } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, FileSystem } from "effect"
import { ChildProcess } from "effect/process"

import { CutOf, IconError, IconSize, IconSource, IcoOf, PngOf, ReadPng, WebIcon } from "./icon"

/**
 * Cuts the body out of `deploy/icon.png` and draws it as `deploy/icon.ico`, for the Windows app, and as the files of
 * `WebIcon`, for the page. It needs a Mac for `sips`, so the files are kept in the repository. The Mac app takes
 * `deploy/icon.png` as it is.
 */

const root = join(import.meta.dirname, "..")
const Path = { SOURCE: "deploy/icon.png", WINDOWS: "deploy/icon.ico" } as const

const sips = (...argument: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const child = yield* ChildProcess.make("sips", argument, { stdin: "ignore", stdout: "ignore" })
    const code = yield* child.exitCode
    if (code !== 0) return yield* new IconError({ message: `sips ended with ${code}` })
  }).pipe(Effect.scoped)

const program = Effect.gen(function* () {
  const system = yield* FileSystem.FileSystem
  const work = yield* system.makeTempDirectoryScoped()
  const source = yield* system.readFile(join(root, Path.SOURCE))
  const body = yield* CutOf(yield* ReadPng(source))
  const whole = join(work, "body.png")
  yield* system.writeFile(whole, PngOf(body))
  const draw = Effect.fnUntraced(function* (size: number) {
    const file = join(work, `${size}.png`)
    yield* sips("-z", `${size}`, `${size}`, whole, "--out", file)
    return { size, png: yield* system.readFile(file) }
  })
  const write = Effect.fnUntraced(function* (path: string, body: Uint8Array) {
    yield* system.writeFile(join(root, path), body)
    yield* Console.log(`${path} ${body.length} bytes`)
  })
  yield* write(Path.WINDOWS, IcoOf(yield* Effect.forEach(IconSize, draw)))
  yield* Effect.forEach(WebIcon, ({ path, size }) => Effect.flatMap(draw(size), ({ png }) => write(path, png)), {
    discard: true
  })
  const digest = new Bun.CryptoHasher("sha256").update(source).digest("hex")
  if (digest !== IconSource) yield* Console.log(`Set IconSource in cmd/icon.ts to ${digest}.`)
}).pipe(Effect.scoped)

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
