import { join } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Data, Effect, FileSystem } from "effect"
import { ChildProcess } from "effect/process"

import { IconSize, IconSource, IcoOf } from "./icon"

/**
 * Draws `deploy/icon.svg` again as `deploy/icon.ico`, for the Windows app. It needs a Mac, whose `sips` also draws the
 * icon of the Mac app, so the file is kept in the repository.
 */

const deploy = join(import.meta.dirname, "../deploy")
/** A Mac wants an empty margin around the tile, and Windows wants none. */
const Margin = { FROM: 'viewBox="0 0 1024 1024"', TO: 'viewBox="92 92 840 840"' } as const

class IconError extends Data.TaggedError("IconError")<{ readonly message: string }> {}

const sips = (...argument: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const child = yield* ChildProcess.make("sips", argument, { stdin: "ignore", stdout: "ignore" })
    const code = yield* child.exitCode
    if (code !== 0) return yield* new IconError({ message: `sips ended with ${code}` })
  }).pipe(Effect.scoped)

const program = Effect.gen(function* () {
  const system = yield* FileSystem.FileSystem
  const work = yield* system.makeTempDirectoryScoped()
  const source = yield* system.readFileString(join(deploy, "icon.svg"))
  if (!source.includes(Margin.FROM)) return yield* new IconError({ message: "icon.svg has another size now" })
  const [svg, whole] = [join(work, "icon.svg"), join(work, "icon.png")]
  yield* system.writeFileString(svg, source.replace(Margin.FROM, Margin.TO))
  yield* sips("-s", "format", "png", svg, "--out", whole)
  const picture = yield* Effect.forEach(IconSize, (size) =>
    Effect.gen(function* () {
      const file = join(work, `${size}.png`)
      yield* sips("-z", `${size}`, `${size}`, whole, "--out", file)
      return { size, png: yield* system.readFile(file) }
    })
  )
  const icon = IcoOf(picture)
  yield* system.writeFile(join(deploy, "icon.ico"), icon)
  yield* Console.log(`deploy/icon.ico ${icon.length} bytes`)
  const digest = new Bun.CryptoHasher("sha256").update(source).digest("hex")
  if (digest !== IconSource) yield* Console.log(`Set IconSource in cmd/icon.ts to ${digest}.`)
}).pipe(Effect.scoped)

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
