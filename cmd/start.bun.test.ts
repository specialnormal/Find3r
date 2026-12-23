import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"

import { DataPath } from "@/shared/config/app.config"

import { Environment, Folder } from "./stage.bun"

/** Starts the real helper, which must fail, and gives what it wrote. */
const start = (env: Readonly<Record<string, string>>) =>
  Effect.promise(async () => {
    const child = Bun.spawn(["bun", "--no-env-file", "app/desktop/main.bun.ts"], {
      env: Environment(env),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe"
    })
    const [out, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited
    ])
    return { out, error, code }
  })

it.effect(
  "a helper that cannot start says why, and not where the window expects its frames",
  () =>
    Effect.gen(function* () {
      const directory = yield* Folder
      const wrong = yield* start({ FIND3R_DATA_DIR: directory, FIND3R_MASTER_KEY: "nonsense" })
      expect(wrong).toMatchObject({ out: "", code: 1 })
      expect(wrong.error).toContain("FIND3R_MASTER_KEY is not a 32-byte key")

      const taken = yield* start({
        FIND3R_DATA_DIR: `${directory}/${DataPath.LOCK}`,
        FIND3R_MASTER_KEY: "0".repeat(64)
      })
      expect(taken).toMatchObject({ out: "", code: 1 })
      expect(taken.error).toContain(DataPath.LOCK)
      // Real processes need real time.
    }).pipe(TestClock.withLive),
  60_000
)
