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
  /** Starts from this instead of our own environment. */
  readonly base?: Readonly<Record<string, string | undefined>>
  /** Ends the program after so many seconds. */
  readonly limit?: number
}
/** Runs a program to its end. Its output goes to the log of the step and to `<log>.log`. */
const run = async (
  log: string,
  command: string[],
  { base = process.env, env = {}, limit = 5_400, quiet = false }: RunOption = {}
) => {
  const start = performance.now()
  const text: string[] = []
  const child = Bun.spawn(command, {
    env: { ...base, ...env },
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
/** PowerShell 7 names its own modules in `PSModulePath`. Windows PowerShell 5.1 would inherit them and load none of its own. */
const cleanEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"))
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
  await compile("p2-compile-memory", "cmd/helper.bun.ts", join(packed, "find3r-service.exe"), [
    "--aot",
    "--windows-hide-console"
  ])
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

const compileFlag = ["--minify", "--keep-names", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"]
const compile = (log: string, from: string, to: string, flag: string[]) =>
  run(log, ["bun", "build", "--compile", ...flag, ...compileFlag, from, "--outfile", to])

/** What each traced copy of the helper wrote, for the engineer who changes the real one. */
const finding = join(out, "p4-finding.md")

/** Each step is one line. A step that comes back 300 times will come back for ever, so the program ends with 99. */
const traceModule = (path: string) => `import { appendFileSync } from "node:fs"
const seen = new Map<string, number>()
const describe = (value: unknown): unknown =>
  value instanceof Error ? { ...value, name: value.name, message: value.message, stack: value.stack } : value
export const Trace = (step: string, value: Record<string, unknown> = {}) => {
  const count = (seen.get(step) ?? 0) + 1
  seen.set(step, count)
  const text = JSON.stringify(Object.fromEntries(Object.entries(value).map(([name, one]) => [name, describe(one)])))
  if (count <= 8 || count === 300) appendFileSync(${JSON.stringify(path)}, \`\${step} #\${count} \${text}\\n\`)
  if (count === 300 && step === "ensureFolder") process.exit(99)
}
`
type Edit = readonly [file: string, from: string, to: string]
const durable = "server/adapter/durable.bun.adapter.ts"
const fileAdapter = "server/adapter/file.bun.adapter.ts"
const diskAdapter = "server/adapter/disk.bun.adapter.ts"
const keyAdapter = "server/adapter/key.bun.adapter.ts"
const tracing: ReadonlyArray<Edit> = [
  [durable, "import { dlopen, FFIType }", 'import { Trace } from "./trace.trial"\nimport { dlopen, FFIType }'],
  [
    durable,
    "  try {\n    await SyncHandle(handle)\n  } finally {",
    '  try {\n    await SyncHandle(handle)\n  } catch (error) {\n    Trace("SyncFolder failed", { path, error })\n    throw error\n  } finally {'
  ],
  [
    fileAdapter,
    "import { Database, SQLiteError }",
    'import { Trace } from "./trace.trial"\nimport { Database, SQLiteError }'
  ],
  [
    fileAdapter,
    "  if (first === undefined) return\n",
    '  Trace("mkdir", { asked: folder, returned: first ?? null, same: first === folder })\n  if (first === undefined) return\n'
  ],
  [
    fileAdapter,
    "  for (let path = dirname(folder); ; path = dirname(path)) {\n",
    '  for (let path = dirname(folder); ; path = dirname(path)) {\n    Trace("ensureFolder", { path, until: top })\n'
  ],
  [
    fileAdapter,
    "  new FileError({ reason: reasonOf(",
    '  new (Trace("failure", { reason, name, error }), FileError)({ reason: reasonOf('
  ],
  [
    fileAdapter,
    "  if (held.has(real)) return undefined\n",
    '  Trace("realpath", { directory, real })\n  if (held.has(real)) return undefined\n'
  ],
  [
    fileAdapter,
    "    const left = await close(real)\n",
    '    Trace("lock file made")\n    const left = await close(real)\n    Trace("modes closed", { left })\n'
  ],
  [fileAdapter, '    database.run("BEGIN EXCLUSIVE")\n', '    database.run("BEGIN EXCLUSIVE")\n    Trace("locked")\n'],
  [
    fileAdapter,
    "    return { real, database, keyIsOpen: ",
    '    Trace("swept")\n    return { real, database, keyIsOpen: '
  ],
  [
    diskAdapter,
    'import { createHash } from "node:crypto"',
    'import { Trace } from "./trace.trial"\nimport { createHash } from "node:crypto"'
  ],
  [
    diskAdapter,
    "      const code = CodeOf(error)\n",
    '      const code = CodeOf(error)\n      Trace("disk failure", { path, error })\n'
  ],
  [
    keyAdapter,
    'import fs from "node:fs/promises"',
    'import { Trace } from "./trace.trial"\nimport fs from "node:fs/promises"'
  ],
  [
    keyAdapter,
    "      const read = (source: KeySourceName) =>\n        Effect.flatMap(text[source], (found) => parse(source, label[source], found))\n",
    '      const read = (source: KeySourceName) =>\n        Effect.flatMap(text[source], (found) => {\n          Trace("key read", { source, found: Option.isSome(found) })\n          return parse(source, label[source], found)\n        })\n'
  ]
]
const withoutSync: ReadonlyArray<Edit> = [
  [
    durable,
    '  const handle = await fs.open(path, "r")\n',
    '  if (path !== "") return\n  const handle = await fs.open(path, "r")\n'
  ]
]
/** The smallest change that could work, to see what comes after it. It is no proposal for the code itself. */
const past = (service: string): ReadonlyArray<Edit> => [
  [
    durable,
    '  const handle = await fs.open(path, "r")\n',
    '  const handle = await fs.open(path, process.platform === "win32" ? "r+" : "r")\n'
  ],
  [fileAdapter, "    if (path === top) return\n", "    if (path === top || path !== folder) return\n"],
  // Never the app's own item in the Credential Manager.
  ["shared/config/app.config.ts", 'KEYCHAIN_SERVICE: "homelab.find3r"', `KEYCHAIN_SERVICE: ${JSON.stringify(service)}`]
]
/** Works on changed sources, and puts them back whatever happens. */
const changed = async <A>(edit: ReadonlyArray<Edit>, trace: string, work: () => Promise<A>): Promise<A> => {
  const before = new Map<string, string>()
  const module = "server/adapter/trace.trial.ts"
  try {
    await fs.rm(trace, { force: true })
    await fs.writeFile(module, traceModule(trace))
    for (const [file, from, to] of edit) {
      const text = await fs.readFile(file, "utf8")
      if (!before.has(file)) before.set(file, text)
      if (text.split(from).length !== 2) throw new Error(`${file} no longer has exactly one ${JSON.stringify(from)}`)
      await fs.writeFile(
        file,
        text.replace(from, () => to)
      )
    }
    return await work()
  } finally {
    for (const [file, text] of before) await fs.writeFile(file, text)
    await fs.rm(module, { force: true })
  }
}

interface Talk {
  readonly data: string
  /** Of requests without an answer that matters, only whether there is one. */
  readonly ask: ReadonlyArray<readonly [tag: string, payload: unknown]>
  readonly env?: Record<string, string>
}
/** Asks a helper over stdio, as the window does, then closes stdin. */
const talk = async (log: string, exe: string, { ask: list, data, env = {} }: Talk) => {
  const start = performance.now()
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("FIND3R_")))
  const child = Bun.spawn([exe], {
    env: { ...own, FIND3R_DATA_DIR: data, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000
  })
  const error = new Response(child.stderr).text()
  /** A program that has already ended takes nothing. What it left behind tells more than that. */
  const feed = async (work: () => unknown) => {
    try {
      await work()
    } catch (error) {
      console.log(`stdin: ${messageOf(error)}`)
    }
  }
  await feed(async () => {
    for (const [index, [tag, payload]] of list.entries()) {
      child.stdin.write(`${JSON.stringify({ _tag: "Request", id: String(index + 1), tag, payload, headers: [] })}\n`)
    }
    await child.stdin.flush()
  })
  let output = ""
  const decoder = new TextDecoder()
  const reader = child.stdout.getReader()
  const late = Bun.sleep(12_000).then(() => undefined)
  while (output.split("\n").length <= list.length) {
    const piece = await Promise.race([reader.read(), late])
    if (piece === undefined || piece.done) break
    output += decoder.decode(piece.value, { stream: true })
  }
  const took = seconds(start)
  await feed(() => child.stdin.end())
  const ended = await Promise.race([child.exited, Bun.sleep(10_000).then(() => "not within 10 s")])
  child.kill()
  const written = await error
  await fs.writeFile(join(out, `${log}.log`), `answer:\n${output}\nexit: ${ended}\nstderr:\n${written}`)
  const answer = output.split("\n").filter(Boolean)
  const ok = answer.length === list.length && answer.every((line) => line.includes('"exit":{"_tag":"Success"'))
  const name = await fs.readdir(data).catch(() => [])
  const detail = `${answer.length} of ${list.length} answers in ${took}, exit ${ended}, data folder [${name.join(", ")}]`
  return { ok, detail, output, ended }
}

const real = "app/desktop/main.bun.ts"
const look = {
  view: "gallery",
  field: "name",
  order: "ascending",
  group: "modified",
  iconSize: "medium",
  itemInfo: true,
  detail: true
}
const helper = async () => {
  await fs.mkdir(packed, { recursive: true })
  await fs.writeFile(finding, "# What the real helper does on Windows\n")
  const base = await fs.mkdtemp(join(tmpdir(), "find3r-trial-data-"))
  const key = { FIND3R_MASTER_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex") }
  const flag = ["--aot", ...(process.platform === "win32" ? ["--windows-hide-console"] : [])]
  /** Compiles a changed copy, asks it something and keeps its trace. */
  const play = async (
    name: string,
    edit: ReadonlyArray<Edit>,
    use: (exe: string, trace: () => Promise<string>) => Promise<void>
  ) => {
    const trace = join(out, `p4-${name}.trace.txt`)
    const exe = join(packed, `${name}.exe`)
    const read = async () => fs.readFile(trace, "utf8").catch(() => "")
    await changed([...tracing, ...edit], trace, async () => {
      const made = await compile(`p4-compile-${name}`, real, exe, flag)
      if (made.code !== 0) return say(false, `P4-${name}`, `exit ${made.code}: ${tail(made.text)}`)
      await use(exe, read)
    })
    await append(finding, `\n## ${name}\n\n\`\`\`\n${(await read()) || "no trace"}\`\`\`\n`)
  }
  const status = ["AppStatus", null] as const

  await play("cause", [], async (exe, trace) => {
    const seen = await talk("p4-cause", exe, { data: join(base, "cause"), ask: [status], env: key })
    const line = (await trace()).split("\n").filter((one) => /^(?:SyncFolder failed|failure) /.test(one))
    const short = line.map((one) => one.replace(/,"stack":".*?(?<!\\)"/, "")).join(" | ")
    await say(seen.ok || line.length > 0, "P4-cause", `${seen.detail}. ${short || "nothing failed"}`)
  })
  await play("hang", withoutSync, async (exe, trace) => {
    const seen = await talk("p4-hang", exe, { data: join(base, "hang"), ask: [status], env: key })
    const line = (await trace()).split("\n").filter(Boolean)
    const where = [...line.filter((one) => one.startsWith("mkdir")).slice(0, 1), ...line.slice(-2)].join(" | ")
    await say(true, "P4-hang", `without SyncFolder: ${seen.detail} (99 is an endless loop). ${where}`)
  })
  const service = `find3r-trial-${crypto.randomUUID()}`
  await play("past", past(service), async (exe, trace) => {
    const data = join(base, "past")
    const ask = [status, ["RemoteList", null], ["JobList", null], ["DeskSave", { place: null, look }]] as const
    const first = await talk("p4-past-first", exe, { data, ask, env: key })
    await say(first.ok, "P4-past-first", `${first.detail}. ${first.ok ? "" : tail(await trace(), 3)}`)
    const second = await talk("p4-past-second", exe, { data, ask: [["DeskRecall", null]], env: key })
    const kept = second.ok && second.output.includes('"view":"gallery"')
    await say(kept, "P4-past-restart", `the second start finds what the first saved: ${kept}; ${second.detail}`)
    // On a Mac the item would belong to the compiled program, and nothing else may delete it.
    if (process.platform !== "win32") return
    try {
      const vault = join(base, "vault")
      for (const name of ["P4-credential-first", "P4-credential-restart"]) {
        const seen = await talk(name.toLowerCase(), exe, { data: vault, ask: [status] })
        const good = seen.ok && seen.output.includes('"keySource":"keychain"') && seen.output.includes('"warning":[]')
        await say(good, name, `${seen.detail}. ${seen.output.trim().slice(0, 300)}`)
      }
    } finally {
      const gone = await Bun.secrets.delete({ service, name: "master-key" }).catch(messageOf)
      await say(gone === true, "P4-credential-removed", `the trial's own item was there and is deleted: ${gone}`)
    }
  })
  await fs.rm(base, { recursive: true, force: true }).catch(() => undefined)
}

/** The live suites over the same changed copy: what still fails is what comes after the folder flush. */
const suite = async () => {
  const trace = join(out, "x2-live.trace.txt")
  await changed([...tracing, ...past(`find3r-trial-${crypto.randomUUID()}`)], trace, async () => {
    const done = await run("x2-live", ["bun", "run", "test:live"], {
      env: { NO_COLOR: "1", CI: "1" },
      limit: 300,
      quiet: true
    })
    const text = Bun.stripANSI(done.text)
    const count = [...text.matchAll(/^\s*Tests\s+.*$/gm)].map((one) => one[0].trim().replaceAll(/\s+/g, " "))
    await say(
      done.code === 0,
      "X2-live-past",
      `exit ${done.code} after ${done.took}. ${count.join("; ") || tail(text)}`
    )
    // The report ends with each failed test and its reason. Before that, Effect prints the same at length.
    const report = text.slice(Math.max(0, text.indexOf("Failed Tests")))
    for (const [, name = "", reason = ""] of report.matchAll(
      /^\s*FAIL\s+(.*)\r?\n([\s\S]*?)(?=^\s*FAIL\s|^⎯|\s*Test Files)/gm
    )) {
      const line = reason
        .split(/\r?\n/)
        .filter((one) => /Error|reason:|detail:|code:|Expected|Received|❯ (?:cmd|server)/.test(one))
      const word = line.filter((one) => !/^\s+'/.test(one)).map((one) => one.trim())
      await say(false, `X2 ${name.trim()}`, word.slice(0, 7).join(" ") || "the same reason as the next one")
    }
  })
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

/** The names and rights `icacls` prints. It is a program of Windows and needs no module. */
const icacls = async (path: string) => {
  const child = Bun.spawn(["icacls.exe", path], { stdout: "pipe", stderr: "pipe", stdin: "ignore" })
  const text = await new Response(child.stdout).text()
  return text.split(/\r?\n/).flatMap((line) => {
    const [, who, right] =
      /((?:NT AUTHORITY|BUILTIN)\\[\w ]+|[\w.-]+\\[\w.$-]+):((?:\([A-Z0-9,]+\))+)\s*$/i.exec(line) ?? []
    return who && right ? [{ who: who.toLowerCase(), right }] : []
  })
}
const access = async () => {
  const load =
    "try { Import-Module Microsoft.PowerShell.Security -ErrorAction Stop; 'loads' } catch { $_.Exception.Message }"
  const seen: string[] = []
  for (const [name, base] of [
    ["inherited", process.env],
    ["clean", cleanEnv()]
  ] as const) {
    const ran = await run(`p5-module-${name}`, ["powershell.exe", "-NoProfile", "-Command", load], {
      base,
      quiet: true,
      limit: 60
    })
    seen.push(`${name} environment: ${tail(ran.text, 3)}`)
  }
  await say(
    seen[1]?.includes("loads") ?? false,
    "P5b-module",
    `${seen.join("; ")}; PSModulePath is ${process.env["PSModulePath"]}`
  )

  const me = (await ask("whoami.exe")).toLowerCase()
  for (const name of ["bun", "exe"]) {
    const folder = join(process.env["TRIAL_FOLDER"] ?? "", name)
    const ran = await run(`p5-getacl-${name}`, powershell("-Mode", "access", "-Folder", folder), { base: cleanEnv() })
    const line = ran.text.split(/\r?\n/).flatMap((one) => {
      const [, word, what, detail] = /^(PASS|FAIL) (\S+): (.*)$/.exec(one) ?? []
      return word && what ? [{ ok: word === "PASS", what, detail: detail ?? "" }] : []
    })
    for (const { detail, ok, what } of line) await say(ok, `${what} (${name})`, detail)
    if (ran.code !== 0 || line.length < 2) {
      await say(false, `P5b-getacl-run (${name})`, `exit ${ran.code}: ${tail(ran.text)}`)
    }

    const told: { readonly seen: ReadonlyArray<{ readonly path: string; readonly expect: string }> } = await Bun.file(
      join(folder, "access.json")
    ).json()
    for (const { expect, path } of told.seen) {
      const list = await icacls(path)
      const only = list.length > 0 && list.every(({ who }) => who === me || who === "nt authority\\system")
      const full = list.length === 2 && list.every(({ right }) => right.endsWith("(F)"))
      const inherited = list.filter(({ right }) => right.includes("(I)")).length
      const good = expect === "open" ? !only : only && full && inherited === (expect === "closed" ? 0 : 2)
      const text = list.map(({ right, who }) => `${who === me ? "<user>" : who}:${right}`).join(" ")
      await say(
        good,
        `P5b-icacls-${path.slice(folder.length + 1).replaceAll("\\", "/")} (${name})`,
        `expected ${expect}; ${text}`
      )
    }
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
  const good = await show("P6-window", exe, { FIND3R_SERVICE: fake })
  await say(good, "P6-picture", `not blank: ${good}`)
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
  const folder = [target()].filter((path) => existsSync(path))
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

/** Fails when a proof this job exists for is missing. Run 51290572561 settled the ones that no job here repeats. */
const judge = async () => {
  const line = (await fs.readFile(resultFile, "utf8").catch(() => "")).split("\n").filter(Boolean)
  const has = (text: string) => line.some((one) => one.startsWith(text))
  const problem: string[] = []
  const need = (what: string, good: boolean) => {
    if (!good) problem.push(what)
  }
  if (process.argv[3] === "window") {
    need("P2: the release build", has("PASS P2-build:"))
    need("P6: a picture of the window that is not blank", has("PASS P6-picture:"))
  } else {
    need("P4: why the helper does not answer", has("PASS P4-cause:"))
    for (const [what, first] of [
      ["P5a: Credential Manager with Bun", "P5a-bun-"],
      ["P5a: Credential Manager in a compiled program", "P5a-exe-"],
      ["P5b: access lists with Bun", "P5b-bun-"],
      ["P5b: access lists in a compiled program", "P5b-exe-"],
      ["P5b: access lists as Get-Acl sees them", "P5b-getacl-"],
      ["P5b: access lists as icacls sees them", "P5b-icacls-"]
    ] as const) {
      // Notes about how it works are not part of the proof.
      const fault = line.filter((one) => one.startsWith(`FAIL ${first}`) && !one.startsWith(`FAIL ${first}info-`))
      need(`${what} (${fault.length} faults)`, has(`PASS ${first}`) && fault.length === 0)
    }
  }
  console.log(`\n==== every result ====\n${line.join("\n")}\n`)
  console.log(await fs.readFile(finding, "utf8").catch(() => ""))
  const verdict = problem.length === 0 ? "every required proof passed" : `not proven: ${problem.join("; ")}`
  await append(process.env["GITHUB_STEP_SUMMARY"], `\n**${verdict}**\n`)
  console.log(verdict)
  if (problem.length > 0) process.exitCode = 1
}

const step: Readonly<Record<string, () => Promise<unknown>>> = {
  toolchain,
  build,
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
