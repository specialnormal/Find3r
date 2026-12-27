import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Effect, Schema } from "effect"

import { HostBun } from "@/server/adapter/host.bun.adapter"
import { Privacy, type PrivacyKind } from "@/server/adapter/privacy.adapter"
import { PrivacyBunLayer } from "@/server/adapter/privacy.bun.adapter"
import { HostName } from "@/shared/config/host.config"
import { Addressing, Provider as ProviderName } from "@/shared/config/remote.config"

/** What the live suites need from a real macOS, Linux or Windows. */

export const IsWindows = HostBun === HostName.WINDOWS

/** An empty folder with its real path, as open to others as the system makes one. */
export const Folder = Effect.acquireRelease(
  Effect.promise(async () => {
    const path = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "find3r-live-"))
    // Windows lets administrators into the temporary folder, which is open enough.
    if (!IsWindows) await fs.chmod(path, 0o755)
    return path
  }),
  (path) => Effect.promise(() => fs.rm(path, { recursive: true, force: true }))
)

/** Everybody on Windows, in every language. Bun's shell would look for files with this name if it stood in the command. */
const everybody = "*S-1-1-0:R"

/** Lets everybody read what is there. */
export const Expose = (path: string, kind?: PrivacyKind) =>
  Effect.promise(async () => {
    if (IsWindows) await Bun.$`icacls ${path} /grant ${everybody}`.quiet()
    else await fs.chmod(path, kind === "folder" ? 0o755 : 0o644)
  })

/** Whether nobody but the user may do anything with what lies here. */
export const IsPrivate = (path: string) =>
  Effect.flatMap(Privacy, (privacy) => privacy.isClosed(path)).pipe(Effect.provide(PrivacyBunLayer), Effect.orDie)

/** Windows only: every account in the list, whoever gave it that right, as another program sees it. */
export const AccountOf = (path: string) =>
  Effect.promise(async () => {
    const seen = (await Bun.$`icacls ${path}`.quiet().text()).toLowerCase().replace(path.toLowerCase(), "")
    return Array.from(new Set(Array.from(seen.matchAll(/(\S.*?):\(/g), ([, name = ""]) => name))).sort()
  })
export const OnlyUser = Effect.promise(async () => {
  // Git brings another `whoami`, which leaves out the name of the computer.
  const user = await Bun.$`${process.env["SystemRoot"]}\\System32\\whoami.exe`.quiet().text()
  return ["nt authority\\system", user.trim().toLowerCase()].sort()
})

/** Whether the user may change the file. */
export const IsWritable = (path: string) => Effect.promise(async () => ((await fs.lstat(path)).mode & 0o200) !== 0)

const inherited = ["PATH", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA"]

/** For a process that shall see little of ours. Without the later ones a program on Windows has no network. */
export const Environment = (own: Readonly<Record<string, string>>) => ({
  ...Object.fromEntries(inherited.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : []))),
  // The program under test may be one that is about to be released.
  FIND3R_REPORT: "false",
  ...own
})

export const ObjectText = "hello"

/** An S3 server on which every key holds the same text. */
export const Provider = Effect.acquireRelease(
  Effect.sync(() =>
    Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: ({ method }) =>
        new Response(method === "HEAD" ? null : ObjectText, {
          headers: {
            etag: '"1"',
            "last-modified": "Fri, 14 Aug 2026 01:00:00 GMT",
            "content-type": "text/plain",
            "content-length": String(ObjectText.length)
          }
        })
    })
  ),
  (server) => Effect.promise(() => server.stop(true))
)

export const SettingOf = (id: string, port: number | undefined) => ({
  id,
  name: "Local",
  provider: ProviderName.CUSTOM,
  endpoint: `http://127.0.0.1:${port}`,
  region: "us-east-1",
  addressing: Addressing.PATH,
  bucket: []
})

const Reply = Schema.fromJsonString(
  Schema.Union([
    Schema.TaggedStruct("Chunk", { requestId: Schema.String, values: Schema.Array(Schema.Unknown) }),
    Schema.TaggedStruct("Exit", {
      requestId: Schema.String,
      exit: Schema.TaggedStruct("Success", { value: Schema.optionalKey(Schema.Unknown) })
    })
  ])
)

/** So that a helper asks no password store. */
const given = { FIND3R_MASTER_KEY: "0".repeat(64) }

/** A helper over this data directory, or over the one it chooses itself when none is named, asked over stdio one question at a time, the way the app asks it. */
export const Helper = Effect.fnUntraced(function* (
  command: string[],
  directory: string | undefined,
  own: Readonly<Record<string, string>> = given
) {
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.spawn(command, {
        env: Environment({ ...(directory === undefined ? {} : { FIND3R_DATA_DIR: directory }), ...own }),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore"
      })
    ),
    (process) =>
      Effect.promise(async () => {
        process.kill("SIGKILL")
        // Windows deletes no file that a program still has open.
        await process.exited
      })
  )
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let rest = ""
  let serial = 0
  const send = (frame: unknown) =>
    Effect.promise(async () => {
      child.stdin.write(`${JSON.stringify(frame)}\n`)
      await child.stdin.flush()
    })
  const receive = Effect.promise(async () => {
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
    Effect.flatMap((line) =>
      Effect.catch(Schema.decodeEffect(Reply)(line), () =>
        Effect.die(new Error(`The helper answered ${line.slice(0, 2_000)}`))
      )
    )
  )
  /** Asks without waiting for the answer, which `ask` then passes over. */
  const tell = Effect.fnUntraced(function* (tag: string, payload: unknown) {
    const id = String(++serial)
    yield* send({ _tag: "Request", id, tag, payload, headers: [] })
    return id
  })
  /** Its answer, and before that everything it streams. */
  const ask = Effect.fnUntraced(function* (tag: string, payload: unknown) {
    const id = yield* tell(tag, payload)
    const stream: unknown[] = []
    for (;;) {
      const reply = yield* receive
      if (reply.requestId !== id) continue
      if (reply._tag === "Exit") return { value: reply.exit.value, stream }
      stream.push(...reply.values)
      yield* send({ _tag: "Ack", requestId: id })
    }
  })
  return { child, ask, tell }
})
