import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, Console, Effect, Layer, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"

import { Run } from "./git.bun"
import { FindMac, MacArtifact, MacCommit, MacError, MacLine, MacRun, MacStore } from "./mac"

// The Linux planner only reads GitHub metadata. Apple credentials stay on the release Macs.
const pages = Schema.fromJsonString(Schema.Array(Schema.Struct({ artifacts: Schema.Array(MacArtifact) })))
const run = Schema.fromJsonString(MacRun)
const failure = (error: { readonly message: string }) => new MacError({ message: error.message })

const program = Effect.gen(function* () {
  const repo = yield* Config.String("GITHUB_REPOSITORY")
  const line = yield* Schema.decodeUnknownEffect(Schema.Enum(MacLine))(yield* Config.String("GITHUB_REF_NAME"))
  const commit = yield* Schema.decodeEffect(MacCommit)(yield* Config.String("MAC_TARGET"))
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const api = (path: string, ...args: ReadonlyArray<string>) =>
    Run("gh", "api", ...args, `repos/${repo}/actions/${path}`).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
    )
  const store = Layer.succeed(
    MacStore,
    MacStore.of({
      artifact: (name) =>
        api(`artifacts?name=${name}&per_page=100`, "--paginate", "--slurp").pipe(
          Effect.flatMap(Schema.decodeEffect(pages)),
          Effect.map((list) => list.flatMap((page) => page.artifacts)),
          Effect.mapError(failure)
        ),
      run: (id) => api(`runs/${id}`).pipe(Effect.flatMap(Schema.decodeEffect(run)), Effect.mapError(failure))
    })
  )
  const plan = yield* FindMac(repo, line, commit).pipe(Effect.provide(store))
  for (const [name, value] of Object.entries(plan)) yield* Console.log(`${name}=${value}`)
})

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
