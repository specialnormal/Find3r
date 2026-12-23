import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { expect, it } from "@effect/vitest"
import { Effect, Schedule, Schema } from "effect"
import { TestClock } from "effect/testing"

import { Addressing, Provider } from "@/shared/config/remote.config"

const text = "hello"
const remoteId = "0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"
const Reply = Schema.fromJsonString(
  Schema.Struct({
    requestId: Schema.String,
    exit: Schema.TaggedStruct("Success", {
      value: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({ path: Schema.optionalKey(Schema.String), version: Schema.optionalKey(Schema.String) })
        )
      )
    })
  })
)

/** An S3 server on which every key holds the same text. */
const provider = Effect.acquireRelease(
  Effect.sync(() =>
    Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: ({ method }) =>
        new Response(method === "HEAD" ? null : text, {
          headers: {
            etag: '"1"',
            "last-modified": "Fri, 14 Aug 2026 01:00:00 GMT",
            "content-type": "text/plain",
            "content-length": String(text.length)
          }
        })
    })
  ),
  (server) => Effect.promise(() => server.stop(true))
)

/** The real helper of the Mac app over this data directory, asked the way the app asks it. */
const helper = Effect.fnUntraced(function* (directory: string) {
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.spawn(["bun", "--no-env-file", "app/desktop/main.bun.ts"], {
        env: { PATH: process.env["PATH"], FIND3R_DATA_DIR: directory, FIND3R_MASTER_KEY: "0".repeat(64) },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore"
      })
    ),
    (process) => Effect.sync(() => process.kill("SIGKILL"))
  )
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let rest = ""
  let serial = 0
  const ask = (tag: string, payload: unknown) =>
    Effect.promise(async () => {
      child.stdin.write(`${JSON.stringify({ _tag: "Request", id: String(++serial), tag, payload, headers: [] })}\n`)
      await child.stdin.flush()
      while (!rest.includes("\n")) {
        const { done, value } = await reader.read()
        if (done) throw new Error("The helper ended.")
        rest += decoder.decode(value, { stream: true })
      }
      const end = rest.indexOf("\n")
      const line = rest.slice(0, end)
      rest = rest.slice(end + 1)
      return line
    }).pipe(
      Effect.flatMap(Schema.decodeEffect(Reply)),
      Effect.map(({ exit }) => exit.value)
    )
  const fetch = (key: string, more = {}) =>
    Effect.map(ask("PreviewFetch", { remoteId, bucket: "photo", key, ...more }), (value) => value?.path ?? "")
  return {
    child,
    ask,
    give: (key: string) => fetch(key),
    look: Effect.fnUntraced(function* (key: string) {
      const { version } = (yield* ask("PreviewDescribe", { remoteId, bucket: "photo", key })) ?? {}
      return yield* fetch(key, { bound: "look", version })
    })
  }
})

/** Saves as many editors do: another file takes the name. */
const replace = (path: string, content: string) =>
  Effect.promise(async () => {
    await fs.writeFile(`${path}.new`, content)
    await fs.rename(`${path}.new`, path)
  })
/** Whether nobody but the user may do anything with what lies here. */
const isPrivate = (path: string) => Effect.promise(async () => ((await fs.lstat(path)).mode & 0o077) === 0)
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
      const directory = yield* Effect.acquireRelease(
        Effect.promise(async () => fs.mkdtemp(join(await fs.realpath(tmpdir()), "find3r-gift-"))),
        (path) => Effect.promise(() => fs.rm(path, { recursive: true, force: true }))
      )
      const [open, kept] = [join(directory, "open"), join(directory, "kept")]
      const setting = {
        id: remoteId,
        name: "Local",
        provider: Provider.CUSTOM,
        endpoint: `http://127.0.0.1:${(yield* provider).port}`,
        region: "us-east-1",
        addressing: Addressing.PATH,
        bucket: []
      }

      // As a person's own folder usually is.
      yield* Effect.promise(() => fs.chmod(directory, 0o755))
      const before = process.umask(0o022)
      yield* Effect.addFinalizer(() => Effect.sync(() => process.umask(before)))

      const first = yield* helper(directory)
      yield* first.ask("RemoteSave", { setting, credential: { accessKeyId: "key", secretAccessKey: "secret" } })
      const same = yield* first.give("same.txt")
      expect(same.startsWith(`${open}/`)).toBe(true)
      expect((yield* Effect.promise(() => fs.stat(same))).mode & 0o777).toBe(0o400)
      yield* Effect.promise(() => expect(fs.writeFile(same, "edits")).rejects.toMatchObject({ code: "EACCES" }))
      expect(yield* isPrivate(yield* first.look("a.txt"))).toBe(true)
      yield* replace(yield* first.give("a.txt"), "edits that are longer")
      // Named like our own unfinished downloads.
      yield* replace(yield* first.give(".find3r-tmp-notes.txt"), "notes")
      // Beside a file, a folder that nobody may read and a link to a file of the user's. Another is a link itself.
      const side = yield* first.give("side.txt")
      const linked = yield* first.give("linked.txt")
      const mine = join(directory, "mine.txt")
      yield* Effect.promise(async () => {
        await fs.writeFile(mine, text)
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
      expect([yield* isPrivate(mine), yield* isPrivate(join(kept, "secret"))]).toEqual([false, true])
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
        if (there) expect(yield* isPrivate(path), path).toBe(true)
      }
      // What was kept can be edited.
      yield* Effect.promise(() => fs.appendFile(join(kept, "a.txt"), "!"))
      // Real processes need real time.
    }).pipe(TestClock.withLive),
  60_000
)
