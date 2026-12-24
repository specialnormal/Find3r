import fs from "node:fs/promises"
import { join, resolve } from "node:path"

import { BunCrypto } from "@effect/platform-bun"
import { expect, it } from "@effect/vitest"
import { Effect, Layer, Redacted, Schema } from "effect"
import { TestClock } from "effect/testing"

import { File } from "@/server/adapter/file.adapter"
import { FileBunFrom } from "@/server/adapter/file.bun.adapter"
import { HostBun } from "@/server/adapter/host.bun.adapter"
import { Vault, VaultLayer } from "@/server/adapter/vault.adapter"
import { DataDirectoryOf, FormerDirectoryOf } from "@/server/config/data.config"
import { DataPath } from "@/shared/config/app.config"
import { JobNotice, JobState } from "@/shared/config/job.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"
import { Job, PlanEvent } from "@/shared/dto/job.dto"
import { AppStatus } from "@/shared/dto/status.dto"

import { Folder, Helper, IsPrivate, IsWindows, ObjectText, Provider, SettingOf } from "./stage.bun"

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

/** What version 0.3 left on this disk: the key and a record, both in the folder of that time, and one remote. */
const plantFormer = Effect.fnUntraced(function* (home: string, setting: ReturnType<typeof SettingOf>) {
  const former = FormerDirectoryOf(HostBun, home, join(home, "AppData", "Local"))
  yield* Effect.gen(function* () {
    const [file, vault] = [yield* File, yield* Vault]
    const key = Redacted.make(new Uint8Array(32).fill(9))
    yield* vault.unlock(key)
    const text = JSON.stringify({ accessKeyId: "key", secretAccessKey: "secret" })
    const credential = yield* vault.seal(Redacted.make(text), `${setting.id}|${setting.endpoint}`)
    const fingerprint = yield* vault.fingerprint(key)
    yield* file.create(DataPath.LOCK, "")
    yield* file.create(DataPath.MASTER_KEY, `${Buffer.from(Redacted.value(key)).toString("base64")}\n`)
    yield* file.create(DataPath.VAULT, JSON.stringify({ version: 1, source: "data-file", fingerprint, warning: [] }))
    yield* file.create(`${DataPath.REMOTE}/${setting.id}.json`, JSON.stringify({ version: 1, setting, credential }))
  }).pipe(Effect.provide([FileBunFrom(former), VaultLayer.pipe(Layer.provide(BunCrypto.layer))]))
  return former
})

it.effect(
  "the compiled helper moves the data of version 0.3 to the new folder, and works with it from then on",
  () =>
    Effect.gen(function* () {
      const [command, home] = [yield* compiled, yield* Folder]
      const setting = SettingOf(remoteId, (yield* Provider).port)
      const former = yield* plantFormer(home, setting)
      const own = { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local") }
      const current = DataDirectoryOf(home)
      const start = Effect.gen(function* () {
        const { ask } = yield* Helper([command], undefined, own)
        const status = yield* Schema.decodeUnknownEffect(AppStatus)((yield* ask("AppStatus", null)).value)
        expect(status).toMatchObject({ keySource: "data-file", warning: [] })
        expect((yield* ask("RemoteList", null)).value).toMatchObject([{ setting: { id: remoteId }, hasSecret: true }])
      }).pipe(Effect.scoped)
      yield* start
      yield* start
      expect(yield* Effect.promise(() => fs.readdir(former))).toEqual([DataPath.VAULT])
      const name = yield* Effect.promise(() => fs.readdir(current))
      expect(name).toEqual(expect.arrayContaining([DataPath.IGNORE, DataPath.STORE, DataPath.MASTER_KEY]))
      expect(yield* Effect.promise(() => fs.readdir(join(current, DataPath.REMOTE)))).toEqual([])
      expect(yield* IsPrivate(join(current, DataPath.STORE))).toBe(true)
    }).pipe(TestClock.withLive),
  120_000
)

it.effect(
  "the compiled helper makes its key in the new folder of somebody who starts for the first time",
  () =>
    Effect.gen(function* () {
      const [command, home] = [yield* compiled, yield* Folder]
      const own = { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local") }
      const { ask } = yield* Helper([command], undefined, own)
      yield* ask("AppStatus", null)
      const key = yield* Effect.promise(() => fs.readFile(join(DataDirectoryOf(home), DataPath.MASTER_KEY), "utf8"))
      expect(/^[0-9a-f]{64}\n$/.test(key)).toBe(true)
      expect(yield* IsPrivate(join(DataDirectoryOf(home), DataPath.MASTER_KEY))).toBe(true)
    }).pipe(TestClock.withLive),
  120_000
)
