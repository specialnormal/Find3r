import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, Effect, FileSystem, Schema } from "effect"

import pin from "@/deploy/desktop.json"

import { DesktopBuild, DesktopFeed } from "./desktop"

/** No network, no GitHub token and no shell. A private key is present only for this step. */
const sign = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const input = yield* file.readFileString(".build/announcement/build.json")
  const build = yield* Schema.decodeEffect(Schema.fromJsonString(DesktopBuild))(input)
  const key = yield* Config.Redacted("DESKTOP_SIGNING_KEY")
  const envelope = yield* DesktopFeed(build, key, pin[build.channel])
  yield* file.writeFileString(".build/announcement/signed.json", JSON.stringify(envelope) + "\n")
})

sign.pipe(Effect.provide(BunServices.layer), BunRuntime.runMain)
