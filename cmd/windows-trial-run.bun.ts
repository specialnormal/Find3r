/**
 * TRIAL, deleted after it: the steps of `.github/workflows/trial.yml`. A plain script without Effect, like
 * `cmd/windows-trial.bun.ts`, and without packages, so that it also reports when their installation failed.
 *
 *   bun cmd/windows-trial-run.bun.ts <step>
 *
 * Every step writes `PASS|FAIL <name>: <detail>` to `.eval/windows-trial/result.txt`, to the log and to the summary.
 */
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"

const out = resolve(".eval/windows-trial")
const manifest = "app/desktop/gpui/Cargo.toml"
const resultFile = join(out, "result.txt")
const packed = join(out, "..", "windows-trial-pack")

const append = async (file: string | undefined, text: string) => {
  if (file) await fs.appendFile(file, text)
}
const say = async (ok: boolean, name: string, detail: string) => {
  const line = `${ok ? "PASS" : "FAIL"} ${name}: ${detail.replaceAll(/\s*\r?\n\s*/g, " | ").slice(0, 1_500)}`
  console.log(line)
  await append(resultFile, `${line}\n`)
  await append(process.env["GITHUB_STEP_SUMMARY"], `${line}\n\n`)
}
const setEnv = async (name: string, value: string) => {
  process.env[name] = value
  await append(process.env["GITHUB_ENV"], `${name}=${value}\n`)
}
const seconds = (start: number) => `${Math.round((performance.now() - start) / 1000)} s`
const megabyte = (size: number) => `${(size / 2 ** 20).toFixed(1)} MB`
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

interface RunOption {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly quiet?: boolean
  /** Ends the program after so many seconds. */
  readonly limit?: number
}
/** Runs a program to its end. Its output goes to the log of the step and to `<log>.log`. */
const run = async (log: string, command: string[], { env = {}, limit = 5_400, quiet = false }: RunOption = {}) => {
  const start = performance.now()
  const text: string[] = []
  const child = Bun.spawn(command, {
    env: { ...process.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: limit * 1_000
  })
  const follow = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    for await (const piece of stream) {
      const some = decoder.decode(piece, { stream: true })
      text.push(some)
      if (!quiet) process.stdout.write(some)
    }
  }
  await Promise.all([follow(child.stdout), follow(child.stderr), child.exited])
  const all = text.join("")
  await fs.writeFile(join(out, `${log}.log`), all)
  return { code: child.exitCode, signal: child.signalCode, text: all, took: seconds(start) }
}
/** The first line a program prints, or why there is none. */
const ask = async (...command: string[]) => {
  try {
    const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", stdin: "ignore" })
    const [output, error] = [await new Response(child.stdout).text(), await new Response(child.stderr).text()]
    return (output.trim() || error.trim()).split(/\r?\n/)[0] ?? ""
  } catch (error) {
    return messageOf(error)
  }
}
/** The lines that tell what went wrong, of a long log. */
const tail = (text: string, count = 12) =>
  text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .slice(-count)
    .join("\n")

const sizeOf = async (path: string): Promise<number> => {
  const found = await fs.lstat(path).catch(() => undefined)
  if (!found) return 0
  if (!found.isDirectory()) return found.size
  let size = 0
  for (const name of await fs.readdir(path)) size += await sizeOf(join(path, name))
  return size
}
const diskLine = async () => {
  const seen: string[] = []
  for (const root of ["C:\\", "D:\\"]) {
    const disk = await fs.statfs(root).catch(() => undefined)
    if (disk) seen.push(`${root} ${megabyte(disk.bavail * disk.bsize)} free of ${megabyte(disk.blocks * disk.bsize)}`)
  }
  return seen.join(", ")
}
const target = () => process.env["CARGO_TARGET_DIR"] ?? join(homedir(), ".cache", "find3r-gpui-target")
const releaseOf = (folder: string, name: string) => join(folder, "release", `${name}.exe`)
const powershell = (...argument: string[]) => [
  "powershell.exe",
  "-NoProfile",
  "-ExecutionPolicy",
  "Bypass",
  "-File",
  "cmd\\windows-trial.ps1",
  ...argument
]

const studio = async () => {
  const where = "C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe"
  return ask(where, "-latest", "-products", "*", "-property", "installationPath")
}
const newest = async (folder: string) =>
  (await fs.readdir(folder).catch(() => [])).sort((left, right) => Bun.semver.order(lead(right), lead(left)))
/** `10.0.26100.0` has one part too many for `semver`. */
const lead = (version: string) => (/^\d+\.\d+\.\d+/.test(version) ? version.split(".").slice(0, 3).join(".") : "0.0.0")

const dumpbin = async () => {
  const tool = join(await studio(), "VC", "Tools", "MSVC")
  const [version = ""] = await newest(tool)
  return join(tool, version, "bin", "Hostx64", "x64", "dumpbin.exe")
}
const importOf = async (log: string, exe: string) => {
  const { text } = await run(log, [await dumpbin(), "/nologo", "/dependents", exe], { quiet: true })
  return text.split(/\r?\n/).flatMap((line) => /^\s+(\S+\.(?:dll|drv))\s*$/i.exec(line)?.[1] ?? [])
}
/** 2 is a program with a window, 3 one with a console. */
const subsystemOf = async (exe: string) => {
  if (process.platform !== "win32") return 0
  const head = Buffer.from(await Bun.file(exe).slice(0, 4_096).arrayBuffer())
  return head.readUInt16LE(head.readUInt32LE(0x3c) + 0x5c)
}

const toolchain = async () => {
  await setEnv("TRIAL_START", String(Date.now()))
  const free = async (root: string) => {
    const disk = await fs.statfs(root).catch(() => undefined)
    return disk ? disk.bavail * disk.bsize : 0
  }
  // Short, because a target folder nests deeply.
  const drive = (await free("D:\\")) > (await free("C:\\")) ? "D:" : "C:"
  await setEnv("CARGO_TARGET_DIR", `${drive}\\t`)
  const kit = "C:\\Program Files (x86)\\Windows Kits\\10\\bin"
  const sdk = (await newest(kit)).filter((name) => name.startsWith("10."))
  const compiler = sdk.map((version) => join(kit, version, "x64", "fxc.exe")).find((path) => existsSync(path))
  if (compiler) await setEnv("GPUI_FXC_PATH", compiler)
  const tool = await newest(join(await studio(), "VC", "Tools", "MSVC"))
  await say(compiler !== undefined, "P1-fxc", compiler ?? `none below ${kit}`)
  const detail = [
    await ask("rustc", "--version"),
    await ask("cargo", "--version"),
    `bun ${Bun.version}`,
    `node ${await ask("node", "--version")}`,
    `Visual Studio ${await studio()}`,
    `MSVC ${tool.join(", ")}`,
    `Windows SDK ${sdk.join(", ")}`,
    await ask("cmd.exe", "/d", "/c", "ver"),
    `${navigator.hardwareConcurrency} processors`,
    `git core.autocrlf ${await ask("git", "config", "core.autocrlf")}`
  ]
  await say(tool.length > 0 && sdk.length > 0, "P1-toolchain", detail.join("; "))
  await say(true, "P1-disk-before", `${await diskLine()}; target folder ${target()}`)
}

const build = async () => {
  const command = ["cargo", "build", "--release", "--locked", "--manifest-path", manifest]
  const done = await run("p2-build", [...command, "--bin", "find3r-gpui", "--bin", "find3r-fake"])
  const exe = releaseOf(target(), "find3r-gpui")
  const made = done.code === 0 && existsSync(exe) && existsSync(releaseOf(target(), "find3r-fake"))
  if (!made) return say(false, "P2-build", `exit ${done.code} after ${done.took}: ${errorOf(done.text)}`)
  await fs.mkdir(packed, { recursive: true })
  await fs.copyFile(exe, join(packed, "find3r-gpui.exe"))
  const size = `target folder ${megabyte(await sizeOf(target()))}, exe ${megabyte(await sizeOf(exe))}`
  await say(true, "P2-build", `cold release build in ${done.took}, ${size}`)
  await say((await subsystemOf(exe)) === 2, "P2-subsystem", `subsystem ${await subsystemOf(exe)} (2 opens no console)`)
  await say(true, "P2-import", (await importOf("p2-import", exe)).join(", "))
}
/** Cargo's errors, or the end of the log when it names none. */
const errorOf = (text: string) => {
  const line = text.split(/\r?\n/)
  const found = line.flatMap((one, at) => (one.startsWith("error") ? [line.slice(at, at + 4).join(" ")] : []))
  return found.length > 0 ? found.slice(0, 6).join("\n") : tail(text)
}

const buildStatic = async () => {
  const folder = `${target()}s`
  const done = await run(
    "p2-static",
    [
      "cargo",
      "build",
      "--release",
      "--locked",
      "--manifest-path",
      manifest,
      "--bin",
      "find3r-gpui",
      "--bin",
      "find3r-fake"
    ],
    { env: { CARGO_TARGET_DIR: folder, RUSTFLAGS: "-C target-feature=+crt-static" } }
  )
  const exe = releaseOf(folder, "find3r-gpui")
  if (done.code !== 0) return say(false, "P2-static-crt", `exit ${done.code} after ${done.took}: ${errorOf(done.text)}`)
  const imported = await importOf("p2-static-import", exe)
  const runtime = imported.filter((name) => /^(?:vcruntime|msvcp|ucrtbase|api-ms-win-crt)/i.test(name))
  const detail = `links in ${done.took}, exe ${megabyte(await sizeOf(exe))}, C runtime imports [${runtime.join(", ")}]`
  await say(runtime.length === 0, "P2-static-crt", `${detail}, all imports ${imported.join(", ")}`)
  await stage()
  await show("P6-static-crt", exe, { FIND3R_SERVICE: releaseOf(folder, "find3r-fake") })
}

const test = async () => {
  const done = await run("p3-cargo-test", ["cargo", "test", "--locked", "--no-fail-fast", "--manifest-path", manifest])
  const total = [...done.text.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)]
  const sum = (index: number) => total.reduce((all, one) => all + Number(one[index]), 0)
  const failed = [...done.text.matchAll(/^test (\S+) \.\.\. FAILED/gm)].map((one) => one[1])
  const reason = done.code === 0 ? "" : total.length === 0 ? errorOf(done.text) : `failed: ${failed.join(", ")}`
  await say(
    done.code === 0,
    "P3-cargo-test",
    `exit ${done.code} after ${done.took} with the build, ${sum(1)} passed, ${sum(2)} failed. ${reason}`
  )
  // One line for the reason of each, from the section Rust prints at the end.
  for (const [, name, text = ""] of done.text.matchAll(
    /^---- (\S+) stdout ----\r?\n([\s\S]*?)(?=^---- |^failures:)/gm
  )) {
    await say(false, `P3-reason-${name}`, text.trim().slice(0, 500))
  }
}

/** The suites of the TypeScript part. Nothing in the trial waits for them; they show what the port must change. */
const suite = async () => {
  for (const [name, command] of [
    ["X1-vitest", ["bun", "run", "test"]],
    ["X2-live-adapter", ["bun", "run", "test:live"]]
  ] as const) {
    const done = await run(name.toLowerCase(), [...command], { env: { NO_COLOR: "1", CI: "1" }, limit: 900 })
    const text = Bun.stripANSI(done.text)
    const count = [...text.matchAll(/^\s*(?:Test Files|Tests)\s+.*$/gm)].map((one) =>
      one[0].trim().replaceAll(/\s+/g, " ")
    )
    const failed = [...new Set([...text.matchAll(/^\s*FAIL\s+(.*)$/gm)].map((one) => one[1]?.trim()))]
    const detail = `exit ${done.code} after ${done.took}. ${count.join("; ") || tail(text)}`
    await say(done.code === 0, name, detail)
    await fs.writeFile(join(out, `${name.toLowerCase()}-failed.txt`), failed.join("\n"))
    console.log(failed.join("\n"))
  }
}

const compileFlag = ["--minify", "--keep-names", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"]
const compile = (log: string, from: string, to: string, flag: string[]) =>
  run(log, ["bun", "build", "--compile", ...flag, ...compileFlag, from, "--outfile", to])

const wanted = '{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success"'
/** Asks a helper for its status over stdio, as `deploy/gpui.sh` does, and says what it wrote and how it ended. */
const talk = async (log: string, exe: string, endAtOnce: boolean) => {
  const data = await fs.mkdtemp(join(tmpdir(), "find3r-trial-data-"))
  const start = performance.now()
  const child = Bun.spawn([exe], {
    env: {
      ...process.env,
      FIND3R_DATA_DIR: join(data, "own"),
      FIND3R_MASTER_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 40_000
  })
  const error = new Response(child.stderr).text()
  const frame = await Bun.file("app/desktop/frame/app-status.in.ndjson").text()
  /** A program that has already ended takes nothing. What it left behind tells more than that. */
  const feed = async (work: () => unknown) => {
    try {
      await work()
    } catch (error) {
      console.log(`stdin: ${messageOf(error)}`)
    }
  }
  await feed(async () => {
    child.stdin.write(frame)
    await child.stdin.flush()
  })
  if (endAtOnce) await feed(() => child.stdin.end())
  let answer = ""
  const decoder = new TextDecoder()
  const reader = child.stdout.getReader()
  const late = Bun.sleep(20_000).then(() => undefined)
  while (!answer.includes("\n")) {
    const piece = await Promise.race([reader.read(), late])
    if (piece === undefined || piece.done) break
    answer += decoder.decode(piece.value, { stream: true })
  }
  const took = seconds(start)
  if (!endAtOnce) await feed(() => child.stdin.end())
  const ended = await Promise.race([child.exited, Bun.sleep(12_000).then(() => "not within 12 s")])
  child.kill()
  const written = await error
  await fs.writeFile(join(out, `${log}.log`), `answer: ${answer}\nexit: ${ended}\nstderr:\n${written}`)
  const name = await fs.readdir(join(data, "own")).catch(() => [])
  await fs.rm(data, { recursive: true, force: true }).catch(() => undefined)
  const ok = answer.startsWith(wanted)
  const detail = `answer ${ok ? "right" : JSON.stringify(answer.slice(0, 300))} in ${took}, exit after stdin closed: ${ended}, data folder [${name.join(", ")}]`
  return { ok, detail, error: tail(written, 6) }
}

const real = "app/desktop/main.bun.ts"
const helper = async () => {
  await fs.mkdir(packed, { recursive: true })
  const own = join(packed, "real-service.exe")
  const variant = [
    ["aot-hidden", ["--aot", "--windows-hide-console"]],
    ["hidden", ["--windows-hide-console"]],
    ["aot", ["--aot"]]
  ] as const
  let chosen: readonly string[] | undefined
  for (const [name, flag] of variant) {
    const exe = join(packed, `${name}.exe`)
    const done = await compile(`p4-compile-${name}`, real, exe, [...flag])
    const made = done.code === 0 && existsSync(exe)
    const detail = made
      ? `${megabyte(await sizeOf(exe))} in ${done.took}, subsystem ${await subsystemOf(exe)}`
      : `exit ${done.code}: ${tail(done.text)}`
    await say(made, `P4-compile-${name}`, detail)
    if (!made || chosen) continue
    chosen = flag
    await fs.copyFile(exe, own)
  }
  if (!chosen) return say(false, "P4-stdio", "no variant compiled")
  const flag = [...chosen]

  const first = await talk("p4-stdio", own, true)
  await say(first.ok, "P4-stdio", first.detail)
  if (!first.ok) await say(first.error !== "", "P4-diagnosis", first.error || "nothing on stderr")
  const open = await talk("p4-stdio-open", own, false)
  await say(open.ok, "P4-stdio-kept-open", `${open.detail}${open.ok ? "" : `; ${open.error}`}`)

  // The same way of talking without a disk or a key, so that a failure above can be told from one of stdio.
  const memory = join(packed, "find3r-service.exe")
  const done = await compile("p4-compile-memory", "cmd/helper.bun.ts", memory, flag)
  if (done.code !== 0) return say(false, "P4-memory-helper", `exit ${done.code}: ${tail(done.text)}`)
  const other = await talk("p4-memory", memory, false)
  await say(other.ok, "P4-memory-helper", `${other.detail}${other.ok ? "" : `; ${other.error}`}`)

  // Past the first expected obstacle: a folder cannot be flushed through a handle opened for reading.
  const file = "server/adapter/durable.bun.adapter.ts"
  const before = await fs.readFile(file, "utf8")
  const line = "export const SyncFolder = async (path: string) => {"
  if (!before.includes(line)) return say(false, "P4-patched", "SyncFolder has changed, so the patch does not fit")
  try {
    await fs.writeFile(file, before.replace(line, `${line}\n  if (process.platform === "win32") return`))
    const exe = join(packed, "patched-service.exe")
    const made = await compile("p4-compile-patched", real, exe, flag)
    if (made.code !== 0) return await say(false, "P4-patched", `exit ${made.code}: ${tail(made.text)}`)
    const past = await talk("p4-patched", exe, false)
    await say(past.ok, "P4-patched", `without SyncFolder: ${past.detail}; stderr ${past.error || "empty"}`)
  } finally {
    await fs.writeFile(file, before)
  }
}

const system = async () => {
  const program = "cmd/windows-trial.bun.ts"
  // Where the app will keep its data, and where other users have no rights in the first place.
  const base = join(process.env["LOCALAPPDATA"] ?? tmpdir(), `find3r-trial-${crypto.randomUUID().slice(0, 8)}`)
  await fs.mkdir(base, { recursive: true })
  const exe = join(packed, "windows-trial.exe")
  await fs.mkdir(packed, { recursive: true })
  let done = await compile("p5-compile", program, exe, ["--aot"])
  await say(done.code === 0, "P5-compile-aot", done.code === 0 ? done.took : tail(done.text))
  if (done.code !== 0) done = await compile("p5-compile-plain", program, exe, [])
  if (done.code !== 0) await say(false, "P5-compile", tail(done.text))
  for (const [name, command] of [
    ["bun", ["bun", program]],
    ["exe", [exe]]
  ] as const) {
    const folder = join(base, name)
    const ran = await run(`p5-${name}`, [...command, folder], { limit: 180 })
    let count = 0
    for (const line of ran.text.split(/\r?\n/)) {
      const [, word, what, detail] = /^(PASS|FAIL) (P5[a-d])(-.*)$/.exec(line) ?? []
      if (!word) continue
      count++
      const at = detail?.indexOf(":") ?? 0
      await say(word === "PASS", `${what}-${name}${detail?.slice(0, at)}`, detail?.slice(at + 2) ?? "")
    }
    if (ran.code !== 0 || count === 0)
      await say(false, `P5-${name}`, `exit ${ran.code} ${ran.signal}: ${tail(ran.text)}`)
  }
  await setEnv("TRIAL_FOLDER", base)
}

const access = async () => {
  for (const name of ["bun", "exe"]) {
    const ran = await run(
      `p5-getacl-${name}`,
      powershell("-Mode", "access", "-Folder", join(process.env["TRIAL_FOLDER"] ?? "", name))
    )
    const line = ran.text.split(/\r?\n/).flatMap((one) => {
      const [, word, what, detail] = /^(PASS|FAIL) (\S+): (.*)$/.exec(one) ?? []
      return word && what ? [{ ok: word === "PASS", what, detail: detail ?? "" }] : []
    })
    for (const { detail, ok, what } of line) await say(ok, `${what} (${name})`, detail)
    if (ran.code !== 0 || line.length < 2)
      await say(false, `P5b-getacl-run (${name})`, `exit ${ran.code}: ${tail(ran.text)}`)
  }
}

interface Shot {
  readonly Path: string
  readonly Width: number
  readonly Height: number
  readonly Color: number
  readonly Top: number
  readonly Error: string | null
}
interface Look {
  readonly window: { readonly Title: string; readonly Class: string } | null
  readonly screen: string
  readonly front?: boolean
  readonly print?: Shot
  readonly crop?: Shot
  readonly changed?: number
  readonly whole: Shot
  readonly visible: ReadonlyArray<string>
  readonly module: ReadonlyArray<string>
}
const full = (shot: Shot | undefined) => shot !== undefined && shot.Color > 64 && shot.Top < 0.98
const tell = (shot: Shot | undefined) =>
  shot === undefined
    ? "none"
    : shot.Error
      ? `error ${shot.Error}`
      : `${basename(shot.Path)} ${shot.Width}x${shot.Height}, ${shot.Color} colours, ${(shot.Top * 100).toFixed(1)}% one colour`

/** Starts the window, photographs it, and closes it as a person would. */
const show = async (name: string, exe: string, env: Record<string, string>) => {
  const log = join(out, `${name.toLowerCase()}.stderr.log`)
  const start = performance.now()
  const child = Bun.spawn([exe], {
    env: { ...process.env, RUST_BACKTRACE: "1", ...env },
    stdin: "ignore",
    stdout: "ignore",
    stderr: Bun.file(log),
    windowsHide: false
  })
  const file = name.toLowerCase()
  const shot = await run(
    `${file}-capture`,
    powershell("-Mode", "window", "-Id", String(child.pid), "-Folder", out, "-Name", file),
    { limit: 120 }
  )
  await Bun.sleep(Math.max(0, 20_000 - (performance.now() - start)))
  const alive = child.exitCode === null && child.signalCode === null
  const words = async () => tail(await fs.readFile(log, "utf8").catch(() => ""), 10) || "empty"
  const seen: Look | undefined = await Bun.file(join(out, `${file}.json`))
    .json()
    .catch(() => undefined)
  let good = false
  if (!seen) {
    await say(
      false,
      name,
      `no picture: exit ${shot.code}, ${tail(shot.text)}; alive ${alive}, code ${child.exitCode}, stderr ${await words()}`
    )
  } else {
    good = alive && seen.window !== null && (full(seen.print) || full(seen.crop))
    const what = seen.window ? `window "${seen.window.Title}" (${seen.window.Class})` : "no window"
    await say(
      good,
      name,
      `${what}, alive after ${seconds(start)}: ${alive}${alive ? "" : ` (code ${child.exitCode})`}; PrintWindow ${tell(seen.print)}; screen ${tell(seen.crop)}; whole ${tell(seen.whole)}; in front ${seen.front}; stderr ${await words()}`
    )
    await say(
      (seen.changed ?? 0) > 0,
      `${name}-key`,
      `three Down keys changed ${((seen.changed ?? 0) * 100).toFixed(2)}% of the window`
    )
    await say(true, `${name}-module`, `${seen.module.join(", ")}; windows with a title: ${seen.visible.join(" / ")}`)
  }
  if (alive) {
    await run(`${file}-close`, powershell("-Mode", "close", "-Id", String(child.pid), "-Wait", "5"), { limit: 60 })
    const ended = await Promise.race([child.exited, Bun.sleep(10_000).then(() => "not within 10 s")])
    await say(ended === 0, `${name}-close`, `WM_CLOSE ended the app with ${ended}`)
  }
  // With whatever it started.
  await ask("taskkill.exe", "/T", "/F", "/PID", String(child.pid))
  return good
}

/** A larger and plain desktop. */
const stage = async () => {
  const sized = await run("p6-display", powershell("-Mode", "screen"), { limit: 90 })
  await say(sized.code === 0, "P6-screen", tail(sized.text, 3).replace(/^PASS P6-screen: /, ""))
}

const windows = async () => {
  const [exe, fake] = [releaseOf(target(), "find3r-gpui"), releaseOf(target(), "find3r-fake")]
  await stage()
  const composed = await show("P6-window", exe, { FIND3R_SERVICE: fake })
  const plain = await show("P6-window-no-composition", exe, {
    FIND3R_SERVICE: fake,
    GPUI_DISABLE_DIRECT_COMPOSITION: "1"
  })
  await say(composed || plain, "P6-picture", `not blank: with Direct Composition ${composed}, without ${plain}`)
  // As a download would lie on the disk: the window finds the compiled helper beside itself.
  if (existsSync(join(packed, "find3r-service.exe")) && existsSync(join(packed, "find3r-gpui.exe"))) {
    await show("P6-beside-compiled-helper", join(packed, "find3r-gpui.exe"), {})
  } else await say(false, "P6-beside-compiled-helper", "not run: a part is missing")
  const report = join(out, "dxdiag.txt")
  const started = Bun.spawn(["dxdiag.exe", "/whql:off", "/t", report], { stdout: "ignore", stderr: "ignore" })
  for (let wait = 0; wait < 90 && !existsSync(report); wait++) await Bun.sleep(1_000)
  await Bun.sleep(1_000)
  started.kill()
  const text = await fs.readFile(report, "latin1").catch(() => "")
  const card = text.match(
    /^\s*(?:Card name|Driver Model|Feature Levels|Display Memory|Current Mode|Operating System):.*$/gm
  )
  await say(card !== null, "P6-graphics", card?.map((line) => line.trim()).join("; ") ?? "dxdiag wrote nothing")
}

/** What a cache would have to hold, and what packing it costs. */
const size = async () => {
  const registry = join(homedir(), ".cargo", "registry")
  const part = await Promise.all(
    ["index", "cache", "src"].map(async (name) => `${name} ${megabyte(await sizeOf(join(registry, name)))}`)
  )
  await say(true, "P7-registry", part.join(", "))
  const folder = [target(), `${target()}s`].filter((path) => existsSync(path))
  for (const path of folder) {
    const profile = await fs.readdir(path)
    const each = await Promise.all(profile.map(async (name) => `${name} ${megabyte(await sizeOf(join(path, name)))}`))
    const start = performance.now()
    const shell = "C:\\Program Files\\Git\\bin\\bash.exe"
    const packedSize = await ask(shell, "-lc", `tar -cf - -C "$(cygpath '${path}')" . | zstd -T0 -3 -q | wc -c`)
    await say(
      true,
      `P7-target ${path}`,
      `${each.join(", ")}; as tar.zst ${megabyte(Number(packedSize))} in ${seconds(start)}`
    )
  }
  await say(true, "P7-disk-after", await diskLine())
  const start = Number(process.env["TRIAL_START"])
  await say(start > 0, "P7-time", `${Math.round((Date.now() - start) / 60_000)} min since the toolchain step`)
}

/** Fails when the port may not go on. Everything else is for reading. */
const judge = async () => {
  const line = (await fs.readFile(resultFile, "utf8").catch(() => "")).split("\n").filter(Boolean)
  const has = (text: string) => line.some((one) => one.startsWith(text))
  const problem: string[] = []
  const need = (what: string, good: boolean) => {
    if (!good) problem.push(what)
  }
  need("P2: the release build", has("PASS P2-build:"))
  need("P4: the compiled helper, or why it does not answer", has("PASS P4-stdio:") || has("PASS P4-diagnosis:"))
  for (const [what, first] of [
    ["P5a: Credential Manager with Bun", "P5a-bun-"],
    ["P5a: Credential Manager in a compiled program", "P5a-exe-"],
    ["P5b: access lists with Bun", "P5b-bun-"],
    ["P5b: access lists in a compiled program", "P5b-exe-"],
    ["P5b: access lists as Get-Acl sees them", "P5b-getacl-"]
  ] as const) {
    // Notes about how it works are not part of the proof.
    const fault = line.filter((one) => one.startsWith(`FAIL ${first}`) && !one.startsWith(`FAIL ${first}info-`))
    need(`${what} (${fault.length} faults)`, has(`PASS ${first}`) && fault.length === 0)
  }
  need("P6: a picture of the window that is not blank", has("PASS P6-picture:"))
  console.log(`\n==== every result ====\n${line.join("\n")}\n`)
  const verdict = problem.length === 0 ? "every required proof passed" : `not proven: ${problem.join("; ")}`
  await append(process.env["GITHUB_STEP_SUMMARY"], `\n**${verdict}**\n`)
  console.log(verdict)
  if (problem.length > 0) process.exitCode = 1
}

const step: Readonly<Record<string, () => Promise<unknown>>> = {
  toolchain,
  build,
  "build-static": buildStatic,
  test,
  suite,
  helper,
  system,
  access,
  windows,
  size,
  judge
}
const name = process.argv[2] ?? ""
const chosen = step[name]
if (!chosen) throw new Error(`Name one of ${Object.keys(step).join(", ")}.`)
await fs.mkdir(out, { recursive: true })
try {
  await chosen()
} catch (error) {
  await say(false, `script-${name}`, error instanceof Error ? (error.stack ?? error.message) : String(error))
  process.exitCode = 1
}
