import { BunCrypto, BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Data, Effect, FileSystem, Layer, Path, Schema, Stream } from "effect"
import { Argument, Command } from "effect/cli"
import { ChildProcess } from "effect/process"

import { NativeLock, WindowsLibrary } from "./native"
import {
  BunProblem,
  CrateOf,
  FolderOf,
  HeadOf,
  IsOwnText,
  LicenseProblem,
  NoticeOf,
  TextOf,
  type Package
} from "./notice"

/**
 * Writes the licence and copyright texts of everything one download contains, and fails when one is missing.
 *
 *   bun cmd/notice.bun.ts <mac|windows|server|edge-mac|edge-linux|edge-windows> <output>
 */

const Download = {
  MAC: "mac",
  WINDOWS: "windows",
  SERVER: "server",
  EDGE_MAC: "edge-mac",
  EDGE_LINUX: "edge-linux",
  EDGE_WINDOWS: "edge-windows"
} as const

const Entry = {
  [Download.MAC]: ["app/desktop/main.bun.ts"],
  [Download.WINDOWS]: ["app/desktop/main.bun.ts"],
  [Download.SERVER]: ["app/api/main.bun.ts", "app/web/main.ts"],
  /** The service of Edge is Blood and C, so there is no Bun and no npm package in it. */
  [Download.EDGE_MAC]: undefined,
  [Download.EDGE_LINUX]: undefined,
  [Download.EDGE_WINDOWS]: undefined
} as const

const Crate = {
  MANIFEST: "app/desktop/gpui/Cargo.toml",
  /** What each window is built for. The server has no Rust in it. */
  TARGET: {
    [Download.MAC]: "aarch64-apple-darwin",
    [Download.WINDOWS]: "x86_64-pc-windows-msvc",
    [Download.SERVER]: undefined,
    [Download.EDGE_MAC]: "aarch64-apple-darwin",
    [Download.EDGE_LINUX]: "x86_64-unknown-linux-gnu",
    [Download.EDGE_WINDOWS]: "x86_64-pc-windows-msvc"
  },
  /** Texts for crates that are published without one, or without a holder, by the project they come from. */
  SUPPLEMENT: "deploy/notice/crate"
} as const

const Supplement: Readonly<Record<string, ReadonlyArray<string>>> = {
  "blade.txt": ["blade-graphics", "blade-util"],
  "block.txt": ["block"],
  "cc0.txt": ["hexf-parse", "workspace-hack"],
  "dtolnay.txt": ["unsafe-libyaml", "zmij"],
  "dtor.txt": ["dtor"],
  "endi.txt": ["endi"],
  "gpu-alloc.txt": ["gpu-alloc", "gpu-alloc-ash", "gpu-alloc-types"],
  "leak.txt": ["leak"],
  "leaky-cow.txt": ["leaky-cow"],
  "libm.txt": ["libm"],
  "lyon.txt": ["lyon", "lyon_algorithms", "lyon_geom", "lyon_path", "lyon_tessellation"],
  "mac.txt": ["mac"],
  "malloc_buf.txt": ["malloc_buf"],
  "naga.txt": ["naga"],
  "objc2.txt": [
    "block2",
    "objc2",
    "objc2-app-kit",
    "objc2-core-foundation",
    "objc2-encode",
    "objc2-foundation",
    "objc2-metal",
    "objc2-quartz-core"
  ],
  "pathfinder.txt": ["pathfinder_geometry", "pathfinder_simd"],
  "profiling.txt": ["profiling"],
  "rust-i18n.txt": ["rust-i18n-support"],
  "seahash.txt": ["seahash"],
  "spirv.txt": ["spirv"],
  "stacksafe.txt": ["stacksafe"],
  "svg_fmt.txt": ["svg_fmt"],
  "taffy.txt": ["taffy"],
  "tree-sitter.txt": ["tree-sitter"],
  "tree-sitter-json.txt": ["tree-sitter-json"],
  "wayland.txt": ["wayland-protocols-plasma"],
  "winnow.txt": ["winnow"],
  "xim.txt": ["xim-ctext", "xim-parser"],
  "zvariant.txt": ["zvariant_utils"]
}

class NoticeError extends Data.TaggedError("NoticeError")<{ readonly message: string }> {}

const Manifest = Schema.fromJsonString(
  Schema.Struct({ name: Schema.String, version: Schema.String, license: Schema.optionalKey(Schema.String) })
)

const Metadata = Schema.fromJsonString(
  Schema.Struct({
    packages: Schema.Array(Schema.Struct({ name: Schema.String, version: Schema.String, manifest_path: Schema.String }))
  })
)

const run = Effect.fnUntraced(function* (command: string, ...argument: ReadonlyArray<string>) {
  const child = yield* ChildProcess.make(command, argument, { stdin: "ignore", stderr: "inherit" })
  const [output, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], {
    concurrency: 2
  })
  if (code !== 0) return yield* new NoticeError({ message: `${command} ${argument[0] ?? ""} ended with ${code}.` })
  return output
}, Effect.scoped)

/** Every licence and notice in a package, also of code copied into it. Tests and samples are not linked. */
const readText = Effect.fnUntraced(function* (folder: string) {
  const file = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const found = new Bun.Glob("**/*{LICEN[CS]E,Licen[cs]e,licen[cs]e,COPYING,COPYRIGHT,NOTICE}*").scanSync(folder)
  const name = Array.from(found, (one) => one.replaceAll(path.sep, "/"))
  const kept = name.filter(
    (one) => !/(^|\/)(node_modules|target|scripts|examples?|benches|[^/]*tests?)\/|\.(rs|js|ts|map|json|py)$/.test(one)
  )
  const read = (wanted: ReadonlyArray<string>) =>
    Effect.forEach(wanted, (one) => file.readFileString(path.join(folder, one)))
  const sorted = kept.sort()
  return {
    text: yield* read(sorted.filter(IsOwnText)),
    other: yield* read(sorted.filter((one) => !IsOwnText(one)))
  }
})

const readNpm = Effect.fnUntraced(function* (entry: ReadonlyArray<string>) {
  const file = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const lock = yield* file.readFileString("bun.lock")
  const input = yield* Effect.forEach(entry, (one) =>
    Effect.tryPromise({
      try: () => Bun.build({ entrypoints: [one], target: one.endsWith(".bun.ts") ? "bun" : "browser", metafile: true }),
      catch: (cause) => new NoticeError({ message: `${one} does not build: ${String(cause)}` })
    }).pipe(Effect.map(({ metafile }) => Object.keys(metafile?.inputs ?? {})))
  )
  const folder = FolderOf(input.flat())
  if (folder.length === 0) return yield* new NoticeError({ message: "The bundles name no npm package." })
  return yield* Effect.forEach(folder, (one) =>
    Effect.gen(function* () {
      const {
        license = "",
        name,
        version
      } = yield* Schema.decodeEffect(Manifest)(yield* file.readFileString(path.join(one, "package.json")))
      if (!lock.includes(`["${name}@${version}"`)) {
        return yield* new NoticeError({ message: `${name} ${version} is not the version in bun.lock.` })
      }
      return { name, version, license, ...(yield* readText(one)) }
    })
  )
})

const readCrate = Effect.fnUntraced(function* (target: string) {
  const file = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const common = ["--locked", "--manifest-path", Crate.MANIFEST]
  const [tree, metadata] = yield* Effect.all(
    [
      run(
        "cargo",
        "tree",
        ...common,
        "--target",
        target,
        "--edges",
        "normal,no-proc-macro",
        "--prefix",
        "none",
        "--format",
        "{p}|{l}"
      ),
      run("cargo", "metadata", ...common, "--format-version", "1", "--filter-platform", target)
    ],
    { concurrency: 2 }
  )
  const { packages } = yield* Schema.decodeEffect(Metadata)(metadata)
  const folder = new Map(packages.map((one) => [`${one.name} ${one.version}`, path.dirname(one.manifest_path)]))
  const supplement = new Map(Object.entries(Supplement).flatMap(([name, crate]) => crate.map((one) => [one, name])))
  const crate = CrateOf(tree)
  if (crate.length === 0) return yield* new NoticeError({ message: "Cargo names no crate." })
  return yield* Effect.forEach(
    crate,
    (one) =>
      Effect.gen(function* () {
        const source = folder.get(`${one.name} ${one.version}`)
        if (!source) return yield* new NoticeError({ message: `Cargo has no folder for ${one.name}.` })
        const own = { ...one, ...(yield* readText(source)) }
        const extra = supplement.get(one.name)
        if (!extra || !(yield* LicenseProblem(own))) return own
        return { ...own, text: [...own.text, yield* file.readFileString(path.join(Crate.SUPPLEMENT, extra))] }
      }),
    { concurrency: 16 }
  )
})

/** Refuses packages with a problem, all in one message. */
const write = Effect.fnUntraced(function* (title: string, list: ReadonlyArray<Package>) {
  const problem = (yield* Effect.forEach(list, LicenseProblem)).filter((one) => one !== undefined)
  if (problem.length > 0) return yield* new NoticeError({ message: problem.join("\n") })
  return NoticeOf(title, list)
})

const readBun = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const name = `deploy/notice/bun-${Bun.version}.txt`
  if (!(yield* file.exists(name))) {
    return yield* new NoticeError({ message: `${name} is missing. RULES.md says how to make it for a new Bun.` })
  }
  const text = yield* file.readFileString(name)
  const problem = yield* BunProblem(Bun.version, text)
  if (problem) return yield* new NoticeError({ message: `${problem} RULES.md says what to do.` })
  return text
})

const readRust = Effect.gen(function* () {
  const file = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = (yield* run("rustc", "--print", "sysroot")).trim()
  return TextOf(yield* file.readFileString(path.join(root, "share/doc/rust/COPYRIGHT-library.html")))
})

const Native = { LOCK: "edge/service/native/lock.json", VENDOR: "edge/service/native/vendor" } as const

const readNative = Effect.fnUntraced(function* (windows: boolean) {
  const file = yield* FileSystem.FileSystem
  const { library } = yield* Schema.decodeEffect(Schema.fromJsonString(NativeLock))(
    yield* file.readFileString(Native.LOCK)
  )
  const wanted = [
    ...library.map((one) => ({ ...one, license: `${one.folder}/${one.license}` })),
    ...(windows ? WindowsLibrary : [])
  ]
  const text = yield* Effect.forEach(wanted, ({ license, name, phrase }) =>
    Effect.gen(function* () {
      const found = HeadOf(yield* file.readFileString(`${Native.VENDOR}/${license}`))
      if (found.includes(phrase)) return `${"-".repeat(80)}\n${name}\n${"-".repeat(80)}\n\n${found}\n`
      return yield* new NoticeError({ message: `The licence of ${name} does not say "${phrase}".` })
    })
  )
  return `C LIBRARIES\n\n${text.join("\n")}`
})
const readBlood = Effect.gen(function* () {
  return `BLOOD RUNTIME\n\n${yield* (yield* FileSystem.FileSystem).readFileString("deploy/notice/blood.txt")}`
})

const bar = "=".repeat(80)
const Notice = Command.make(
  "notice",
  { download: Argument.Literals("download", Object.values(Download)), output: Argument.String("output") },
  Effect.fnUntraced(function* ({ download, output }) {
    const target = Crate.TARGET[download]
    const entry = Entry[download]
    const part = yield* Effect.all(
      [
        entry
          ? Effect.flatMap(readNpm(entry), (list) => write("JAVASCRIPT PACKAGES", list))
          : readNative(download === Download.EDGE_WINDOWS),
        target ? Effect.flatMap(readCrate(target), (list) => write("RUST CRATES", list)) : Effect.succeed(""),
        target ? Effect.map(readRust, (text) => `RUST STANDARD LIBRARY\n\n${text}\n`) : Effect.succeed(""),
        entry ? Effect.map(readBun, (text) => `BUN RUNTIME\n\n${text}`) : readBlood
      ],
      { concurrency: "unbounded" }
    )
    const head = "Find3r contains the software below. Find3r's own licence is in the file LICENSE.\n"
    const text = [head, ...part.filter((one) => one !== "")].join(`\n${bar}\n`)
    yield* (yield* FileSystem.FileSystem).writeFileString(output, text)
    yield* Console.log(`${output} ${Math.round(text.length / 1_000)} KB`)
  })
)

Notice.pipe(
  Command.run({ version: "0" }),
  Effect.provide(Layer.merge(BunServices.layer, BunCrypto.layer)),
  BunRuntime.runMain
)
