import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Data, Effect, FileSystem, Path } from "effect"

const Build = {
  ENTRY: "app/web/main.ts",
  STYLE: "app/web/config/style.css",
  PAGE: ["app/web/index.html", "app/web/icon-32.png", "app/web/icon-96.png"],
  OUTPUT: ".build/web"
} as const

class BuildError extends Data.TaggedError("BuildError")<{ readonly cause: unknown }> {}

/** Bundles the web app into plain files without inline script, which the page's content policy forbids. */
const program = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(import.meta.dirname, "..")
  const output = path.join(root, Build.OUTPUT)

  const { outputs } = yield* Effect.tryPromise({
    try: () =>
      Bun.build({
        entrypoints: [path.join(root, Build.ENTRY)],
        target: "browser",
        format: "esm",
        minify: true,
        naming: "main.js",
        define: { "process.env.NODE_ENV": JSON.stringify("production") }
      }),
    catch: (cause) => new BuildError({ cause })
  })
  const style = yield* Effect.tryPromise({
    try: () => Bun.build({ entrypoints: [path.join(root, Build.STYLE)], minify: true, naming: "main.css" }),
    catch: (cause) => new BuildError({ cause })
  })

  const bundle = yield* Effect.forEach([...outputs, ...style.outputs], (item) =>
    Effect.map(
      Effect.tryPromise({ try: () => item.arrayBuffer(), catch: (cause) => new BuildError({ cause }) }),
      (buffer) => ({ name: path.basename(item.path), body: new Uint8Array(buffer) })
    )
  )

  // Only a finished bundle replaces the old one.
  yield* file.remove(output, { recursive: true, force: true })
  yield* file.makeDirectory(output, { recursive: true })
  yield* Effect.forEach(
    bundle,
    ({ body, name }) => {
      const size = `${Math.round(body.length / 1_000)} KB, ${Math.round(Bun.gzipSync(body).length / 1_000)} KB compressed`
      return Effect.andThen(file.writeFile(path.join(output, name), body), Effect.log(`${name} ${size}`))
    },
    { discard: true }
  )
  yield* Effect.forEach(
    Build.PAGE,
    (page) => file.copyFile(path.join(root, page), path.join(output, path.basename(page))),
    { discard: true }
  )
})

program.pipe(Effect.provide(BunServices.layer), BunRuntime.runMain)
