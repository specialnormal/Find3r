import { join, resolve } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, FileSystem, Stream } from "effect"
import { Argument, Command } from "effect/cli"
import { ChildProcess } from "effect/process"

import {
  EdgeAnswerProblem,
  EdgeArchive,
  EdgeError,
  EdgeFile,
  EdgeFileProblem,
  EdgeHost,
  EdgeNoticeProblem,
  EdgeReportProblem,
  ServiceProblem
} from "./edge"
import { ReadVersion, RunIn, RunInherit } from "./git.bun"
import { ReportBlood } from "./report"
import { Environment } from "./stage.bun"

/**
 * The part of a Find3r Edge package that is the same on every system.
 *
 *   service           builds the service and its C libraries into .build/edge/, and beside it the one that is never shipped,
 *                     which can be told whom to report to. FIND3R_REPORT_DSN, which only a release has, goes into the first
 *   name <host>       says what the archive of FIND3R_EDGE_VERSION is called
 *   check <host> <folder>   judges what a person unpacked there: its files, its notices, and that the service, which has
 *                     no JavaScript runtime in it, answers and works as the helper of the main line does
 */

const root = resolve(import.meta.dirname, "..")
const Place = {
  SERVICE: join(root, "edge/service"),
  /** See `native/cc_windows.c`, which it is built from. */
  COMPILER: join(root, ".build/edge/find3r-cc.exe"),
  BUILT: join(root, ".build/edge", process.platform === "win32" ? "find3r-service.exe" : "find3r-service"),
  /** `src/stage.blood`, for the scenarios of reports. */
  STAGE: join(root, ".build/edge", process.platform === "win32" ? "find3r-stage.exe" : "find3r-stage"),
  /** Where the service has whom it reports to. */
  REPORT: join(root, "edge/service/src/entity/build_entity.blood"),
  QUESTION: join(root, "app/desktop/frame/app-status.in.ndjson")
} as const
/** Each compares the unpacked service with the helper from source, over the same strict S3 server. */
const Live = ["cmd/twin.bun.test.ts", "cmd/disk.bun.test.ts", "cmd/loss.bun.test.ts", "cmd/crowd.bun.test.ts"] as const
/** What a Find3r that reports must do, whatever it is written in. */
const Report = ["cmd/report.bun.test.ts", "cmd/count.bun.test.ts"] as const
const Vitest = ["x", "--bun", "vitest", "run", "--config", "vitest.live.config.ts"] as const

const service = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  yield* file.makeDirectory(join(root, ".build/edge"), { recursive: true })
  yield* RunInherit("bun", "--no-env-file", join(root, "cmd/native.bun.ts"))
  yield* RunInherit("bash", join(root, "deploy/native.sh"))
  if (process.platform === "win32") {
    yield* RunIn(
      Place.SERVICE,
      "clang",
      "-O2",
      "-Wno-deprecated-declarations",
      "-o",
      Place.COMPILER,
      "native/cc_windows.c"
    )
    process.env["BLOOD_CC"] = Place.COMPILER
  }
  yield* RunIn(Place.SERVICE, "blood", "build", "service.stage.main", "-o", Place.STAGE)
  yield* Effect.acquireUseRelease(
    file.readFileString(Place.REPORT),
    (source) =>
      Effect.gen(function* () {
        const next = yield* ReportBlood(process.env["FIND3R_REPORT_DSN"], source)
        if (next !== source) yield* file.writeFileString(Place.REPORT, next)
        yield* RunIn(Place.SERVICE, "blood", "build", "-o", Place.BUILT, "--release")
      }),
    (source) => file.writeFileString(Place.REPORT, source)
  )
  const { size } = yield* file.stat(Place.BUILT)
  yield* Console.log(`${Place.BUILT} ${(Number(size) / 1_000_000).toFixed(1)} MB`)
})

const name = Effect.fnUntraced(function* (host: EdgeHost) {
  const version = process.env["FIND3R_EDGE_VERSION"] ?? `${yield* ReadVersion(root)}-edge.dev`
  yield* Console.log(EdgeArchive[host](version))
})

const ask = Effect.fnUntraced(
  function* (program: string, data: string) {
    const file = yield* FileSystem.FileSystem
    const child = yield* ChildProcess.make(program, [], {
      stdin: file.stream(Place.QUESTION),
      stderr: "inherit",
      env: Environment({ FIND3R_DATA_DIR: data, FIND3R_MASTER_KEY: "0".repeat(64) })
    })
    return yield* Stream.mkString(Stream.decodeText(child.stdout))
  },
  Effect.scoped,
  Effect.timeout("1 minute")
)

const live = Effect.fnUntraced(function* (test: ReadonlyArray<string>, own: Readonly<Record<string, string>>) {
  const child = yield* ChildProcess.make("bun", [...Vitest, ...test], {
    cwd: root,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, ...own }
  })
  const code = yield* child.exitCode
  if (code !== 0) return yield* new EdgeError({ message: `The live tests ended with ${code}.` })
}, Effect.scoped)

const check = Effect.fnUntraced(function* (host: EdgeHost, given: string) {
  const file = yield* FileSystem.FileSystem
  const folder = resolve(given)
  const found = yield* file.readDirectory(folder, { recursive: true })
  const kept = yield* Effect.filter(found, (one) =>
    Effect.map(file.stat(join(folder, one)), ({ type }) => type !== "Directory")
  )
  const own = EdgeFile[host]
  const program = join(folder, own.SERVICE)
  const text = (path: string) => file.readFileString(join(folder, path))
  const missing = EdgeFileProblem(host, kept)
  if (missing.length > 0) return yield* new EdgeError({ message: missing.join("\n") })
  const data = yield* file.makeTempDirectoryScoped()
  const problem = [
    ...ServiceProblem(host, yield* file.readFile(program)),
    ...EdgeReportProblem(yield* file.readFile(program), process.env["FIND3R_REPORT_DSN"]),
    ...EdgeNoticeProblem(yield* text(own.NOTICE)),
    ...((yield* text(own.LICENSE)) === (yield* file.readFileString(join(root, "LICENSE")))
      ? []
      : ["The LICENSE is another one."]),
    ...EdgeAnswerProblem(yield* ask(program, data), yield* ReadVersion(root))
  ]
  if (problem.length > 0) return yield* new EdgeError({ message: problem.join("\n") })
  yield* Console.log("The package holds its files, and no JavaScript runtime. Now its service works.")
  yield* live(Live, { FIND3R_EDGE: program })
  // They wait for a real clock, and a busy computer would make them late. So one file after the other.
  yield* live([...Report, "--no-file-parallelism"], { FIND3R_STAGE: Place.STAGE })
  yield* live(["cmd/helper.bun.test.ts", "--testNamePattern", "downloads"], { FIND3R_HELPER: program })
}, Effect.scoped)

const host = Argument.Literals("host", Object.values(EdgeHost))
const Edge = Command.make("edge").pipe(
  Command.withSubcommands([
    Command.make("service", {}, () => service),
    Command.make("name", { host }, ({ host }) => name(host)),
    Command.make("check", { host, folder: Argument.String("folder") }, ({ folder, host }) => check(host, folder))
  ])
)

Edge.pipe(Command.run({ version: "0" }), Effect.provide(BunServices.layer), BunRuntime.runMain)
