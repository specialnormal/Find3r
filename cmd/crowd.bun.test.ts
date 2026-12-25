import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, expect, it } from "vitest"

import { DataPath } from "@/shared/config/app.config"

import { HELPER, NAS, StartService } from "./twin.bun"

/** The service that Edge ships, under what the window asks at once, takes back and leaves out. */
const service = process.env["FIND3R_EDGE"]
const command = [resolve(service ?? "")]
const folder: string[] = []
const makeFolder = async () => {
  const made = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "find3r-crowd-"))
  folder.push(made)
  return made
}
afterAll(() => Promise.all(folder.map((one) => fs.rm(one, { recursive: true, force: true }))))

/** A disk that others use as well may take long over each save. */
const test = (name: string, body: () => Promise<void>) => it.skipIf(!service)(name, body, 60_000)

const look = {
  view: "gallery",
  field: "name",
  order: "descending",
  group: "none",
  iconSize: "large",
  itemInfo: true,
  detail: false
}
const desk = (bucket: string) => ({ place: { _tag: "Folder", location: { remoteId: NAS, bucket, prefix: "" } }, look })

test("answers each of many requests once", async () => {
  const one = StartService(command, await makeFolder())
  const all = await Promise.all(
    Array.from({ length: 400 }, (_, id) => one.ask(id % 2 === 0 ? "DeskRecall" : "RemoteList"))
  )
  expect(all.map(({ exit }) => exit._tag)).toEqual(all.map(() => "Success"))
  expect(await one.close()).toBe(0)
})

test("keeps saves in the order in which they came", async () => {
  const one = StartService(command, await makeFolder())
  const said: number[] = []
  const save = Array.from({ length: 60 }, (_, id) =>
    one.ask("DeskSave", desk(`bucket-${id}`)).then(({ exit }) => {
      expect(exit._tag).toBe("Success")
      said.push(id)
    })
  )
  const last = await one.ask("DeskRecall")
  await Promise.all(save)
  expect(last.exit.value).toEqual(desk("bucket-59"))
  expect(said).toEqual(said.toSorted((left, right) => left - right))
  await one.close()
})

test("does what the window asked just before it went", async () => {
  for (const each of [command, HELPER]) {
    const home = await makeFolder()
    const one = StartService(each, home)
    await one.ask("AppStatus")
    void one.ask("DeskSave", desk("last"))
    expect(await one.close()).toBe(0)
    const next = StartService(each, home)
    expect((await next.ask("DeskRecall")).exit.value, each.join(" ")).toEqual(desk("last"))
    await next.close()
  }
})

test("ends what is taken back, and goes on with the rest", async () => {
  const one = StartService(command, await makeFolder())
  // This one never ends by itself, and is taken back at its first word.
  const watch = Array.from({ length: 80 }, () => one.ask("JobFeed", null, () => true))
  expect((await one.ask("DeskRecall")).exit._tag).toBe("Success")
  const all = await Promise.all(watch)
  for (const { exit } of all) {
    expect(exit._tag).toBe("Failure")
    expect(exit.cause).toMatchObject([{ _tag: "Interrupt" }])
  }
  expect((await one.ask("RemoteList")).exit._tag).toBe("Success")
  expect(await one.close()).toBe(0)
})

test("keeps its data apart from that of the main line, with a key of its own", async () => {
  const home = await makeFolder()
  const own = { HOME: home, USERPROFILE: home, FIND3R_DATA_DIR: "", FIND3R_MASTER_KEY: "" }
  const one = StartService(command, home, own)
  expect((await one.ask("AppStatus")).exit.value).toMatchObject({ warning: [], keySource: "data-file" })
  await one.ask("DeskSave", desk("photo"))
  await one.close()
  expect(await fs.readdir(join(home, ".config"))).toEqual(["find3r-edge"])
  expect(await fs.readdir(join(home, ".config/find3r-edge"))).toContain(DataPath.DESK)
})

test("ends by itself when the window goes in the middle of a stream", async () => {
  for (const each of [command, HELPER]) {
    const one = StartService(each, await makeFolder())
    void one.ask("JobFeed")
    await one.ask("RemoteList")
    expect(await one.close(), each.join(" ")).toBe(0)
  }
})
