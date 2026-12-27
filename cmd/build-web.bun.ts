import { BunCrypto, BunRuntime, BunServices } from "@effect/platform-bun"
import { Data, Effect, FileSystem, Path } from "effect"

import { PageMark, PageOf } from "./page"

const Build = {
  ENTRY: "app/web/main.ts",
  STYLE: "app/web/config/style.css",
  PAGE: ["app/web/index.html", "app/web/icon-32.png", "app/web/icon-96.png"],
  OUTPUT: ".build/web",
  /** Beside the folder that is served, so that nobody can fetch it. The server reads places of errors with it. */
  MAP: ".build/web.map"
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
        sourcemap: "external",
        define: {
          "process.env.NODE_ENV": JSON.stringify("production"),
          FIND3R_PAGE_BUILD: JSON.stringify(PageMark)
        }
      }),
    catch: (cause) => new BuildError({ cause })
  })
  const style = yield* Effect.tryPromise({
    try: () => Bun.build({ entrypoints: [path.join(root, Build.STYLE)], minify: true, naming: "main.css" }),
    catch: (cause) => new BuildError({ cause })
  })

  const textOf = (kind: "entry-point" | "sourcemap") =>
    Effect.tryPromise({
      try: async () => (await outputs.find((item) => item.kind === kind)?.text()) ?? "",
      catch: (cause) => new BuildError({ cause })
    })
  const other = yield* Effect.forEach(style.outputs, (item) =>
    Effect.map(
      Effect.tryPromise({ try: () => item.arrayBuffer(), catch: (cause) => new BuildError({ cause }) }),
      (buffer) => ({ name: path.basename(item.path), body: new Uint8Array(buffer) })
    )
  )

  const files = yield* Effect.forEach(Build.PAGE, (fileName) =>
    Effect.map(file.readFile(path.join(root, fileName)), (bytes) => ({
      name: path.basename(fileName),
      body: new Uint8Array(bytes)
    }))
  )
  const asset = [...other, ...files]
  const page = yield* PageOf(yield* textOf("entry-point"), yield* textOf("sourcemap"), asset)
  const bundle = [{ name: "main.js", body: new TextEncoder().encode(page.script) }, ...asset]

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
  yield* file.writeFileString(path.join(root, Build.MAP), page.map)
  // Containers ship the web directory without its large, private source map.
  yield* file.writeFileString(path.join(output, "build.txt"), page.build)
})

program.pipe(Effect.provide([BunServices.layer, BunCrypto.layer]), BunRuntime.runMain)
