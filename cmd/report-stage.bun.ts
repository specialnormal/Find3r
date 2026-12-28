import fs from "node:fs/promises"
import net from "node:net"
import { join } from "node:path"

import { Effect, Schedule, Schema } from "effect"

import { ReportRecord } from "@/server/entity/report.entity"
import { DataPath } from "@/shared/config/app.config"

import { Folder, Helper, SettingOf } from "./stage.bun"

/** Plays what is reported against a real core and a receiver in the place of sentry.io. Nothing here knows which core. */

/** How a core is started that was built to report to this address. A shipped one cannot be led elsewhere. */
export type Core = (dsn: string) => ReadonlyArray<string>

/** The source files that a build is told are its own. The window's are the same for every core. */
export const PanicPath = "app/desktop/gpui/src/finder.rs"

/** The helper of the main line, from its source. */
export const MainCore: Core = (dsn) => {
  const build = JSON.stringify({ dsn, source: [PanicPath] })
  const define = `FIND3R_REPORT_BUILD=${JSON.stringify(build)}`
  return ["bun", "--no-env-file", "--define", define, "app/desktop/main.bun.ts"]
}

/** Edge's service from `src/stage.blood`, which is told at its start whom it was built for. */
export const EdgeCore =
  (program: string): Core =>
  (dsn) => [program, JSON.stringify({ dsn, source: [PanicPath] })]

/** A certificate for this computer alone, which both cores trust when `NODE_EXTRA_CA_CERTS` names it. */
const Certificate = Effect.gen(function* () {
  const folder = yield* Folder
  const [key, cert] = [join(folder, "key.pem"), join(folder, "cert.pem")]
  const curve = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"]
  const name = ["-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]
  yield* Effect.promise(() =>
    Bun.$`openssl req -x509 ${curve} -nodes -days 2 ${name} -keyout ${key} -out ${cert}`.quiet()
  )
  return { key, cert }
})

/** A way there on which nothing comes back before `release`, so that no connection is made until then. */
const Gate = Effect.fnUntraced(function* (to: number) {
  const opened = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      net.createServer((near) => {
        const far = net.connect(to, "127.0.0.1")
        near.on("error", () => far.destroy())
        far.on("error", () => near.destroy())
        near.pipe(far)
        void released.promise.then(() => far.pipe(near))
        opened.resolve()
      })
    ),
    (server) => Effect.sync(() => server.close())
  )
  yield* Effect.promise(() => new Promise<void>((done) => server.listen(0, "127.0.0.1", done)))
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  return { port, opened: Effect.promise(() => opened.promise), release: Effect.sync(() => released.resolve()) }
})

const EmptyBucket = `<?xml version="1.0"?><ListBucketResult><Name>photo</Name><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>`

/** The status of an answer. "reset" cuts the line once the letter is there, and "silent" says nothing. */
export type Mood = number | "reset" | "silent"

const Letter = Schema.fromJsonString(
  Schema.Struct({
    event_id: Schema.optionalKey(Schema.String),
    release: Schema.optionalKey(Schema.String),
    timestamp: Schema.optionalKey(Schema.Finite),
    exception: Schema.optionalKey(Schema.Struct({ values: Schema.Array(Schema.Struct({ type: Schema.String })) })),
    items: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          type: Schema.String,
          value: Schema.Finite,
          unit: Schema.optionalKey(Schema.String)
        })
      )
    )
  })
)
type Letter = Schema.Schema.Type<typeof Letter>

/** In words, without what differs between two runs: a defect by its kind, a count with its number, a time without. */
const wordOf = ({ exception, items = [] }: Letter) => [
  ...(exception?.values ?? []).map(({ type }) => type),
  ...items.map(({ name, type, unit, value }) => (type === "counter" ? `${name} ${value}` : `${name} ${type} ${unit}`))
]

const Record = Schema.fromJsonString(ReportRecord)

export const Stage = Effect.fnUntraced(function* (core: Core) {
  const { cert, key } = yield* Certificate
  const directory = yield* Folder
  const file = join(directory, DataPath.REPORT)
  const letter: Letter[] = []
  const body: string[] = []
  let mood: Mood = 200
  const open = (port: number) =>
    Bun.serve({
      port,
      hostname: "127.0.0.1",
      tls: { key: Bun.file(key), cert: Bun.file(cert) },
      fetch: async (request, server) => {
        const text = await request.text()
        body.push(text)
        letter.push(Schema.decodeSync(Letter)(text.split("\n")[2] ?? ""))
        if (mood === "silent") {
          server.timeout(request, 0)
          return new Promise<Response>(() => {})
        }
        if (mood === "reset") {
          await server.stop(true)
          return new Response()
        }
        return new Response(null, { status: mood, headers: mood === 302 ? { location: "https://example.test/" } : {} })
      }
    })
  let receiver = open(0)
  const { port = 0 } = receiver
  yield* Effect.addFinalizer(() => Effect.promise(() => receiver.stop(true)))

  const start = (own: Readonly<Record<string, string>> = {}, at = port) =>
    Helper([...core(`https://abc@127.0.0.1:${at}/7`)], directory, {
      FIND3R_MASTER_KEY: "0".repeat(64),
      TZ: "Asia/Bangkok",
      NODE_EXTRA_CA_CERTS: cert,
      FIND3R_REPORT: "true",
      ...own
      // Its waits begin once it answers. How long a busy computer takes to start it says nothing about them.
    }).pipe(Effect.tap((core) => core.ask("AppStatus", null)))
  type Running = Effect.Success<ReturnType<typeof start>>
  const storage = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(EmptyBucket) })),
    (server) => Effect.promise(() => server.stop(true))
  )
  return {
    start,
    /** Another way to the receiver. `opened` waits until somebody goes it. */
    gate: Effect.suspend(() => Gate(port)),
    /** As the window ends it. */
    close: ({ child }: Running) =>
      Effect.promise(async () => {
        await child.stdin.end()
        return child.exited
      }),
    /** As `close`, without waiting for its end. */
    shut: ({ child }: Running) => Effect.promise(async () => void (await child.stdin.end())),
    /** Something that is counted once: `remote.connect 1`. */
    act: ({ ask }: Running) =>
      ask("RemoteConnect", {
        setting: { ...SettingOf("00000000-0000-4000-8000-000000000001", storage.port), bucket: ["photo"] },
        credential: { accessKeyId: "key", secretAccessKey: "secret" }
      }),
    kill: ({ child }: Running) =>
      Effect.promise(async () => {
        child.kill("SIGKILL")
        await child.exited
      }),
    say: (next: Mood) => Effect.sync(() => void (mood = next)),
    /** Nobody listens at the address any more. */
    leave: Effect.promise(() => receiver.stop(true)),
    /** Somebody does again, at the same address. */
    arrive: Effect.sync(() => void (receiver = open(port))),
    /** Waits until something arrives. */
    arrived: Effect.suspend(() => (letter.length > 0 ? Effect.void : Effect.fail("nothing"))).pipe(
      Effect.retry(Schedule.spaced("20 millis")),
      Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die("Nothing arrived.") })
    ),
    /** Waits until so many things have arrived since the last look whose words begin so. */
    came: (word: string, count = 1) =>
      Effect.suspend(() =>
        letter.flatMap(wordOf).filter((one) => one.startsWith(word)).length >= count
          ? Effect.void
          : Effect.fail("nothing")
      ).pipe(
        Effect.retry(Schedule.spaced("20 millis")),
        Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.die(`${word} did not arrive.`) })
      ),
    /** What arrived since the last look. */
    heard: Effect.sync(() => letter.splice(0).flatMap(wordOf).sort()),
    /** The defects that arrived since the last look, as they were sent. */
    event: Effect.sync(() => letter.splice(0).filter((one) => one.exception !== undefined)),
    body,
    write: (own: object) =>
      Effect.promise(() =>
        fs.writeFile(
          file,
          JSON.stringify({ choice: true, shown: 0, day: null, crash: [], used: null, notice: 2, ...own }),
          { mode: 0o600 }
        )
      ),
    read: Effect.promise(() => fs.readFile(file, "utf8").catch(() => undefined)).pipe(
      Effect.flatMap((text) =>
        text === undefined ? Effect.undefined : Effect.orDie(Schema.decodeEffect(Record)(text))
      )
    )
  }
})
export type Stage = Effect.Success<ReturnType<typeof Stage>>
