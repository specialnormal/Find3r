import { createHash, generateKeyPairSync } from "node:crypto"
import { join, sep } from "node:path"

import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, FileSystem, Redacted, Schedule, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"

import { DesktopFeed } from "./desktop"
import { ReadVersion, RunIn, RunInherit } from "./git.bun"
import { TrialBuild, TrialRelease, WindowsError } from "./windows"
import {
  BuildWindow,
  CheckKey,
  Folder,
  HelperFlag,
  IsEdge,
  PlainEnv,
  Root,
  Source,
  Tar,
  WindowsOnly
} from "./windows-kit.bun"

/**
 * Updates an installed app on Windows from its own window, as a person does, and looks at what is left:
 *
 *   held      another Find3r was opened with a double click, so it works in the folder and nothing can be exchanged. The
 *             old app opens again and keeps the download. Then the other one ends while the installer still tries, and the
 *             update goes through.
 *   shared    another Find3r only runs from the folder. Windows lets that be moved and not be removed, so the update goes
 *             through and leaves the old app behind. The updated app then updates itself again, which removes it.
 *   broken    the update looks right and its helper does not start. The old app comes back and keeps the download.
 *
 * `edge` plays it with the service of Find3r Edge, which `cmd/edge.bun.ts` has built.
 *
 * All of them are of the edge channel, with the `trial` feature and a key that is made here and forgotten. Neither talks to
 * GitHub: the signed document and the package lie where the download would have put them. `FIND3R_TRIAL_KIT` names a folder
 * with what an earlier run has built, so that another computer can play it without building anything.
 */

const Trial = { FOLDER: "Find3r-Edge", WINDOW: "Find3r-Edge.exe", HELPER: "find3r-service.exe" } as const
const Kit = {
  OLD: "old.exe",
  NEW: "new.exe",
  NEXT: "next.exe",
  HELPER: "helper.exe",
  FRAIL: "frail.exe",
  LICENSE: "LICENSE",
  NOTICE: "THIRD-PARTY-NOTICES.txt",
  KEY: "trial.json"
} as const
const KeyFile = Schema.fromJsonString(
  Schema.Struct({ secret: Schema.String, pin: Schema.String, version: Schema.String })
)
/** What the installer calls the old app that starts again, and the new one. */
const Start = { UPDATED: "--updated", RESTORED: "--restored" } as const

const given = process.env["FIND3R_TRIAL_KIT"]
const kit = given ?? join(Folder.WORK, "trial-kit")
const evidence = given === undefined ? Folder.EVIDENCE : join(kit, "..", "evidence")
/** People have spaces and other scripts in their folder names. */
const ground = join(kit, "..", "ลอง update")

const buildKit = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  yield* file.remove(kit, { recursive: true, force: true })
  yield* file.makeDirectory(kit, { recursive: true })
  const version = yield* ReadVersion(Root)
  const pair = generateKeyPairSync("ed25519")
  const pin = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex")
  const secret = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  const window = (output: string, build: TrialBuild) =>
    BuildWindow(join(kit, output), ["--features", "trial"], {
      FIND3R_TRIAL_PIN: pin,
      FIND3R_BUILD_CHANNEL: "edge",
      FIND3R_BUILD_VERSION: build.version,
      FIND3R_BUILD_SEQUENCE: String(build.sequence),
      FIND3R_BUILD_COMMIT: build.commit
    })
  yield* Effect.all(
    [
      // One after the other, for Cargo builds both in the same place.
      Effect.forEach([Kit.OLD, Kit.NEW, Kit.NEXT], (output, index) => window(output, TrialBuild(version, index + 1)), {
        discard: true
      }),
      IsEdge
        ? file.copyFile(join(Root, Source.SERVICE), join(kit, Kit.HELPER))
        : RunInherit("bun", "build", ...HelperFlag, Source.HELPER, "--outfile", join(kit, Kit.HELPER)),
      RunInherit("bun", "build", ...HelperFlag, "cmd/frail-helper.bun.ts", "--outfile", join(kit, Kit.FRAIL)),
      RunInherit(
        "bun",
        "--no-env-file",
        "cmd/notice.bun.ts",
        IsEdge ? "edge-windows" : "windows",
        join(kit, Kit.NOTICE)
      ),
      file.copyFile(join(Root, "LICENSE"), join(kit, Kit.LICENSE))
    ],
    { concurrency: "unbounded", discard: true }
  )
  yield* file.writeFileString(join(kit, Kit.KEY), JSON.stringify({ secret, pin, version }))
})

const hashOf = Effect.fnUntraced(function* (path: string) {
  const file = yield* FileSystem.FileSystem
  return createHash("sha256")
    .update(yield* file.readFile(path))
    .digest("hex")
})

/** PowerShell comes with every Windows. What it says is read as UTF-8, for the sake of the folder names. */
const ask = Effect.fnUntraced(function* (script: string) {
  const child = yield* ChildProcess.make(
    "powershell.exe",
    ["-NoProfile", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`],
    { stdin: "ignore", stderr: "inherit", env: PlainEnv({}) }
  )
  return (yield* Stream.mkString(Stream.decodeText(child.stdout))).trim()
}, Effect.scoped)

interface Running {
  readonly id: string
  readonly path: string
  readonly line: string
}
const listRunning = Effect.fnUntraced(function* (folder: string) {
  const name = `Name='${Trial.WINDOW}' OR Name='${Trial.HELPER}'`
  const text = yield* ask(
    `Get-CimInstance Win32_Process -Filter "${name}" | ForEach-Object { "$($_.ProcessId)|$($_.ExecutablePath)|$($_.CommandLine)" }`
  )
  const all = text.split(/\r?\n/).map((one): Running => {
    const [id = "", path = "", line = ""] = one.split("|")
    return { id, path, line }
  })
  return all.filter((one) => one.path.toLowerCase().startsWith(join(folder, sep).toLowerCase()))
})

const waitFor = <E, R>(what: string, seconds: number, seen: Effect.Effect<boolean, E, R>) =>
  seen.pipe(
    Effect.repeat({ until: (yes) => yes, schedule: Schedule.spaced("250 millis") }),
    Effect.timeoutOrElse({
      duration: `${seconds} seconds`,
      orElse: () => Effect.fail(new WindowsError({ message: `Not within ${seconds} seconds: ${what}.` }))
    })
  )
const sure = (what: string, yes: boolean) =>
  yes ? Effect.void : Effect.fail(new WindowsError({ message: `Not so: ${what}.` }))

/** An installation of the old app. */
const install = Effect.fnUntraced(function* (name: string) {
  const file = yield* FileSystem.FileSystem
  const { pin, secret, version } = yield* Effect.flatMap(
    file.readFileString(join(kit, Kit.KEY)),
    Schema.decodeUnknownEffect(KeyFile)
  )
  const base = join(ground, name)
  const [data, folder] = [join(base, "data"), join(base, "app", Trial.FOLDER)]
  // Not the installer's own folder beside the app, because an update may come after another.
  for (const one of [data, folder]) yield* file.remove(one, { recursive: true, force: true })
  const fill = Effect.fnUntraced(function* (to: string, window: string, service: string) {
    yield* file.makeDirectory(to, { recursive: true })
    yield* file.copyFile(join(kit, window), join(to, Trial.WINDOW))
    yield* file.copyFile(join(kit, service), join(to, Trial.HELPER))
    for (const one of [Kit.LICENSE, Kit.NOTICE]) yield* file.copyFile(join(kit, one), join(to, one))
  })
  yield* fill(folder, Kit.OLD, Kit.HELPER)
  const archive = join(data, "update-edge", "package")
  /** Puts an update where the download would have put it, ready to be installed. */
  const offer = Effect.fnUntraced(function* (window: string, sequence: number, helper: string) {
    const next = join(base, "next")
    yield* file.remove(next, { recursive: true, force: true })
    yield* fill(join(next, Trial.FOLDER), window, helper)
    yield* RunIn(next, Tar, "-a", "-c", "-f", "package.zip", Trial.FOLDER)
    yield* file.makeDirectory(join(archive, ".."), { recursive: true })
    yield* file.rename(join(next, "package.zip"), archive)
    const { size } = yield* file.stat(archive)
    const release = TrialRelease(TrialBuild(version, sequence), { size: Number(size), sha256: yield* hashOf(archive) })
    const document = yield* DesktopFeed(release, Redacted.make(secret), pin)
    yield* file.writeFileString(
      join(data, "update.json"),
      JSON.stringify({
        automatic: true,
        // Asked just now, so that nobody asks GitHub.
        asked: Date.now(),
        found: null,
        downloads: false,
        skipped: null,
        document: JSON.stringify(document),
        highest: release.sequence
      })
    )
  })
  const script = join(base, "script")
  yield* file.writeFileString(script, "ready\nupdate\n")
  const tried = join(base, "tried")
  const work = join(base, "app", `.${Trial.FOLDER}.update`)

  const isOf = (which: string) =>
    Effect.gen(function* () {
      return (yield* hashOf(join(folder, Trial.WINDOW))) === (yield* hashOf(join(kit, which)))
    }).pipe(Effect.orElseSucceed(() => false))
  const isRunning = (how: string) => Effect.map(listRunning(folder), (all) => all.some((one) => one.line.includes(how)))
  /** Opens the window, which then restarts into the update by itself. */
  const restart = ChildProcess.make(join(folder, Trial.WINDOW), [], {
    // As a double click does.
    cwd: folder,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    env: PlainEnv({
      FIND3R_DATA_DIR: data,
      FIND3R_MASTER_KEY: CheckKey,
      FIND3R_DRIVE: script,
      FIND3R_TRIED: tried,
      RUST_BACKTRACE: "1"
    })
  }).pipe(
    Effect.flatMap((child) => child.exitCode),
    Effect.scoped
  )
  /** As a person closes it. Nothing of it may be left, neither the helper nor the installer's own copy. */
  const close = Effect.gen(function* () {
    for (const one of yield* listRunning(folder)) {
      if (one.path.endsWith(Trial.WINDOW)) yield* ask(`[void](Get-Process -Id ${one.id}).CloseMainWindow()`)
    }
    yield* waitFor(
      "the app has ended",
      30,
      Effect.map(listRunning(folder), (all) => all.length === 0)
    )
    yield* waitFor(
      "the installer has cleaned up",
      40,
      Effect.map(file.readDirectory(work), (all) => all.every((one) => !one.startsWith("apply-")))
    )
  })
  return {
    base,
    work,
    folder,
    archive,
    offer,
    tried,
    isOf,
    isRunning,
    restart,
    close,
    pending: join(work, "pending"),
    previous: join(work, "previous")
  }
})
type Installed = Effect.Success<ReturnType<typeof install>>

/** The old app is whole and open again, and the download is still there for another try. */
const isBack = Effect.fnUntraced(function* (app: Installed, seconds: number) {
  const file = yield* FileSystem.FileSystem
  yield* waitFor("the old app is open again", seconds, app.isRunning(Start.RESTORED))
  yield* sure("the old app is installed", yield* app.isOf(Kit.OLD))
  yield* sure("the download is still there", yield* file.exists(app.archive))
  yield* sure(
    "no exchange is left half done",
    !(yield* file.exists(app.pending)) && !(yield* file.exists(app.previous))
  )
})

const photograph = (name: string) =>
  ask(
    `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $a=[Windows.Forms.SystemInformation]::VirtualScreen; ` +
      `$b=New-Object Drawing.Bitmap $a.Width,$a.Height; $g=[Drawing.Graphics]::FromImage($b); ` +
      `$g.CopyFromScreen($a.Location,[Drawing.Point]::Empty,$a.Size); $b.Save('${join(evidence, name)}')`
  )

/** A second Find3r with a folder of its own for its data. Its helper runs until its input ends. */
const other = (app: Installed, cwd: string) =>
  ChildProcess.make(join(app.folder, Trial.HELPER), [], {
    cwd,
    stdin: Stream.never,
    stdout: "ignore",
    stderr: "inherit",
    env: PlainEnv({ FIND3R_DATA_DIR: join(app.base, "other"), FIND3R_MASTER_KEY: CheckKey })
  })

/** The new app is open, whole, and has told the installer so. */
const isUpdated = Effect.fnUntraced(function* (app: Installed, window: string = Kit.NEW) {
  const file = yield* FileSystem.FileSystem
  yield* waitFor("the new app is open", 150, app.isRunning(Start.UPDATED))
  // It keeps the download until it has told the installer that it works.
  yield* waitFor(
    "the download is used up",
    90,
    Effect.map(file.exists(app.archive), (yes) => !yes)
  )
  yield* sure("the new app is installed", yield* app.isOf(window))
  yield* waitFor(
    "the installer has ended",
    30,
    Effect.map(file.readDirectory(app.work), (all) => all.every((one) => !one.startsWith("apply-")))
  )
  yield* sure("the new app still runs", yield* app.isRunning(Start.UPDATED))
})

const held = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const app = yield* install("held")
  yield* app.offer(Kit.NEW, 2, Kit.HELPER)
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* other(app, app.folder)
      yield* app.restart
      yield* isBack(app, 120)
      yield* app.isRunning("find3r-service").pipe(Effect.flatMap((yes) => sure("the other one still runs", yes)))
    })
  )
  yield* app.close
  yield* Console.log("held: the old app came back, with its download.")

  yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* other(app, app.folder)
      yield* app.restart
      yield* waitFor("the installer has begun", 120, file.exists(app.pending))
      yield* Effect.sleep("3 seconds")
      yield* sure("a program that runs holds the folder", yield* app.isOf(Kit.OLD))
      yield* child.kill()
    })
  )
  yield* isUpdated(app)
  yield* sure(
    "nothing is left of the old app",
    !(yield* file.exists(app.previous)) && !(yield* file.exists(app.pending))
  )
  yield* Effect.sleep("3 seconds")
  yield* photograph("updated.png")
  yield* app.close
  yield* Console.log("held: once the folder was free, the update went through.")
})

const shared = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const app = yield* install("shared")
  yield* app.offer(Kit.NEW, 2, Kit.HELPER)
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* other(app, app.base)
      yield* app.restart
      yield* isUpdated(app)
      yield* sure("the old app is still in use", yield* file.exists(app.previous))
    })
  )
  yield* app.close
  yield* Console.log("shared: the update went through beside another Find3r, which still had the old app.")

  yield* app.offer(Kit.NEXT, 3, Kit.HELPER)
  yield* sure("the old app is still there", yield* file.exists(app.previous))
  yield* app.restart
  yield* isUpdated(app, Kit.NEXT)
  yield* sure("nothing is left", !(yield* file.exists(app.previous)) && !(yield* file.exists(app.pending)))
  yield* app.close
  yield* Console.log("shared: the updated app updated itself again, which removed what was left.")
})

const broken = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const app = yield* install("broken")
  yield* app.offer(Kit.NEW, 2, Kit.FRAIL)
  yield* app.restart
  // The installer waits a minute for the new window to say that it works.
  yield* isBack(app, 180)
  yield* sure("the new app was really tried", yield* file.exists(app.tried))
  yield* app.close
  yield* Console.log("broken: the new app was tried, and the old one came back with its download.")
})

const program = Effect.gen(function* () {
  yield* WindowsOnly
  const file = yield* FileSystem.FileSystem
  if (given === undefined) yield* buildKit
  yield* file.makeDirectory(evidence, { recursive: true })
  yield* Effect.all([held, shared, broken], { concurrency: "unbounded", discard: true }).pipe(
    // Whatever went wrong, nothing keeps running on the computer of whoever tried it.
    Effect.ensuring(
      Effect.flatMap(listRunning(ground), (all) =>
        Effect.forEach(all, (one) => ask(`Stop-Process -Force -Id ${one.id} -ErrorAction SilentlyContinue`), {
          discard: true
        })
      ).pipe(Effect.ignore)
    )
  )
})

BunRuntime.runMain(Effect.provide(program, BunServices.layer))
