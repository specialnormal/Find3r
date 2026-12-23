import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, FileSystem, Path } from "effect"

import { Run } from "./git.bun"
import { IconOf, IconSource, WindowsError } from "./windows"

/** The sizes Windows shows at 100 to 400 percent, in lists, on the taskbar and on the desktop. */
const Size = [16, 24, 32, 48, 64, 128, 256] as const
const Icon = { SOURCE: "deploy/icon.svg", OUTPUT: "deploy/icon.ico" } as const

/** `bun cmd/icon.bun.ts` draws `deploy/icon.ico` from `deploy/icon.svg` with macOS's own tool, after a change to it. */
const program = Effect.gen(function* () {
  if (process.platform !== "darwin") return yield* new WindowsError({ message: "Only macOS has sips." })
  const file = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const work = yield* file.makeTempDirectoryScoped({ prefix: "find3r-icon-" })
  const large = path.join(work, "large.png")
  yield* Run("sips", "-s", "format", "png", Icon.SOURCE, "--out", large)
  const picture = yield* Effect.forEach(Size, (size) =>
    Effect.gen(function* () {
      const output = path.join(work, `${size}.png`)
      yield* Run("sips", "-z", String(size), String(size), large, "--out", output)
      return { size, body: yield* file.readFile(output) }
    })
  )
  yield* file.writeFile(Icon.OUTPUT, IconOf(picture))
  const digest = new Bun.CryptoHasher("sha256").update(yield* file.readFile(Icon.SOURCE)).digest("hex")
  yield* Console.log(
    digest === IconSource ? `${Icon.OUTPUT} is up to date.` : `Now set IconSource in cmd/windows.ts to ${digest}.`
  )
}).pipe(Effect.scoped)

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
