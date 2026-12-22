import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, it } from "@effect/vitest"
import { Clock, Config, Effect, Fiber, Layer, Redacted, Schedule } from "effect"
import { Socket } from "effect/socket"
import { TestClock } from "effect/testing"

import { ConnectionLayer } from "@/client/adapter/connection.adapter"
import { FinderClient, FinderClientFrom } from "@/client/adapter/finder.adapter"
import { JobReason } from "@/shared/config/error.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { HttpRoute } from "@/shared/config/transfer.config"
import { BucketName, EntryName, FolderPrefix } from "@/shared/dto/key.dto"
import { RemoteDraft, RemoteId } from "@/shared/dto/remote.dto"

/** Docker kills a container this long after it asked it to stop. */
const GRACE = 10_000
const listing = `<?xml version="1.0"?><ListBucketResult><Name>photo</Name><Prefix></Prefix><KeyCount>0</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated></ListBucketResult>`

/** An S3 server that has no object and never answers a write. */
const silent = Effect.acquireRelease(
  Effect.sync(() => {
    const written = Promise.withResolvers<void>()
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: ({ method }) => {
        if (method === "HEAD") return new Response(null, { status: 404 })
        if (method === "GET") return new Response(listing, { headers: { "content-type": "application/xml" } })
        written.resolve()
        return new Promise<Response>(() => undefined)
      }
    })
    return { endpoint: `http://127.0.0.1:${server.port}`, server, written: written.promise }
  }),
  ({ server }) => Effect.promise(() => server.stop(true))
)

/** The real web server over this directory, and a client that is connected to it. */
const running = Effect.fnUntraced(function* (directory: string) {
  const port = yield* Effect.promise(async () => {
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
    const free = String(probe.port)
    await probe.stop(true)
    return free
  })
  const env = {
    PATH: yield* Config.String("PATH"),
    FIND3R_DATA_DIR: directory,
    FIND3R_HOST: "127.0.0.1",
    FIND3R_PORT: port
  }
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.spawn(["bun", "--no-env-file", "app/api/main.bun.ts"], { env, stdout: "ignore", stderr: "ignore" })
    ),
    (process) => Effect.sync(() => process.kill("SIGKILL"))
  )
  const host = `127.0.0.1:${port}`
  yield* Effect.tryPromise(() => fetch(`http://${host}${HttpRoute.HEALTH}`)).pipe(
    Effect.retry({ schedule: Schedule.spaced(100), times: 100 })
  )
  const open = (url: string): WebSocket =>
    Reflect.construct(WebSocket, [url, { headers: { origin: `http://${host}` } }])
  const socket = Socket.layerWebSocket(`ws://${host}${HttpRoute.RPC}`).pipe(
    Layer.provide(Layer.succeed(Socket.WebSocketConstructor, open))
  )
  const client = yield* Layer.build(FinderClientFrom(socket).pipe(Layer.provide(ConnectionLayer)))
  return { child, rpc: Effect.provide(FinderClient, client) }
})

it.effect(
  "a server whose provider never answers a write stops in time, and keeps the name reserved after a restart",
  () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => fs.mkdtemp(join(tmpdir(), "find3r-stop-"))),
        (path) => Effect.promise(() => fs.rm(path, { recursive: true, force: true }))
      )
      const { endpoint, written } = yield* silent
      const remoteId = RemoteId.make(crypto.randomUUID())
      const secret = Redacted.make("find3r-local-test")
      const folder = {
        location: { remoteId, bucket: BucketName.make("photo"), prefix: FolderPrefix.make("") },
        name: EntryName.make("new")
      }

      const first = yield* running(directory)
      const rpc = yield* first.rpc
      const setting = {
        id: remoteId,
        name: "Silent",
        provider: Provider.CUSTOM,
        endpoint,
        region: "us-east-1",
        addressing: Addressing.PATH,
        bucket: []
      }
      yield* rpc.RemoteSave(RemoteDraft.make({ setting, credential: { accessKeyId: secret, secretAccessKey: secret } }))
      const creating = yield* Effect.forkChild(Effect.exit(rpc.FolderCreate(folder)))
      yield* Effect.promise(() => written)
      const start = yield* Clock.currentTimeMillis
      first.child.kill("SIGTERM")
      yield* Effect.promise(() => first.child.exited)
      expect((yield* Clock.currentTimeMillis) - start).toBeLessThan(GRACE)
      yield* Fiber.interrupt(creating)

      const second = yield* running(directory)
      const refused = yield* Effect.flip((yield* second.rpc).FolderCreate(folder))
      expect(refused).toMatchObject({ _tag: "JobRejected", reason: JobReason.RESERVED })
      // Real processes need real time.
    }).pipe(TestClock.withLive),
  60_000
)
