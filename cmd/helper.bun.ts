import { BunRuntime, BunStdio } from "@effect/platform-bun"
import { Layer, Logger } from "effect"

import { SampleHelperLayer } from "./frame"

/** `bun cmd/helper.bun.ts` stands in for the Mac helper: every call answers from memory over real stdio. */
SampleHelperLayer.pipe(
  Layer.provide(BunStdio.layer),
  Layer.provide(Layer.succeed(Logger.LogToStderr, true)),
  Layer.launch,
  BunRuntime.runMain
)
