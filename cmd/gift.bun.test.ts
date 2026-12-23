import fs from "node:fs/promises"
import { dirname, join, sep } from "node:path"

import { expect, it } from "@effect/vitest"
import { Effect, Schedule, Schema } from "effect"
import { TestClock } from "effect/testing"

import { Folder, Helper, IsPrivate, IsWindows, IsWritable, ObjectText, Provider, SettingOf } from "./stage.bun"

const remoteId = "0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"
const Answer = Schema.NullOr(
  Schema.Struct({ path: Schema.optionalKey(Schema.String), version: Schema.optionalKey(Schema.String) })
)

/** The real helper of the desktop app over this directory, asked for files as the app asks it. */
const helper = Effect.fnUntraced(function* (directory: string) {
  const { ask, child } = yield* Helper(["bun", "--no-env-file", "app/desktop/main.bun.ts"], directory)
  const read = Effect.fnUntraced(function* (tag: string, payload: unknown) {
    return yield* Schema.decodeEffect(Answer)((yield* ask(tag, payload)).value ?? null)
  })
  const fetch = (key: string, more = {}) =>
    Effect.map(read("PreviewFetch", { remoteId, bucket: "photo", key, ...more }), (value) => value?.path ?? "")
  return {
    child,
    ask,
    give: (key: string) => fetch(key),
    look: Effect.fnUntraced(function* (key: string) {
      const { version } = (yield* read("PreviewDescribe", { remoteId, bucket: "photo", key })) ?? {}
      return yield* fetch(key, { bound: "look", version })
    })
  }
})

/** Saves as many editors do: another file takes the name. */
const replace = (path: string, content: string) =>
  Effect.promise(async () => {
    await fs.writeFile(`${path}.new`, content)
    // Windows replaces no file that is locked, so editors there unlock it first.
    if (IsWindows) await fs.chmod(path, 0o600)
    await fs.rename(`${path}.new`, path)
  })
const contentOf = (folder: string) =>
  Effect.promise(async () => {
    const entry = await fs.readdir(folder, { withFileTypes: true }).catch(() => [])
    const name = entry.filter((one) => one.isFile()).map((one) => one.name)
    return Object.fromEntries(
      await Promise.all(name.map(async (one) => [one, await fs.readFile(join(folder, one), "utf8")] as const))
    )
  })

it.effect(
  "the helper gives locked files, and loses no edited one at its end or in a crash",
  () =>
    Effect.gen(function* () {
      // As a person's own folder usually is.
      const directory = yield* Folder
      const [open, kept] = [join(directory, "open"), join(directory, "kept")]
      const setting = SettingOf(remoteId, (yield* Provider).port)

      const before = process.umask(0o022)
      yield* Effect.addFinalizer(() => Effect.sync(() => process.umask(before)))

      const first = yield* helper(directory)
      yield* first.ask("RemoteSave", { setting, credential: { accessKeyId: "key", secretAccessKey: "secret" } })
      const same = yield* first.give("same.txt")
      expect(same.startsWith(`${open}${sep}`)).toBe(true)
      expect([yield* IsPrivate(same), yield* IsWritable(same)]).toEqual([true, false])
      const code = IsWindows ? "EPERM" : "EACCES"
      yield* Effect.promise(() => expect(fs.writeFile(same, "edits")).rejects.toMatchObject({ code }))
      expect(yield* IsPrivate(yield* first.look("a.txt"))).toBe(true)
      yield* replace(yield* first.give("a.txt"), "edits that are longer")
      // Named like our own unfinished downloads.
      yield* replace(yield* first.give(".find3r-tmp-notes.txt"), "notes")
      // Beside a file, a folder that nobody may read and a link to a file of the user's. Another is a link itself.
      const side = yield* first.give("side.txt")
      const linked = yield* first.give("linked.txt")
      const mine = join(directory, "mine.txt")
      yield* Effect.promise(async () => {
        await fs.writeFile(mine, ObjectText)
        await fs.mkdir(join(dirname(side), "secret"), { mode: 0 })
        await fs.symlink(mine, join(dirname(side), "beside.txt"))
        await fs.rm(linked, { force: true })
        await fs.symlink(mine, linked)
      })
      // As many bytes, and the old time put back.
      const sly = yield* first.give("sly.txt")
      const { atime, mtime } = yield* Effect.promise(() => fs.stat(sly))
      yield* replace(sly, "edits")
      yield* Effect.promise(() => fs.utimes(sly, atime, mtime))
      first.child.kill("SIGKILL")
      yield* Effect.promise(() => first.child.exited)
      expect(yield* contentOf(kept)).toEqual({})

      const second = yield* helper(directory)
      yield* Effect.promise(() => fs.readdir(open)).pipe(
        Effect.filterOrFail((name) => name.length === 0),
        Effect.retry({ schedule: Schedule.spaced(50), times: 200 })
      )
      const saved = { ".find3r-tmp-notes.txt": "notes", "a.txt": "edits that are longer", "sly.txt": "edits" }
      const list = Effect.promise(() => fs.readdir(kept, { withFileTypes: true }))
      const special = (yield* list).filter((one) => !one.isFile())
      expect(special.map((one) => [one.name, one.isSymbolicLink()]).sort()).toEqual([
        ["beside.txt", true],
        ["linked.txt", true],
        ["secret", false]
      ])
      expect([yield* IsPrivate(mine), yield* IsPrivate(join(kept, "secret"))]).toEqual([false, true])
      expect(yield* contentOf(kept)).toEqual(saved)

      yield* second.give("same.txt")
      yield* replace(yield* second.give("a.txt"), "more")
      // The app closes.
      yield* Effect.promise(async () => second.child.stdin.end())
      yield* Effect.promise(() => second.child.exited)
      expect(yield* contentOf(kept)).toEqual({ ...saved, "a (2).txt": "more" })
      expect(yield* Effect.promise(() => fs.readdir(open))).toEqual([])
      for (const path of [open, kept, join(directory, "job"), join(directory, "remote"), join(kept, "a.txt")]) {
        const there = yield* Effect.promise(() => fs.lstat(path).catch(() => undefined))
        if (there) expect(yield* IsPrivate(path), path).toBe(true)
      }
      // What was kept can be edited.
      yield* Effect.promise(() => fs.appendFile(join(kept, "a.txt"), "!"))
      // Real processes need real time.
    }).pipe(TestClock.withLive),
  60_000
)
