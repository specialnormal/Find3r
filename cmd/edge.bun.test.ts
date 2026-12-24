import fs from "node:fs/promises"
import { join, resolve } from "node:path"

import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"

import { DataPath } from "@/shared/config/app.config"
import { StartCode } from "@/shared/config/start.config"
import { EncodeKey } from "@/shared/dto/key.dto"

import { Environment, Folder } from "./stage.bun"

/** `Contents/Resources` of the packaged Edge app, which only `deploy/edge-mac.sh` makes. */
const resource = process.env["FIND3R_EDGE"]
const service = resolve(resource ?? "", "find3r-service")
const backend = resolve(resource ?? "", "find3r-backend")

const look = {
  view: "gallery",
  field: "name",
  order: "descending",
  group: "none",
  iconSize: "large",
  itemInfo: true,
  detail: false
}
const remoteId = "0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"
const location = { remoteId, bucket: "photo", prefix: EncodeKey('ทริป/"a\b"/😀/') }
const folder = { place: { _tag: "Folder", location }, look }
const remote = { place: { _tag: "Remote", remoteId }, look }

/** Every kind of place, refusals of either half, and a frame that no single read holds. */
const question = [
  ["DeskRecall", null],
  ["AppStatus", null],
  ["DeskSave", { place: null, look }],
  ["DeskSave", remote],
  ["DeskRecall", null],
  ["DeskSave", folder],
  ["DeskRecall", null],
  ["DeskSave", { place: { _tag: "Remote", remoteId: "00000000-0000-0000-0000-000000000001" }, look }],
  ["DeskSave", { place: { _tag: "Remote", remoteId: "no-id" }, look }],
  ["DeskSave", { place: null, look: { ...look, view: "cube" } }],
  ["DeskSave", { place: { _tag: "Folder", location: { ...location, prefix: "no-slash" } }, look }],
  ["DeskRecall", null],
  ["RemoteList", null],
  ["RemoteTest", { text: "x".repeat(3_000_000) }],
  ["DeskRecall", null]
] as const

const master = { FIND3R_MASTER_KEY: "0".repeat(64) }

const start = Effect.fnUntraced(function* (command: string, own: Readonly<Record<string, string>>) {
  const child = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.spawn([command], { env: Environment(own), stdin: "pipe", stdout: "pipe", stderr: "ignore" })),
    (process) =>
      Effect.promise(async () => {
        process.kill("SIGKILL")
        await process.exited
      })
  )
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let rest = ""
  const line = async (): Promise<string> => {
    while (!rest.includes("\n")) {
      const { done, value } = await reader.read()
      if (done) throw new Error("It ended.")
      rest += decoder.decode(value, { stream: true })
    }
    const end = rest.indexOf("\n")
    const found = rest.slice(0, end)
    rest = rest.slice(end + 1)
    return found
  }
  const write = async (id: number, tag: string, payload: unknown) => {
    child.stdin.write(`${JSON.stringify({ _tag: "Request", id: String(id), tag, payload, headers: [] })}\n`)
    await child.stdin.flush()
  }
  return { child, line, write }
})

/** What it says to each question, and the desk it leaves. */
const interview = Effect.fnUntraced(function* (command: string) {
  const directory = yield* Folder
  const { child, line, write } = yield* start(command, { ...master, FIND3R_DATA_DIR: directory })
  return yield* Effect.promise(async () => {
    const answer: unknown[] = []
    for (const [index, [tag, payload]] of question.entries()) {
      await write(index, tag, payload)
      answer.push(JSON.parse(await line()))
    }
    await child.stdin.end()
    const desk = join(directory, DataPath.DESK)
    return {
      answer,
      code: await child.exited,
      desk: await fs.readFile(desk, "utf8"),
      mode: (await fs.stat(desk)).mode & 0o777,
      file: (await fs.readdir(directory)).sort()
    }
  })
})

it.effect.skipIf(!resource)(
  "the Edge service answers as the helper alone does, and leaves the same data",
  () =>
    Effect.gen(function* () {
      const [alone, edge] = yield* Effect.all([interview(backend), interview(service)], { concurrency: 2 })
      expect(edge).toEqual(alone)
      const said = JSON.stringify(edge.answer)
      for (const desk of [remote, folder]) expect(said).toContain(JSON.stringify({ _tag: "Success", value: desk }))
    }).pipe(TestClock.withLive),
  60_000
)

it.effect.skipIf(!resource)(
  "answers what the window asks before the backend is ready, each once",
  () =>
    Effect.gen(function* () {
      const { line, write } = yield* start(service, { ...master, FIND3R_DATA_DIR: yield* Folder })
      yield* Effect.promise(async () => {
        const asked = Array.from({ length: 200 }, (_, id) => id)
        await Promise.all(asked.map((id) => write(id, id % 2 === 0 ? "DeskRecall" : "RemoteList", null)))
        const seen: string[] = []
        for (const _ of asked) seen.push(JSON.parse(await line()).requestId)
        expect(seen.map(Number).sort((left, right) => left - right)).toEqual(asked)
      })
    }).pipe(TestClock.withLive),
  60_000
)

it.effect.skipIf(!resource)(
  "keeps saves in order while the backend starts",
  () =>
    Effect.gen(function* () {
      const { line, write } = yield* start(service, { ...master, FIND3R_DATA_DIR: yield* Folder })
      yield* Effect.promise(async () => {
        const bucket = (id: number) => ({
          ...folder,
          place: { _tag: "Folder", location: { ...location, bucket: `b-${id}` } }
        })
        const count = 40
        for (let id = 0; id < count; id++) {
          await write(id, "DeskSave", bucket(id))
          await Bun.sleep(3)
        }
        await write(count, "DeskRecall", null)
        const seen: unknown[] = []
        for (let id = 0; id <= count; id++) seen.push(JSON.parse(await line()))
        expect(seen).toMatchObject(Array.from({ length: count + 1 }, (_, id) => ({ requestId: String(id) })))
        expect(seen.at(-1)).toMatchObject({ exit: { _tag: "Success", value: bucket(count - 1) } })
      })
    }).pipe(TestClock.withLive),
  60_000
)

it.effect.skipIf(!resource)(
  "ends when its backend dies, so that the window can tell",
  () =>
    Effect.gen(function* () {
      const { child, line, write } = yield* start(service, { ...master, FIND3R_DATA_DIR: yield* Folder })
      yield* Effect.promise(async () => {
        await write(1, "AppStatus", null)
        await line()
        await Bun.$`pkill -KILL -P ${child.pid}`.quiet()
        expect(await child.exited).toBe(1)
      })
    }).pipe(TestClock.withLive),
  60_000
)

it.effect.skipIf(!resource)(
  "tells the window by the backend's own code why it cannot start",
  () =>
    Effect.gen(function* () {
      const own = { FIND3R_MASTER_KEY: "nonsense", FIND3R_DATA_DIR: yield* Folder }
      const { child } = yield* start(service, own)
      expect(yield* Effect.promise(() => child.exited)).toBe(StartCode.KEY)
      // Dead before it is asked anything at all.
      const { child: other } = yield* start(service, { ...own, FIND3R_BACKEND: "/usr/bin/false" })
      expect(yield* Effect.promise(() => other.exited)).toBe(1)
    }).pipe(TestClock.withLive),
  60_000
)

it.effect.skipIf(!resource)(
  "tells that code also when the backend stopped listening before it ended",
  () =>
    Effect.gen(function* () {
      const folder = yield* Folder
      const fake = join(folder, "backend")
      // The window's own launcher leaves SIGPIPE on, and Bun leaves it off.
      const launcher = join(folder, "launcher")
      yield* Effect.promise(async () => {
        await fs.writeFile(fake, "#!/bin/sh\nread probe\nexec 0<&-\necho deaf\nsleep 1\nexit 72\n", { mode: 0o755 })
        await fs.writeFile(launcher, `#!/usr/bin/perl\n$SIG{PIPE} = "DEFAULT"; exec "${service}";\n`, { mode: 0o755 })
      })
      const { child, line, write } = yield* start(launcher, { FIND3R_BACKEND: fake, FIND3R_DATA_DIR: folder })
      yield* Effect.promise(async () => {
        expect(await line()).toBe("deaf")
        await write(1, "RemoteList", null)
        expect(await child.exited).toBe(StartCode.KEY)
      })
    }).pipe(TestClock.withLive),
  60_000
)

it.effect.skipIf(!resource)(
  "keeps its data apart from that of the main line, and looks for no update of it",
  () =>
    Effect.gen(function* () {
      const home = yield* Folder
      const fake = join(home, "backend")
      yield* Effect.promise(() =>
        fs.writeFile(
          fake,
          `#!/bin/sh\necho "$FIND3R_DATA_DIR|$FIND3R_UPDATE_CHECK|$FIND3R_KEYCHAIN"\ncat >/dev/null\n`,
          {
            mode: 0o755
          }
        )
      )
      const { line } = yield* start(service, { HOME: home, FIND3R_BACKEND: fake })
      expect(yield* Effect.promise(line)).toBe(`${home}/.config/find3r-edge|false|false`)
    }).pipe(TestClock.withLive),
  60_000
)
