import { expect, it } from "@effect/vitest"
import { ConfigProvider, Effect, Option } from "effect"

import { IsLoopback } from "@/shared/config/host.config"

import { EnvConfig } from "./env.config"

const read = (env: Record<string, string>) =>
  Effect.provide(EnvConfig, ConfigProvider.layer(ConfigProvider.fromUnknown(env)))

it.effect("defaults to loopback, 8080 and the zone of this machine", () =>
  Effect.gen(function* () {
    const env = yield* read({})
    expect(env).toMatchObject({
      host: "127.0.0.1",
      keychainService: "homelab.find3r",
      port: 8080,
      timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone
    })
    expect(Option.isNone(env.password)).toBe(true)
  })
)

it.effect("reads each entry and hides secrets", () =>
  Effect.gen(function* () {
    const env = yield* read({
      FIND3R_PORT: "9000",
      FIND3R_ORIGIN: "https://files.test",
      FIND3R_KEYCHAIN_SERVICE: "homelab.find3r.edge",
      FIND3R_PASSWORD: "open-sesame",
      LOCALAPPDATA: String.raw`C:\Local`,
      TZ: "Asia/Bangkok"
    })
    expect(env.localData).toEqual(Option.some(String.raw`C:\Local`))
    expect(env.keychainService).toBe("homelab.find3r.edge")
    expect(env).toMatchObject({ port: 9000, origin: Option.some("https://files.test"), timeZone: "Asia/Bangkok" })
    expect(JSON.stringify(env)).not.toContain("open-sesame")
  })
)

it.effect("reads an empty zone as none, since compose files pass one on that way", () =>
  Effect.gen(function* () {
    expect((yield* read({ TZ: "" })).timeZone).toBe((yield* read({})).timeZone)
  })
)

it.effect("rejects a bad port and an origin with a path", () =>
  Effect.gen(function* () {
    yield* Effect.flip(read({ FIND3R_PORT: "0" }))
    yield* Effect.flip(read({ FIND3R_PORT: "web" }))
    yield* Effect.flip(read({ FIND3R_ORIGIN: "https://files.test/app" }))
  })
)

it("knows which hosts stay on this machine", () => {
  expect(["localhost", "a.localhost", "127.0.0.1", "127.9.9.9", "::1", "[::1]"].every(IsLoopback)).toBe(true)
  expect(["0.0.0.0", "::", "nas.local", "127.0.0.1.evil.test", "10.0.0.1"].some(IsLoopback)).toBe(false)
})
