import fs from "node:fs/promises"
import { join } from "node:path"

import { EncodeKey } from "@/shared/dto/key.dto"

import type { Shop } from "./shop.bun"
import { IsWindows } from "./stage.bun"
import { Credential, NAS, SettingOf, TWO, type Loose, type Stage } from "./twin.bun"

/** What a window does, asked of either service. Everything that comes back is compared. */
export interface Scenario {
  readonly name: string
  readonly seed?: (shop: Shop, other: Shop) => void
  readonly play: (stage: Stage) => Promise<void>
}

const look = {
  view: "gallery",
  field: "name",
  order: "descending",
  group: "none",
  iconSize: "large",
  itemInfo: true,
  detail: false
}
const at = (prefix = "", remoteId = NAS) => ({ remoteId, bucket: "photo", prefix: EncodeKey(prefix) })
const ref = (key: string, remoteId = NAS) => ({ remoteId, bucket: "photo", key: EncodeKey(key) })
const pick = (key: ReadonlyArray<string>, remoteId = NAS) => ({
  remoteId,
  bucket: "photo",
  selection: { _tag: "Pick", key: key.map(EncodeKey) }
})
const serial = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`
const byName = { field: "name", order: "ascending", filter: "", group: "none" }

/** Stores both servers. */
export const Connect = async ({ ask, other, shop }: Pick<Stage, "ask" | "other" | "shop">) => {
  await ask("RemoteSave", { setting: SettingOf(NAS, shop.endpoint), credential: Credential })
  await ask("RemoteSave", { setting: SettingOf(TWO, other.endpoint), credential: Credential })
}

/** Names that are awkward for a sort, a disk, a request or an eye. */
const odd = [
  "a.txt",
  "B.txt",
  "file2.png",
  "file10.png",
  "File 1.png",
  "ภาพถ่าย/ทริป.jpg",
  "日本語.pdf",
  "e\u0301.txt",
  "\u00e9.txt",
  "ß.md",
  "İstanbul.csv",
  "\u202egnp.exe",
  "tab\there",
  "line\nbreak.txt",
  "space ",
  " lead",
  "dot.",
  ".hidden",
  "CON",
  "nul.txt",
  "x:y.txt",
  "back\\slash.txt",
  "q?m*.txt",
  "100%.txt",
  "a+b&c=d.txt",
  "😀.gif",
  "a/b/c.txt",
  "a//b.txt",
  "a/../up.txt",
  "/root.txt",
  "trip/",
  "trip/1.jpg",
  `${"very long name ".repeat(15)}.tar.gz`,
  "\u0007bell",
  "Z",
  "z",
  "É.TXT",
  "10",
  "9",
  "09",
  "007",
  "1.10",
  "1.9",
  "\ufffd",
  "\u{10ffff}"
]
const seedOdd = (shop: Shop) => {
  for (const [index, key] of odd.entries())
    shop.put("photo", key, "x".repeat((index * 37) % 101), index % 3 ? "text/plain" : "image/png")
}

const stableOf = ({ count, jobId, kind, label, size, source, target }: Loose) => ({
  count,
  jobId,
  kind,
  label,
  size,
  source,
  target
})
const settle = async (
  { ask, note }: Stage,
  jobId: string,
  conflict: string,
  count: number,
  reply?: { choice: string; everyItem: boolean }
) => {
  // How far a job is by the time its start is answered depends on the computer. What it is does not.
  const { exit: start } = await ask("JobStart", { jobId, count, conflict })
  note("start", { _tag: start._tag, cause: start.cause, value: start.value && stableOf(start.value) })
  let settled: Loose
  const question: string[] = []
  for (;;) {
    const { stream, exit } = await ask("JobWatch", { jobId }, ({ state }) => state === "waiting")
    settled = stream.at(-1)
    if (settled?.state !== "waiting" || !reply) {
      note("exit", exit)
      // One answer for all leaves open which item asked.
      note("question", reply?.everyItem ? question.length : question.sort())
      break
    }
    question.push(JSON.stringify({ ...settled.conflict, questionId: 0, targetModified: 0 }))
    await ask("JobResolve", { jobId, resolution: { questionId: settled.conflict.questionId, ...reply } })
  }
  note("settled", settled)
  note("report", await ask("JobReport", { jobId, offset: 0 }))
}
const carry = async (
  stage: Stage,
  number: number,
  tag: string,
  request: unknown,
  conflict = "ask",
  reply?: { choice: string; everyItem: boolean }
) => {
  const jobId = serial(number)
  const plan = await stage.ask(tag, { jobId, request })
  // How often it counts depends on the time it takes.
  const last = plan.stream.at(-1)
  // Which of two that run side by side ends first is nobody's promise, so neither is the time of what they wrote.
  const plain = JSON.parse(JSON.stringify(last ?? null).replace(/"targetModified":\{[^}]*\}/g, '"targetModified":0'))
  stage.note(`plan ${JSON.stringify(request)}`, { plain, exit: plan.exit })
  if (last?._tag === "Ready" && last.plan.count > 0) await settle(stage, jobId, conflict, last.plan.count, reply)
}
const tree = (shop: Shop) => {
  for (const key of ["a/", "a/1.txt", "a/b/", "a/b/2.txt", "a/b/3.txt", "c.txt", "d.txt", "ภาพ 1.txt"])
    shop.put("photo", key, key.endsWith("/") ? "" : `of ${key}`)
}

/** An object of each kind that is shown in its own way. */
const seedKind = (shop: Shop) => {
  const type = {
    "p.png": "image/png",
    "p.svg": "image/svg+xml",
    "p.html": "text/html",
    "p.json": "application/json",
    "p.jpg": "",
    "p.bin": "application/octet-stream",
    "p.md": "binary/octet-stream",
    "p.pdf": "application/pdf",
    "p.mp4": "video/mp4",
    "p.txt": "text/plain; charset=windows-874",
    "p.m4a": "audio/x-m4a",
    "p.mp3": "audio/mp3"
  }
  for (const [key, one] of Object.entries(type)) shop.put("photo", key, `content of ${key}`, one)
  shop.put("photo", "long.txt", "0123456789".repeat(150_000))
  shop.put("photo", "large.bin", new Uint8Array(9_000_000).fill(7), "application/zip")
  shop.put("photo", "empty.txt", "")
}

/** Asks about each object, and for its preview within every bound. */
const showEach = async ({ ask, note, tell }: Stage, all: ReadonlyArray<string>) => {
  for (const key of all) {
    await tell("ObjectStat", ref(key))
    const shown = await tell("PreviewDescribe", ref(key))
    for (const bound of ["look", "gallery", "none", undefined]) {
      const version = shown.exit.value?.version
      const found = await ask("PreviewFetch", {
        ...ref(key),
        ...(bound ? { bound } : {}),
        ...(version && bound !== "none" ? { version } : {})
      })
      const path: string | undefined = found.exit.value?.path
      note(
        `fetch ${key} ${bound}`,
        path === undefined
          ? found.exit
          : [
              found.exit.value.preview,
              path.split("/").at(-1),
              new Bun.CryptoHasher("md5").update(await fs.readFile(path)).digest("hex"),
              (await fs.stat(path)).mode & 0o777
            ]
      )
    }
  }
}

export const ScenarioAll: ReadonlyArray<Scenario> = [
  {
    name: "the desk",
    play: async ({ directory, note, tell }) => {
      const save = (place: unknown, own: object = {}) => tell("DeskSave", { place, look: { ...look, ...own } })
      // Neither was built with an address to report to.
      await tell("ReportRecall")
      await tell("ReportShow")
      await tell("ReportChoose", { enabled: true })
      await tell("ReportPanic", { place: { path: "src/finder.rs", line: 12, column: 5 } })
      await tell("ReportPanic", { place: null })
      await tell("DeskRecall")
      await save(null)
      await save({ _tag: "Remote", remoteId: NAS })
      await tell("DeskRecall")
      await save({ _tag: "Folder", location: at('ทริป/"a\b"/😀/') })
      await tell("DeskRecall")
      note("file", await fs.readFile(join(directory, "data/desk.json"), "utf8"))
      note("mode", (await fs.stat(join(directory, "data/desk.json"))).mode & 0o777)
      await fs.writeFile(
        join(directory, "data/desk.json"),
        '{"place":{"_tag":"Tab"},"look":{"view":"tree","group":"kind","detail":false}}'
      )
      await tell("DeskRecall")
      await fs.writeFile(join(directory, "data/desk.json"), "nonsense")
      await tell("DeskRecall")
    }
  },
  {
    name: "remotes",
    play: async ({ other, shop, tell }) => {
      const save = (tag: string, own: object, credential: unknown = Credential, id = NAS) =>
        tell(tag, { setting: SettingOf(id, shop.endpoint, own), ...(credential ? { credential } : {}) })
      await tell("RemoteList")
      await save("RemoteSave", {}, null)
      await save("RemoteSave", { name: "  Zebra\u3000" })
      await save("RemoteSave", { name: "apple b" }, Credential, TWO)
      await save("RemoteSave", { name: "Apple a" }, Credential, serial(3))
      await tell("RemoteList")
      await save("RemoteSave", { name: "Renamed", bucket: ["photo", "b-2"] }, null)
      await save("RemoteSave", { region: "eu-1" }, null)
      await save("RemoteSave", { endpoint: other.endpoint }, null)
      for (const endpoint of [
        "",
        "nas",
        "ftp://nas",
        "http://nas/a?b",
        "http://u:p@nas",
        "http://NAS.local:80/x/",
        "http://192.168.1.4",
        "http://[::1]:9000",
        "http://169.254.169.254",
        "https://nas.local/",
        "http://nas:99999",
        "http://0x7f.1",
        "http://a b"
      ])
        await save("RemoteSave", { endpoint })
      for (const own of [
        { name: " " },
        { region: "" },
        { region: "a b" },
        { bucket: ["photo", "photo"] },
        { provider: "aws" },
        { addressing: "virtual-host", endpoint: "http://127.0.0.1:9" }
      ])
        await save("RemoteSave", own)
      for (const credential of [
        { accessKeyId: "", secretAccessKey: "x" },
        { accessKeyId: "a b", secretAccessKey: "x" },
        { ...Credential, sessionToken: "é" }
      ])
        await save("RemoteSave", {}, credential)
      await save("RemoteConnect", { name: "Works" })
      await save("RemoteConnect", { name: "Named", bucket: ["photo"] })
      await save("RemoteConnect", { name: "Missing", bucket: ["nothing-here"] })
      await save("RemoteConnect", { name: "Dead", endpoint: "http://127.0.0.1:1" })
      await tell("RemoteList")
      await tell("RemoteRemove", { remoteId: serial(9) })
      await tell("RemoteRemove", { remoteId: TWO })
      await tell("RemoteList")
    },
    seed: (shop) => shop.put("photo", "a.txt", "hello")
  },
  {
    name: "listings",
    seed: (shop) => {
      seedOdd(shop)
      for (let index = 0; index < 2_345; index++)
        shop.put(
          "photo",
          `many/${index % 7 ? "row" : "Row"} ${index}.${["jpg", "txt", "pdf", "zip", "bin"][index % 5]}`,
          "y".repeat(index % 50)
        )
    },
    play: async (stage) => {
      const { ask, note, tell } = stage
      await Connect(stage)
      const view = async (target: unknown, arrangement: unknown) => {
        const opened = await ask("ListingOpen", { target, arrangement })
        const listingId: string = opened.exit.value?.listingId
        if (!listingId) return note("no listing", opened)
        const { stream } = await ask(
          "ListingWatch",
          { listingId },
          ({ phase }) => phase !== "loading" && phase !== "idle"
        )
        const last = stream.at(-1)
        note(`listing ${JSON.stringify([target, arrangement])}`, { ...last, revision: 0 })
        const { revision, rowCount } = last
        for (let offset = 0; offset < rowCount; offset += 500) {
          const { exit } = await ask("ListingWindow", { listingId, revision, offset, limit: 500 })
          note("window", { ...exit.value, revision: 0 })
        }
        return { listingId, revision }
      }
      for (const field of ["name", "size", "modified", "kind"])
        for (const order of ["ascending", "descending"])
          await view({ _tag: "Folder", location: at() }, { ...byName, field, order })
      for (const group of ["name", "kind", "size", "modified"])
        await view({ _tag: "Folder", location: at() }, { ...byName, group })
      for (const filter of ["TXT", "é", "ภาพ", "i", "ss", "%"])
        await view({ _tag: "Folder", location: at() }, { ...byName, filter })
      for (const prefix of ["a/", "a//", "trip/", "ภาพถ่าย/", "none/"])
        await view({ _tag: "Folder", location: at(prefix) }, byName)
      for (const start of ["a", "many/Row 1", "file", "ภ"])
        await view({ _tag: "Search", location: at(), start: EncodeKey(start) }, byName)
      const many = await view({ _tag: "Folder", location: at("many/") }, { ...byName, field: "size", group: "kind" })
      if (!many) return
      const { listingId, revision } = many
      for (const seek of [
        { _tag: "Key", key: EncodeKey("many/row 9.bin") },
        { _tag: "Key", key: "none" },
        { _tag: "Name", name: "ROW 22" },
        { _tag: "Name", name: "x" }
      ]) {
        const { exit } = await ask("ListingLocate", { listingId, revision, seek })
        note("locate", exit.value?.offset)
      }
      const check = await ask("ListingCheck", {
        listingId,
        revision,
        key: ["none", ...[3, 1, 2].map((one) => EncodeKey(`many/row ${one}.pdf`)), EncodeKey("many/row 1.txt")]
      })
      note("check", [check.exit.value?.offset, check.exit.value?.finished])
      const frozen = await ask("SelectionFreeze", { listingId, revision, range: { start: 5, end: 40 } })
      note("frozen", { ...frozen.exit.value, revision: 0 })
      const whole = await ask("SelectionFreeze", { listingId, revision, range: null })
      note("whole", { ...whole.exit.value, revision: 0 })
      const stale = await ask("ListingWindow", { listingId, revision: revision + 100, offset: 0, limit: 10 })
      note("stale", [stale.exit._tag, stale.exit.cause?.[0]?.error?._tag])
      const manifestId = frozen.exit.value?.manifestId
      const plan = await ask("JobPlan", {
        jobId: serial(1),
        request: {
          _tag: "Copy",
          source: {
            remoteId: NAS,
            bucket: "photo",
            selection: { _tag: "Manifest", manifestId, except: [EncodeKey("many/row 5.jpg")] }
          },
          target: at("to/")
        }
      })
      note("plan", plan.stream.at(-1))
      await tell("SelectionRelease", { manifestId })
      const gone = await ask("JobPlan", {
        jobId: serial(2),
        request: {
          _tag: "Delete",
          source: { remoteId: NAS, bucket: "photo", selection: { _tag: "Manifest", manifestId, except: [] } }
        }
      })
      note("gone", gone.exit.cause?.[0]?.error?._tag)
      await tell("ListingClose", { listingId })
      await tell("ListingMore", { listingId })
      await tell("ListingRefresh", { listingId })
      await tell("ListingOpen", {
        target: { _tag: "Folder", location: { ...at(), bucket: "nothing" } },
        arrangement: byName
      })
      await tell("ListingOpen", { target: { _tag: "Folder", location: at("", serial(8)) }, arrangement: byName })
    }
  },
  // Two halves, because together they came close to the limit of one test on a slow runner.
  {
    name: "objects with awkward names",
    seed: seedOdd,
    play: async (stage) => {
      await Connect(stage)
      await showEach(stage, odd)
    }
  },
  {
    name: "objects and previews",
    seed: (shop) => {
      seedOdd(shop)
      seedKind(shop)
    },
    play: async (stage) => {
      const { tell } = stage
      await Connect(stage)
      await showEach(stage, [
        "p.png",
        "p.svg",
        "p.html",
        "p.json",
        "p.jpg",
        "p.bin",
        "p.md",
        "p.pdf",
        "p.mp4",
        "p.m4a",
        "p.mp3",
        "p.txt",
        "long.txt",
        "large.bin",
        "empty.txt",
        "none",
        "none/",
        "a/",
        "a/b/"
      ])
      await tell("PreviewFetch", { ...ref("p.png"), bound: "look", version: "old" })
      for (const [prefix, name] of [
        ["", "new"],
        ["", "new"],
        ["", "trip"],
        ["", "a.txt"],
        ["trip/", "ใหม่"],
        ["", "a/b"],
        ["", ".."],
        ["", "x\u0000"]
      ] as const)
        await tell("FolderCreate", { location: at(prefix), name })
    }
  },
  {
    name: "copies inside one server",
    seed: (shop) => {
      tree(shop)
      shop.put("photo", "to/c.txt", "older")
      shop.put("photo", "to/a/1.txt", "older too")
    },
    play: async (stage) => {
      await Connect(stage)
      const { note, shop } = stage
      const both = pick(["a/", "c.txt", "d.txt"])
      await carry(stage, 1, "JobPlan", { _tag: "Copy", source: both, target: at("to/") }, "skip")
      await carry(stage, 2, "JobPlan", { _tag: "Copy", source: both, target: at("to/") }, "keep-both")
      await carry(stage, 3, "JobPlan", { _tag: "Copy", source: both, target: at("to/") }, "replace")
      await carry(stage, 4, "JobPlan", { _tag: "Copy", source: pick(["c.txt", "a/"]), target: at("to/") }, "ask", {
        choice: "keep-both",
        everyItem: false
      })
      await carry(stage, 5, "JobPlan", { _tag: "Copy", source: pick(["c.txt", "a/"]), target: at("to/") }, "ask", {
        choice: "skip",
        everyItem: true
      })
      note("content", shop.content("photo"))
      await carry(stage, 6, "JobPlan", { _tag: "Copy", source: pick(["c.txt"]), target: at() }, "keep-both")
      await carry(stage, 7, "JobPlan", { _tag: "Copy", source: pick(["a/"]), target: at("a/b/") })
      await carry(stage, 8, "JobPlan", { _tag: "Copy", source: pick(["none", "none/"]), target: at("to/") })
      const list = await stage.ask("JobList")
      note("list", list.exit.value)
      for (const job of list.exit.value) note("dismiss", await stage.ask("JobDismiss", { jobId: job.jobId }))
      await stage.tell("JobList")
      await stage.tell("JobReport", { jobId: serial(1), offset: 0 })
      await stage.tell("JobResume", { jobId: serial(1) })
    }
  },
  {
    name: "moves, renames and deletes",
    seed: tree,
    play: async (stage) => {
      await Connect(stage)
      const { note, shop } = stage
      await carry(stage, 1, "JobPlan", { _tag: "Rename", source: ref("c.txt"), name: "ใหม่ 1.txt" })
      await carry(stage, 2, "JobPlan", { _tag: "Rename", source: ref("a/"), name: "A" })
      await carry(stage, 3, "JobPlan", { _tag: "Rename", source: ref("d.txt"), name: "ภาพ 1.txt" }, "ask", {
        choice: "keep-both",
        everyItem: false
      })
      note("content", shop.content("photo"))
      await carry(stage, 4, "JobPlan", { _tag: "Move", source: pick(["A/b/", "ภาพ 1.txt"]), target: at("moved/") })
      await carry(stage, 5, "JobPlan", { _tag: "Move", source: pick(["A/"]), target: at("A/") })
      await carry(stage, 6, "JobPlan", { _tag: "Move", source: pick(["A/"]), target: at("moved/", TWO) })
      note("content", shop.content("photo"))
      await carry(stage, 7, "JobPlan", { _tag: "Delete", source: pick(["moved/"]) })
      await carry(stage, 8, "JobPlan", { _tag: "Rename", source: ref("none"), name: "x" })
      await stage.tell("JobPlan", {
        jobId: serial(8),
        request: { _tag: "Rename", source: ref("ใหม่ 1.txt"), name: "a/b" }
      })
    }
  },
  {
    name: "copies between two servers",
    seed: (shop, other) => {
      tree(shop)
      shop.put("photo", "large.bin", new Uint8Array(40_000_000).fill(9), "application/zip")
      other.put("photo", "c.txt", "older")
    },
    play: async (stage) => {
      await Connect(stage)
      await carry(
        stage,
        1,
        "JobPlan",
        { _tag: "Copy", source: pick(["a/", "c.txt", "large.bin"]), target: at("", TWO) },
        "ask",
        { choice: "replace", everyItem: false }
      )
      await carry(stage, 2, "JobPlan", {
        _tag: "Move",
        source: pick(["large.bin", "ภาพ 1.txt"]),
        target: at("in/", TWO)
      })
      stage.note("open", [stage.shop.open.size, stage.other.open.size])
    }
  },
  {
    name: "files of this computer",
    seed: (shop) => {
      tree(shop)
      seedOdd(shop)
      shop.put("photo", "large.bin", new Uint8Array(40_000_000).fill(9), "application/zip")
    },
    play: async (stage) => {
      await Connect(stage)
      const home = join(stage.directory, "home")
      await fs.mkdir(join(home, "in/deep"), { recursive: true })
      await fs.mkdir(join(home, "out"))
      const text = {
        "in/1.txt": "one",
        "in/deep/ทดสอบ.md": "two",
        "in/deep/none": "",
        "in/.DS_Store": "x",
        "c.txt": "mine",
        ...(IsWindows ? {} : { "in/odd\\name.html": "<p>" })
      }
      for (const [name, own] of Object.entries(text)) await fs.writeFile(join(home, name), own)
      await fs.writeFile(join(home, "big.bin"), new Uint8Array(40_000_000).fill(3))
      await fs.symlink(join(home, "c.txt"), join(home, "in/link"))
      const up = (path: string[], prefix: string) => ({
        _tag: "UploadPath",
        path: path.map((one) => join(home, one)),
        target: at(prefix)
      })
      await carry(stage, 1, "PathPlan", up(["in", "c.txt", "big.bin"], "up/"))
      await carry(stage, 2, "PathPlan", up(["c.txt"], ""), "keep-both")
      await carry(stage, 3, "PathPlan", up(["c.txt"], ""), "ask", { choice: "replace", everyItem: false })
      await carry(stage, 4, "PathPlan", up(["none"], ""))
      const down = (key: string[], directory = "out") => ({
        _tag: "DownloadPath",
        source: pick(key),
        directory: join(home, directory)
      })
      await carry(
        stage,
        5,
        "PathPlan",
        down([...odd.filter((key) => !key.includes("//") && !key.includes("..") && !key.startsWith("/")), "large.bin"])
      )
      await carry(stage, 6, "PathPlan", down(["a/", "c.txt"]), "keep-both")
      await carry(stage, 7, "PathPlan", down(["a/", "c.txt"]), "skip")
      await carry(stage, 8, "PathPlan", down(["a/", "c.txt"]), "replace")
      await carry(stage, 9, "PathPlan", down(["c.txt"], "none"))
      const file = (await fs.readdir(home, { recursive: true, withFileTypes: true })).filter((one) => one.isFile())
      const seen: string[] = []
      for (const one of file) {
        const path = join(one.parentPath, one.name)
        seen.push(
          `${path} ${new Bun.CryptoHasher("md5").update(await fs.readFile(path)).digest("hex")} ${((await fs.stat(path)).mode & 0o777).toString(8)}`
        )
      }
      stage.note("file", seen.sort())
    }
  },
  {
    name: "calls that break the contract",
    play: async ({ ask, note }) => {
      const none = { remoteId: "x" }
      const bad: ReadonlyArray<readonly [string, unknown]> = [
        ["Nothing", null],
        ["BucketList", none],
        ["BucketList", null],
        ["BucketList", {}],
        ["RemoteSave", {}],
        ["RemoteRemove", none],
        ["ListingOpen", { target: { _tag: "Tab" }, arrangement: byName }],
        ["ListingOpen", { target: { _tag: "Folder", location: { ...at(), prefix: "a" } }, arrangement: byName }],
        ["ListingOpen", { target: { _tag: "Folder", location: at() }, arrangement: { ...byName, field: "x" } }],
        [
          "ListingOpen",
          { target: { _tag: "Folder", location: at() }, arrangement: { ...byName, filter: "x".repeat(201) } }
        ],
        ["ListingWindow", { listingId: serial(1), revision: 0, offset: 0, limit: 1 }],
        ["ListingWindow", { listingId: serial(1), revision: 1, offset: 0, limit: 501 }],
        ["ListingWindow", { listingId: serial(1), revision: 1, offset: -1, limit: 1 }],
        ["ListingCheck", { listingId: serial(1), revision: 1, key: [] }],
        ["ObjectStat", { ...ref("a"), key: "" }],
        ["ObjectStat", { ...ref("a"), key: "a b" }],
        ["ObjectStat", { ...ref("a"), bucket: "A/" }],
        ["JobStart", { jobId: serial(1), count: 1, conflict: "maybe" }],
        ["JobStart", { jobId: serial(1), count: 1.5, conflict: "ask" }],
        ["JobWatch", { jobId: "1" }],
        ["JobResolve", { jobId: serial(1), resolution: {} }],
        ["PathPlan", { jobId: serial(1), request: { _tag: "UploadPath", path: ["a.txt"], target: at() } }],
        ["PathPlan", { jobId: serial(1), request: { _tag: "UploadPath", path: [], target: at() } }],
        ["DeskSave", { place: null, look: { ...look, view: "cube" } }],
        ["DeskSave", { place: { _tag: "Folder", location: { ...at(), prefix: "no-slash" } }, look }],
        // Whole, and refused by what they ask for.
        ["ListingWindow", { listingId: serial(1), revision: 1, offset: 0, limit: 1 }],
        ["JobStart", { jobId: serial(1), count: 1, conflict: "ask" }],
        ["JobWatch", { jobId: serial(1) }],
        ["JobCancel", { jobId: serial(1) }],
        ["JobResume", { jobId: serial(1) }],
        ["JobDismiss", { jobId: serial(1) }],
        ["JobReport", { jobId: serial(1), offset: 0 }],
        ["ObjectStat", ref("a")],
        ["PreviewDescribe", ref("a")],
        ["BucketRecall", { remoteId: NAS }]
      ]
      for (const [tag, payload] of bad) {
        const { exit } = await ask(tag, payload)
        const cause = exit.cause?.[0]
        // The words for a program are for its log alone.
        note(`${tag} ${JSON.stringify(payload)}`.slice(0, 200), cause?._tag === "Die" ? "Die" : exit)
      }
    }
  }
]
