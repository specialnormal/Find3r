import { join } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, FileSystem } from "effect"
import { ChildProcess } from "effect/process"

import { CutOf, EdgeIconPath, IconError, IconPath, IconSize, IcoOf, PngOf, ReadPng, RecordOf, WebIcon } from "./icon"

/**
 * Cuts the body out of `deploy/icon.png` and draws it as `deploy/icon.ico`, for the Windows app, and as the files of
 * `WebIcon`, for the page. Then it records the digest of all of them in `cmd/icon.ts`. It needs a Mac for `sips`, so the
 * files are kept in the repository. The Mac app takes `deploy/icon.png` as it is.
 */

const root = join(import.meta.dirname, "..")
const RECORD = join(root, "cmd/icon.ts")

const sips = (...argument: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const child = yield* ChildProcess.make("sips", argument, { stdin: "ignore", stdout: "ignore" })
    const code = yield* child.exitCode
    if (code !== 0) return yield* new IconError({ message: `sips ended with ${code}` })
  }).pipe(Effect.scoped)

const program = Effect.gen(function* () {
  const system = yield* FileSystem.FileSystem
  const work = yield* system.makeTempDirectoryScoped()
  const cut = Effect.fnUntraced(function* (path: string) {
    const source = yield* system.readFile(join(root, path))
    yield* record(path, source)
    const whole = join(work, path.replaceAll("/", "-"))
    yield* system.writeFile(whole, PngOf(yield* CutOf(yield* ReadPng(source))))
    return whole
  })
  const draw = Effect.fnUntraced(function* (whole: string, size: number) {
    const file = join(work, `${size}.png`)
    yield* sips("-z", `${size}`, `${size}`, whole, "--out", file)
    return { size, png: yield* system.readFile(file) }
  })
  const record = Effect.fnUntraced(function* (path: string, body: Uint8Array) {
    const digest = new Bun.CryptoHasher("sha256").update(body).digest("hex")
    yield* system.writeFileString(RECORD, yield* RecordOf(yield* system.readFileString(RECORD), path, digest))
  })
  const write = Effect.fnUntraced(function* (path: string, body: Uint8Array) {
    yield* system.writeFile(join(root, path), body)
    yield* record(path, body)
    yield* Console.log(`${path} ${body.length} bytes`)
  })
  const own = yield* cut(IconPath.SOURCE)
  yield* write(IconPath.WINDOWS, IcoOf(yield* Effect.forEach(IconSize, (size) => draw(own, size))))
  for (const { path, size } of WebIcon) yield* write(path, (yield* draw(own, size)).png)
  const edge = yield* cut(EdgeIconPath.SOURCE)
  yield* write(EdgeIconPath.WINDOWS, IcoOf(yield* Effect.forEach(IconSize, (size) => draw(edge, size))))
  yield* write(EdgeIconPath.LINUX, (yield* draw(edge, 512)).png)
}).pipe(Effect.scoped)

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
