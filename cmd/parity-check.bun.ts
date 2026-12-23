import { join } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Data, Duration, Effect, FileSystem, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"

import { Platform } from "@/shared/config/feature.config"

import { FileProblem, ParityEnvironment, ParityFile, ParityFolder, ScenarioFile, ScenarioProblem } from "./parity"

const root = join(import.meta.dirname, "..")
/** Ignored by git, like all evidence. */
const folder = join(root, ".eval/parity")
const limit = Duration.minutes(20)
const home = process.env["HOME"] ?? root
/**
 * A target directory of this checkout's own. In a shared one, another checkout's build takes the place of this one
 * between building and running, and the check would then judge the wrong app.
 */
const toolchain = {
  CARGO_TARGET_DIR: join(root, ".build/gpui-target"),
  PATH: `${process.env["PATH"] ?? ""}:${join(home, ".cargo/bin")}`
}

const Player = {
  [Platform.WEB]: ["bunx", "vitest", "run", "cmd/parity-web.test.ts"],
  [Platform.MAC]: ["cargo", "test", "--locked", "--manifest-path", "app/desktop/gpui/Cargo.toml", "--test", "parity"]
} as const satisfies Record<Platform, readonly [string, ...string[]]>

class ParityError extends Data.TaggedError("ParityError")<{ readonly message: string }> {}

/** Runs one app's player to its end and keeps what it prints. */
const run = Effect.fnUntraced(function* (platform: Platform, report: string, nonce: string) {
  const system = yield* FileSystem.FileSystem
  const log = join(folder, `${platform}.log`)
  const [command, ...argument] = Player[platform]
  const child = yield* ChildProcess.make(command, argument, {
    cwd: root,
    stdin: "ignore",
    env: { ...toolchain, [ParityEnvironment.REPORT]: report, [ParityEnvironment.RUN]: nonce },
    extendEnv: true
  })
  const [code] = yield* Effect.all([child.exitCode, Stream.run(child.all, system.sink(log))], { concurrency: 2 })
  if (code !== 0) return yield* new ParityError({ message: `the player ended with ${code}, see ${log}` })
}, Effect.scoped)

/** Judges what a player left. How the player ended can only make things worse. */
const play = Effect.fnUntraced(function* (platform: Platform, scenario: Parameters<typeof FileProblem>[0]) {
  const system = yield* FileSystem.FileSystem
  const nonce = crypto.randomUUID()
  const report = join(folder, `${platform}.json`)
  yield* system.remove(report, { force: true })
  const ended = yield* run(platform, report, nonce).pipe(
    Effect.timeout(limit),
    Effect.match({ onFailure: ({ message }) => [`${platform}: ${message}`], onSuccess: () => [] })
  )
  const text = yield* system.readFileString(report).pipe(Effect.orElseSucceed(() => undefined))
  return [...ended, ...FileProblem(scenario, text, { platform, run: nonce })]
})

/** `bun run check:parity` plays every scenario in both real interfaces and compares what could be seen. */
const program = Effect.gen(function* () {
  const system = yield* FileSystem.FileSystem
  yield* system.makeDirectory(folder, { recursive: true })
  const text = yield* system.readFileString(join(ParityFolder, ParityFile.SCENARIO))
  const { scenario } = yield* Schema.decodeEffect(Schema.fromJsonString(ScenarioFile))(text)
  const own = ScenarioProblem(scenario)
  const played = yield* Effect.forEach(Object.values(Platform), (platform) => play(platform, scenario), {
    concurrency: 2
  })
  const problem = [...own, ...played.flat()]
  if (problem.length > 0) {
    yield* Console.error(problem.join("\n"))
    return yield* new ParityError({ message: `${problem.length} problems in ${scenario.length} scenarios.` })
  }
  yield* Console.log(`Both apps pass ${scenario.length} scenarios, apart from the declared gaps.`)
})

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
