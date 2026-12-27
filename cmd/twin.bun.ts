import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Schema } from "effect"

import { ReportRecord, type Timing, type Usage } from "@/server/entity/report.entity"
import { DataPath } from "@/shared/config/app.config"

import { MakeShop, type Shop, type ShopFault } from "./shop.bun"
import { Environment } from "./stage.bun"

/** One run of a service: the helper of the main line, or the one that Edge is made of. */
export const HELPER: ReadonlyArray<string> = ["bun", "--no-env-file", "app/desktop/main.bun.ts"]

/** What a service says, before anybody has looked at its shape. The scenarios compare it and read what they need. */
export type Loose = ReturnType<typeof JSON.parse>

/** What came back: the chunks of a stream, and the end of the request. */
export interface Said {
  readonly stream: Loose[]
  readonly exit: { readonly _tag: string; readonly value?: Loose; readonly cause?: Loose }
}

/** A service over a data directory, asked over stdio as the window does it. */
export const StartService = (
  command: ReadonlyArray<string>,
  directory: string,
  own: Readonly<Record<string, string>> = {}
) => {
  const child = Bun.spawn([...command], {
    env: Environment({
      HOME: directory,
      FIND3R_DATA_DIR: join(directory, "data"),
      FIND3R_MASTER_KEY: "0".repeat(64),
      TZ: "Asia/Bangkok",
      ...own
    }),
    stdin: "pipe",
    stdout: "pipe",
    stderr: process.env["FIND3R_LOUD"] ? "inherit" : "ignore"
  })
  const open = new Map<
    string,
    { readonly chunk: (all: unknown[]) => boolean; readonly end: (exit: Said["exit"]) => void }
  >()
  let serial = 0
  const send = (frame: unknown) => {
    if (child.killed || child.exitCode !== null || child.signalCode !== null) return
    try {
      child.stdin.write(`${JSON.stringify(frame)}\n`)
      Promise.resolve(child.stdin.flush()).catch(() => {})
    } catch {
      // It has just died, and the end of its output says so.
    }
  }
  void (async () => {
    const decoder = new TextDecoder()
    let rest = ""
    for await (const part of child.stdout) {
      rest += decoder.decode(part, { stream: true })
      const all = rest.split("\n")
      rest = all.pop() ?? ""
      for (const text of all) {
        const frame = JSON.parse(text)
        const one = open.get(frame.requestId)
        if (frame._tag === "Chunk")
          send({ _tag: one?.chunk(frame.values) === false ? "Interrupt" : "Ack", requestId: frame.requestId })
        else if (frame._tag === "Exit") {
          open.delete(frame.requestId)
          one?.end(frame.exit)
        }
      }
    }
    await child.exited
    for (const one of open.values()) one.end({ _tag: "Dead", value: child.signalCode ?? child.exitCode })
    open.clear()
  })()
  /** `until` ends a stream that would go on. */
  const ask = (tag: string, payload: unknown = null, until?: (value: Loose) => boolean) => {
    const id = String(++serial)
    const stream: Loose[] = []
    return new Promise<Said>((resolve) => {
      open.set(id, {
        chunk: (all) => {
          stream.push(...all)
          return !until?.(all.at(-1))
        },
        end: (exit) => resolve({ stream, exit })
      })
      if (child.exitCode !== null || child.signalCode !== null)
        resolve({ stream, exit: { _tag: "Dead", value: child.signalCode ?? child.exitCode } })
      send({ _tag: "Request", id, tag, payload, headers: [] })
    })
  }
  return {
    child,
    ask,
    send,
    kill: async () => {
      child.kill("SIGKILL")
      await child.exited
    },
    /** As the window ends it. */
    close: async () => {
      await child.stdin.end()
      return child.exited
    }
  }
}
export type Service = ReturnType<typeof StartService>

export const NAS = "0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"
export const TWO = "0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d22"
export const SettingOf = (id: string, endpoint: string, own: object = {}) => ({
  id,
  name: id === NAS ? "NAS" : "Two",
  provider: "minio",
  endpoint,
  region: "us-east-1",
  addressing: "path",
  bucket: [],
  ...own
})
export const Credential = { accessKeyId: "find3r-local-test", secretAccessKey: "find3r-local-test-secret" }

/** Where a scenario plays. */
export interface Stage extends Pick<Service, "ask"> {
  /** Ends the service as the window does, or as a power cut, and starts one over what it left. */
  readonly again: (command: ReadonlyArray<string>, kill?: boolean) => Promise<unknown>
  readonly shop: Shop
  readonly other: Shop
  readonly directory: string
  /** Adds something to what is compared. */
  readonly note: (name: string, value: unknown) => void
  /** Asks, and compares what came. */
  readonly tell: (tag: string, payload?: unknown, until?: (value: Loose) => boolean) => Promise<Said>
}

const inside = (text: string) => JSON.stringify(text).slice(1, -1)
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
/** Without what differs between two runs of one program: ids it makes, times of now, ports and folders. */
export const Plain = (value: unknown, folder: ReadonlyArray<readonly [string, string]>): unknown => {
  const seen = new Map<string, string>()
  const now = Date.now()
  const text = folder
    // As JSON writes them, for the paths of Windows, and as it writes a text that is JSON itself.
    .flatMap(([from, to]) => [[inside(inside(from)), to] as const, [inside(from), to] as const])
    .reduce((all, [from, to]) => all.replaceAll(from, to), JSON.stringify(value))
    .replace(/find3r-[0-9a-f]{16}/g, "find3r-gift")
    .replace(uuid, (id) => {
      if (id === NAS || id === TWO || id.startsWith("00000000-")) return id
      const own = seen.get(id) ?? `id ${seen.size}`
      seen.set(id, own)
      return own
    })
    .replace(/\{"epoch":(\d+),"label":"[^"]*"\}/g, (all, epoch) =>
      Math.abs(Number(epoch) - now) < 86_400_000 ? '"now"' : all
    )
    .replace(/upload-\d+-\d+/g, "upload")
    // The words for a mistake of a program are for its log alone.
    .replace(/"defect":"(?:[^"\\]|\\.)*"/g, '"defect":""')
  return JSON.parse(text)
}

type Strike = (serial: number, line: string) => ShopFault | undefined

export interface Told {
  readonly note: unknown
  readonly content: unknown
  readonly request: string[]
  /** What it would have reported, when it was asked to. */
  readonly report: ReadonlyArray<string>
  /** How it ended before it was told to. */
  readonly dead: unknown
}

const Kept = Schema.fromJsonString(ReportRecord)
/** What it left on the disk because nobody could be reached. How long something took differs, and what was timed does not. */
const readReport = async (path: string) => {
  const { pending } = Schema.decodeSync(Kept)(await fs.readFile(path, "utf8"))
  const word = ({ attribute, name }: Timing | Usage) =>
    [name, ...Object.entries(attribute).map(([key, value]) => `${key}=${value}`)].join(" ")
  return (pending?.batch ?? [])
    .flatMap(({ count, time }) => [
      ...count.map((one) => `${word(one)}: ${one.count}`),
      ...time.map((one) => `${word(one)}: timed`)
    ])
    .sort()
}

/** Plays a scenario against one service in a world of its own. */
export const Play = async (
  command: ReadonlyArray<string>,
  scenario: (stage: Stage) => Promise<void>,
  option: {
    readonly seed?: (shop: Shop, other: Shop) => void
    readonly fault?: Strike
    readonly otherFault?: Strike
    /** The user has agreed to reports, and the command is of a build that knows an address. */
    readonly report?: boolean
  } = {}
): Promise<Told> => {
  const directory = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "find3r-twin-"))
  const shop = await MakeShop(option.fault ? { fault: option.fault } : {})
  const other = await MakeShop(option.otherFault ? { fault: option.otherFault } : {})
  option.seed?.(shop, other)
  const record = join(directory, "data", DataPath.REPORT)
  if (option.report) {
    await fs.mkdir(join(directory, "data"), { mode: 0o700 })
    await fs.writeFile(
      record,
      JSON.stringify({ choice: true, shown: 0, day: null, crash: [], used: null, notice: 2 }),
      { mode: 0o600 }
    )
  }
  const own = option.report ? { FIND3R_REPORT: "true" } : {}
  let report: ReadonlyArray<string> = []
  let service = StartService(command, directory, own)
  const ask: Service["ask"] = (tag, payload, until) => service.ask(tag, payload, until)
  const all: unknown[] = []
  let dead: unknown = null
  const note = (name: string, value: unknown) => void all.push([name, value])
  try {
    await scenario({
      ask,
      again: async (next, kill) => {
        const code = kill ? await service.kill() : await service.close()
        service = StartService(next, directory, own)
        return code
      },
      shop,
      other,
      directory,
      note,
      tell: async (tag, payload, until) => {
        const said = await ask(tag, payload, until)
        note(`${tag} ${JSON.stringify(payload ?? null)}`.slice(0, 200), said)
        return said
      }
    })
    if (option.report) {
      await service.close()
      report = await readReport(record)
    }
  } finally {
    dead = service.child.signalCode ?? service.child.exitCode
    await service.kill()
    shop.stop()
    other.stop()
    await fs.rm(directory, { recursive: true, force: true })
  }
  const folder = [
    [directory, "<folder>"],
    [shop.endpoint, "<shop>"],
    [other.endpoint, "<other>"]
  ] as const
  const [note_, content, request] = [
    all,
    [shop.content("photo"), other.content("photo")],
    [...shop.line, ...other.line].sort()
  ]
  return {
    note: Plain(note_, folder),
    content,
    request: request.map((line) => line.replace(/upload-\d+-\d+/g, "upload")).sort(),
    report,
    dead
  }
}
