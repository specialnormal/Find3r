import { isBuiltin } from "node:module"
import { posix } from "node:path"

/** Runtime markers sit before the role: `file.bun.adapter.ts`. An unmarked module must run anywhere. */
export const Marker = { BUN: "bun", MEMORY: "memory", SUITE: "suite" } as const
type Marker = (typeof Marker)[keyof typeof Marker]

interface Zone {
  /** Accepted name endings, e.g. `adapter` for `s3.adapter.ts`. */
  readonly role: readonly string[]
  readonly marker: readonly Marker[]
  /** Zones this one may import, besides itself. */
  readonly use: readonly string[]
  /** Accepted `main` entrypoint; only entrypoints assemble concrete layers. */
  readonly entry?: true
}

const shared = ["shared/config", "shared/dto"]
const twin = [Marker.MEMORY, Marker.SUITE]
const clientZone = ["client/config", "client/adapter", "client/repository", "client/usecase"]
const serverZone = [
  "server/config",
  "server/entity",
  "server/adapter",
  "server/repository",
  "server/usecase",
  "server/controller/http",
  "server/controller/rpc"
]

const zone: Readonly<Record<string, Zone>> = {
  "shared/config": { role: ["config"], marker: [], use: [] },
  "shared/dto": { role: ["dto"], marker: [], use: ["shared/config"] },

  "client/config": { role: ["config"], marker: [], use: shared },
  "client/adapter": { role: ["adapter"], marker: twin, use: [...shared, "client/config"] },
  "client/repository": {
    role: ["repository", "mapper"],
    marker: twin,
    use: [...shared, "client/config", "client/adapter"]
  },
  "client/usecase": { role: ["usecase"], marker: [], use: [...shared, "client/config", "client/repository"] },

  "server/config": { role: ["config"], marker: [], use: shared },
  "server/entity": { role: ["entity"], marker: [], use: shared },
  "server/adapter": {
    role: ["adapter"],
    marker: [Marker.BUN, ...twin],
    use: [...shared, "server/config", "server/entity"]
  },
  "server/repository": {
    role: ["repository", "mapper"],
    marker: twin,
    use: [...shared, "server/config", "server/entity", "server/adapter"]
  },
  "server/usecase": {
    role: ["usecase"],
    marker: [],
    use: [...shared, "server/config", "server/entity", "server/repository"]
  },
  "server/controller/http": {
    role: ["controller"],
    marker: [Marker.BUN],
    use: [...shared, "server/config", "server/usecase"]
  },
  "server/controller/rpc": {
    role: ["controller"],
    marker: [Marker.BUN],
    use: [...shared, "server/config", "server/usecase"]
  },

  "app/web": {
    role: [],
    marker: [],
    use: [...shared, ...clientZone, "app/web/config", "app/web/controller"],
    entry: true
  },
  "app/web/config": { role: ["config"], marker: [], use: shared },
  "app/web/controller": {
    role: ["controller"],
    marker: [],
    use: [...shared, "client/config", "client/usecase", "app/web/config"]
  },
  "app/api": { role: [], marker: [Marker.BUN], use: [...shared, ...serverZone], entry: true },
  "app/desktop": { role: [], marker: [Marker.BUN], use: [...shared, ...serverZone], entry: true }
}

const extension = /\.[cm]?[jt]sx?$/
const kebab = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const isMarker = (value: string | undefined): value is Marker =>
  value === Marker.BUN || value === Marker.MEMORY || value === Marker.SUITE

/** Reads a repository-relative path, with or without its extension, into the facts every rule needs. */
export const Describe = (file: string) => {
  const folder = posix.dirname(file)
  const part = posix.basename(file).replace(extension, "").split(".")
  const test = part.at(-1) === "test"
  if (test) part.pop()
  const [name = "", ...tail] = part
  const marker = isMarker(tail[0]) ? tail[0] : undefined
  if (marker !== undefined) tail.shift()
  // Feature folders are allowed below a zone, so the longest matching prefix owns the file.
  const owner = Object.keys(zone)
    .filter((key) => folder === key || folder.startsWith(`${key}/`))
    .sort((left, right) => right.length - left.length)[0]
  return {
    file,
    folder,
    name,
    role: tail.join("."),
    marker,
    test,
    owner,
    tooling: /^(?:lint|cmd)\//.test(file) || /^[^/]+\.config\.ts$/.test(file)
  }
}
export type Module = ReturnType<typeof Describe>

export const PlacementProblem = (module: Module): string | undefined => {
  if (module.tooling) return
  const rule = module.owner === undefined ? undefined : zone[module.owner]
  if (module.owner === undefined || rule === undefined) {
    return `No layer owns ${module.folder}/. Use one of ${Object.keys(zone).join(", ")}.`
  }
  if (module.marker !== undefined && !rule.marker.includes(module.marker)) {
    return `A .${module.marker} module does not belong in ${module.owner}/.`
  }
  if (rule.entry) {
    return module.folder === module.owner && module.name === "main" && module.role === ""
      ? undefined
      : `Only the main entrypoint lives in ${module.owner}/. Put other code in its layer.`
  }
  if (!rule.role.includes(module.role)) return `Name this file <name>.${rule.role.join(" or <name>.")}.ts.`
  const feature = module.folder.slice(module.owner.length).split("/").filter(Boolean)
  if (![module.name, ...feature].every((value) => kebab.test(value))) return "Use kebab-case names."
}

/** Resolves a written specifier to a repository path. Packages return undefined. */
export const Resolve = (from: Module, specifier: string) => {
  if (specifier.startsWith("@/")) return Describe(posix.normalize(specifier.slice(2)))
  if (/^\.{1,2}(?:\/|$)/.test(specifier)) return Describe(posix.join(from.folder, specifier))
}

export const PathProblem = (specifier: string): string | undefined => {
  if (/^(?:\/|file:|[a-z]:[\\/])/i.test(specifier)) return "Use @/ instead of a filesystem path."
  if (specifier.split("/").lastIndexOf("..") > 0) return "Traverse with .. at most once. Use @/ for deeper paths."
}

export const DirectionProblem = (from: Module, to: Module): string | undefined => {
  if (to.test) return "Never import a test module."
  const helper = to.marker === Marker.MEMORY || to.marker === Marker.SUITE
  const testing = from.test || from.marker === Marker.MEMORY || from.marker === Marker.SUITE
  if (helper && !testing && !from.tooling) return "Memory layers and suites are for tests only."
  if (from.tooling) return
  if (to.owner === undefined) return to.file === "package.json" ? undefined : `${to.file} is outside every layer.`
  if (from.owner === undefined || from.owner === to.owner) return
  const side = (module: Module) => module.file.split("/")[0]
  // A test may supply the memory twin of any lower layer on its own side.
  if (from.test && helper && (side(from) === side(to) || side(from) === "app")) return
  if (!zone[from.owner]?.use.includes(to.owner)) return `${from.owner} cannot import ${to.owner}.`
  if (to.role === "mapper") return "Only a repository uses its mapper."
}

const bunOnly = /^(?:bun|bun:.*|node:.*|@effect\/platform-(?:bun|node|node-shared))(?:\/|$)/
const bunGlobal = new Set(["Bun", "process", "Buffer", "__dirname", "__filename"])
const browserGlobal = new Set(["window", "document", "localStorage", "sessionStorage", "navigator", "location"])

const isBrowser = (module: Module) => /^(?:client|app\/web)\//.test(module.file)

export const PackageProblem = (from: Module, specifier: string): string | undefined => {
  if (from.tooling) return
  if ((bunOnly.test(specifier) || isBuiltin(specifier)) && (from.marker !== Marker.BUN || from.test)) {
    return `${specifier} needs a .bun module. Tests use memory layers.`
  }
  if (/^effect\/ui(?:\/|$)/.test(specifier) && !isBrowser(from)) return "effect/ui belongs to client/ and app/web/."
}

export const GlobalProblem = (from: Module, name: string): string | undefined => {
  if (from.tooling) return
  if (bunGlobal.has(name) && (from.marker !== Marker.BUN || from.test)) return `${name} needs a .bun module.`
  if (browserGlobal.has(name) && !isBrowser(from)) return `${name} exists only in the browser.`
}
