import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { expect, it } from "vitest"

import { StartCode } from "@/shared/config/start.config"

import { IsWindows } from "./stage.bun"
import { Credential, HELPER, NAS, Play, SettingOf, StartService, TWO, type Stage } from "./twin.bun"

/** The service that Edge ships. */
const service = process.env["FIND3R_EDGE"]
const edge = [resolve(service ?? "")]

const jobId = (serial: number) => `00000000-0000-4000-8000-00000000000${serial}`
const at = (prefix: string, remoteId = NAS) => ({ remoteId, bucket: "photo", prefix })
const pick = (...key: string[]) => ({ remoteId: NAS, bucket: "photo", selection: { _tag: "Pick", key } })
const byName = { field: "name", order: "ascending", filter: "", group: "none" }
const look = {
  view: "gallery",
  field: "size",
  order: "descending",
  group: "kind",
  iconSize: "large",
  itemInfo: false,
  detail: true
}
const open = { target: { _tag: "Folder", location: at("") }, arrangement: byName }

/** Leaves something of every kind on the disk. */
const leave = async ({ ask, other, shop }: Stage) => {
  await ask("RemoteSave", {
    setting: SettingOf(NAS, shop.endpoint, { name: "ที่บ้าน" }),
    credential: { ...Credential, sessionToken: "token/é".slice(0, 6) }
  })
  await ask("RemoteSave", { setting: SettingOf(TWO, other.endpoint, { bucket: ["photo"] }), credential: Credential })
  await ask("DeskSave", { place: { _tag: "Folder", location: at("a/") }, look })
  await ask("BucketList", { remoteId: NAS })
  const { exit } = await ask("ListingOpen", open)
  await ask("ListingWatch", { listingId: exit.value.listingId }, ({ phase }) => phase === "complete")
  const ref = { remoteId: NAS, bucket: "photo", key: "a.txt" }
  const { value } = (await ask("PreviewDescribe", ref)).exit
  await ask("PreviewFetch", { ...ref, bound: "look", version: value.version })
  const run = async (serial: number, request: unknown, conflict: string) => {
    const { stream } = await ask("JobPlan", { jobId: jobId(serial), request })
    const count = stream.at(-1).plan.count
    await ask("JobStart", { jobId: jobId(serial), count, conflict })
    await ask("JobWatch", { jobId: jobId(serial) }, ({ state }) => state === "waiting")
  }
  await run(1, { _tag: "Copy", source: pick("a/", "a.txt"), target: at("to/") }, "skip")
  await run(2, { _tag: "Move", source: pick("b.txt"), target: at("", TWO) }, "ask")
  // Copies are written a moment later.
  await Bun.sleep(500)
}
/** What another program makes of it. */
const find = async ({ ask, note, other, shop, tell }: Stage) => {
  await tell("DeskRecall")
  await tell("RemoteList")
  await tell("BucketRecall", { remoteId: NAS })
  const asked = shop.line.length
  const { exit } = await ask("ListingOpen", open)
  note("listing", { ...exit.value, revision: 0 })
  const { value } = (
    await ask("ListingWindow", {
      listingId: exit.value.listingId,
      revision: exit.value.revision,
      offset: 0,
      limit: 500
    })
  ).exit
  note("row", value.row)
  // It came from the disk alone.
  note("asked", shop.line.length - asked)
  const ref = { remoteId: NAS, bucket: "photo", key: "a.txt" }
  const shown = (await ask("PreviewDescribe", ref)).exit.value
  const got = shop.line.filter((line) => line.startsWith("GET /photo/a.txt")).length
  note("preview", (await ask("PreviewFetch", { ...ref, bound: "look", version: shown.version })).exit._tag)
  note("read again", shop.line.filter((line) => line.startsWith("GET /photo/a.txt")).length - got)
  await tell("JobList")
  await tell("JobReport", { jobId: jobId(1), offset: 0 })
  await tell("JobReport", { jobId: jobId(2), offset: 0 })
  await tell("JobResume", { jobId: jobId(1) })
  await tell("JobResume", { jobId: jobId(2) })
  const { stream } = await ask("JobWatch", { jobId: jobId(2) }, ({ state }) => state === "waiting")
  const { conflict } = stream.at(-1)
  await ask("JobResolve", {
    jobId: jobId(2),
    resolution: { questionId: conflict.questionId, choice: "keep-both", everyItem: false }
  })
  await ask("JobWatch", { jobId: jobId(2) })
  note("content", [shop.content("photo"), other.content("photo")])
  for (const serial of [1, 2]) await tell("JobDismiss", { jobId: jobId(serial) })
  await tell("JobList")
}
const pass = (first: ReadonlyArray<string>, second: ReadonlyArray<string>) =>
  Play(
    first,
    async (stage) => {
      await leave(stage)
      stage.note("end", await stage.again(second))
      await find(stage)
      stage.note("journal", await fs.readdir(join(stage.directory, "data/job")))
    },
    {
      seed: (shop, other) => {
        for (const key of ["a/", "a/1.txt", "a.txt", "b.txt", "to/a.txt", "ภาพ/1.jpg"])
          shop.put("photo", key, key.endsWith("/") ? "" : `of ${key}`)
        other.put("photo", "b.txt", "theirs")
      }
    }
  )

it.skipIf(!service)(
  "Edge and the main line read each other's data directory, down to a job in the middle",
  async () => {
    const [wanted, ...all] = await Promise.all([
      pass(HELPER, HELPER),
      pass(HELPER, edge),
      pass(edge, HELPER),
      pass(edge, edge)
    ])
    for (const one of all) expect(one.note).toEqual(wanted.note)
  },
  60_000
)

/** A folder that goes with the test. */
const directoryOf = async () => {
  const path = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "find3r-disk-"))
  return { path, [Symbol.asyncDispose]: () => fs.rm(path, { recursive: true, force: true }) }
}
/** What a start over this folder ends with, or `null` when it serves. */
const code = async (command: ReadonlyArray<string>, directory: string, own: Readonly<Record<string, string>> = {}) => {
  const one = StartService(command, directory, own)
  const { exit } = await one.ask("RemoteList")
  await one.close()
  return exit._tag === "Dead" ? exit.value : null
}

it.skipIf(!service)(
  "a start that cannot work ends with the code that tells the window why, whoever made the directory",
  async () => {
    for (const [first, second] of [
      [HELPER, edge],
      [edge, HELPER],
      [edge, edge]
    ] as const) {
      await using folder = await directoryOf()
      const holder = StartService(first, folder.path)
      await holder.ask("RemoteList")
      expect(await code(second, folder.path)).toBe(StartCode.LOCKED)
      expect(await holder.close()).toBe(0)
      expect(await code(second, folder.path, { FIND3R_MASTER_KEY: "1".repeat(64) })).toBe(StartCode.KEY)
      expect(await code(second, folder.path, { FIND3R_MASTER_KEY: "nonsense" })).toBe(StartCode.KEY)
      expect(await code(second, folder.path)).toBeNull()
      const store = new Database(join(folder.path, "data/find3r.db"))
      store.run("PRAGMA user_version = 99")
      store.close()
      expect(await code(second, folder.path)).toBe(StartCode.NEWER)
    }
  },
  60_000
)

it.skipIf(!service)(
  "Edge makes its key and its folder by itself, beside those of the main line",
  async () => {
    await using folder = await directoryOf()
    const start = async () => {
      const one = StartService(edge, folder.path, {
        FIND3R_DATA_DIR: "",
        FIND3R_MASTER_KEY: "",
        ...(IsWindows ? { USERPROFILE: folder.path } : {})
      })
      const { exit } = await one.ask("AppStatus")
      expect(exit.value).toMatchObject({ host: "desktop", keySource: "data-file", warning: [] })
      expect(await one.close()).toBe(0)
      return fs.readFile(join(folder.path, ".config/find3r-edge/master.key"), "utf8")
    }
    const key = await start()
    expect(key).toMatch(/^[0-9a-f]{64}\n$/)
    expect(await start()).toBe(key)
    expect(await fs.readdir(join(folder.path, ".config"))).toEqual(["find3r-edge"])
  },
  60_000
)
