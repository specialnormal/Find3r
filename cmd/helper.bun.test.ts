import fs from "node:fs/promises"
import { join, resolve } from "node:path"

import { expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { TestClock } from "effect/testing"

import { JobNotice, JobState } from "@/shared/config/job.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import { Job, PlanEvent } from "@/shared/dto/job.dto"
import { AppStatus } from "@/shared/dto/status.dto"

import { Folder, Helper, IsWindows, ObjectText, Provider, SettingOf } from "./stage.bun"

const remoteId = "0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"
const jobId = "3b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"

/** The helper as it is shipped: the one that `FIND3R_HELPER` names, or one compiled here as `deploy/gpui.sh` does. */
const compiled = Effect.gen(function* () {
  const given = process.env["FIND3R_HELPER"]
  if (given) return resolve(given)
  const path = join(yield* Folder, IsWindows ? "find3r-service.exe" : "find3r-service")
  const flag = ["--compile", "--aot", "--minify", "--keep-names"]
  const own = ["--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"]
  yield* Effect.promise(() => Bun.$`bun build ${flag} ${own} app/desktop/main.bun.ts --outfile ${path}`.quiet())
  return path
})

it.effect(
  "the compiled helper answers, and downloads names that this disk cannot hold",
  () =>
    Effect.gen(function* () {
      const command = yield* compiled
      const [data, directory] = [yield* Folder, yield* Folder]
      const { ask } = yield* Helper([command], data)
      const status = yield* Schema.decodeUnknownEffect(AppStatus)((yield* ask("AppStatus", null)).value)
      expect(status).toMatchObject({ host: "desktop", keySource: "env" })

      const setting = SettingOf(remoteId, (yield* Provider).port)
      yield* ask("RemoteSave", { setting, credential: { accessKeyId: "key", secretAccessKey: "secret" } })
      const key = ["10:00:00.log", "CON", "x."]
      const source = { remoteId, bucket: "photo", selection: { _tag: "Pick", key: key.map(encodeURIComponent) } }
      const plan = yield* ask("PathPlan", { jobId, request: { _tag: "DownloadPath", source, directory } })
      const last = yield* Schema.decodeUnknownEffect(PlanEvent)(plan.stream.at(-1))
      expect(last).toMatchObject({
        _tag: "Ready",
        plan: { count: 3, notice: IsWindows ? [JobNotice.NAME_FITTED] : [] }
      })
      yield* ask("JobStart", { jobId, count: 3, conflict: ConflictPolicy.ASK })
      const watched = yield* ask("JobWatch", { jobId })
      const job = yield* Schema.decodeUnknownEffect(Job)(watched.stream.at(-1))
      expect(job).toMatchObject({ state: JobState.SUCCEEDED, doneCount: 3, failedCount: 0 })

      const name = yield* Effect.promise(() => fs.readdir(directory))
      expect(name.sort()).toEqual(IsWindows ? ["10_00_00.log", "_CON", "x_"] : key)
      for (const one of name) {
        expect(yield* Effect.promise(() => fs.readFile(join(directory, one), "utf8")), one).toBe(ObjectText)
      }
      // Real processes need real time.
    }).pipe(TestClock.withLive),
  120_000
)
