import { generateKeyPairSync } from "node:crypto"

import { expect, it } from "@effect/vitest"
import { Effect, Redacted } from "effect"

import { DesktopFeed } from "./desktop"
import {
  AnswerProblem,
  FileProblem,
  HealthyScene,
  LookProblem,
  NewestKit,
  NoticeProblem,
  PackageFile,
  ProgramProblem,
  ReadLook,
  ReadProgram,
  Scene,
  SceneProblem,
  ScenePlay,
  TrialBuild,
  TrialRelease
} from "./windows"

/** The parts of a Windows program that the checks read: its headers, and its version somewhere behind them. */
const program = (option: { subsystem?: number; version?: readonly number[]; text?: string } = {}) => {
  const { subsystem = 2, text = "", version = [0, 2, 0, 0] } = option
  const head = Buffer.alloc(0x200)
  head.write("MZ")
  head.writeUInt32LE(0x80, 0x3c)
  head.write("PE\0\0", 0x80)
  head.writeUInt16LE(subsystem, 0x80 + 0x5c)
  const [major = 0, minor = 0, patch = 0, build = 0] = version
  const fixed = Buffer.alloc(16)
  fixed.writeUInt32LE(0xfeef04bd, 0)
  fixed.writeUInt32LE(0x0001_0000, 4)
  fixed.writeUInt16LE(minor, 8)
  fixed.writeUInt16LE(major, 10)
  fixed.writeUInt16LE(build, 12)
  fixed.writeUInt16LE(patch, 14)
  return new Uint8Array(Buffer.concat([head, Buffer.from(text), fixed]))
}

it("takes the newest Windows SDK that has the tool", () => {
  const name = ["10.0.9000.0", "x64", "10.0.26100.0", "10.0.17134.0", "arm64"]
  expect(NewestKit(name, () => true)).toBe("10.0.26100.0")
  expect(NewestKit(name, (one) => one !== "10.0.26100.0")).toBe("10.0.17134.0")
  expect(NewestKit(["x64"], () => true)).toBeUndefined()
})

it("reads the version and the kind of a program", () => {
  expect(ReadProgram(program({ version: [1, 20, 3, 4] }))).toEqual({ subsystem: 2, version: "1.20.3.4" })
  expect(ReadProgram(program({ subsystem: 3 }))?.subsystem).toBe(3)
  expect(ReadProgram(program().slice(0, 0x200))).toEqual({ subsystem: 2, version: undefined })
  // The signature alone, as a constant in some code, is no version.
  const code = Buffer.from(program())
  code.writeUInt32LE(7, 0x204)
  expect(ReadProgram(new Uint8Array(code))?.version).toBeUndefined()
  for (const text of ["", "MZ", "#!/bin/sh\necho no program, whatever its length is and however long it goes on"]) {
    expect(ReadProgram(new TextEncoder().encode(text))).toBeUndefined()
  }
})

const manifest = "PerMonitorV2 Microsoft.Windows.Common-Controls"
it("accepts only programs of this version that open no console", () => {
  const helper = (option: Parameters<typeof program>[0]) => ProgramProblem(PackageFile.HELPER, program(option), "0.2.0")
  expect(helper({})).toEqual([])
  expect(helper({ version: [1, 5, 0, 0] })).toEqual([
    "find3r-service.exe says version 1.5.0.0, package.json says 0.2.0."
  ])
  expect(helper({ subsystem: 3 })).toEqual(["find3r-service.exe would open a console."])
  expect(ProgramProblem(PackageFile.HELPER, new Uint8Array(4), "0.2.0")).toEqual([
    "find3r-service.exe is no Windows program."
  ])
})

it("wants the window to run on a Windows without the C runtime, and with its manifest", () => {
  const window = (text: string) => ProgramProblem(PackageFile.WINDOW, program({ text }), "0.2.0")
  expect(window(manifest)).toEqual([])
  expect(window(`${manifest} VCRUNTIME140.dll`)).toEqual([
    "Find3r.exe needs the C runtime, which not every Windows has: vcruntime140."
  ])
  expect(window(`${manifest} api-ms-win-crt-heap-l1-1-0.dll`)[0]).toContain("api-ms-win-crt")
  expect(window("PerMonitorV2")).toEqual(["Find3r.exe has no manifest with Microsoft.Windows.Common-Controls."])
})

it("wants exactly the four files, in one folder", () => {
  const all = Object.values(PackageFile).map((name) => `Find3r/${name}`)
  expect(FileProblem(all)).toEqual([])
  expect(FileProblem(all.map((name) => name.replace("/", "\\")))).toEqual([])
  expect(FileProblem(all.filter((name) => name !== "Find3r/LICENSE"))).toEqual(["Missing: Find3r/LICENSE."])
  expect(FileProblem([...all, "Find3r/find3r-service.pdb"])).toEqual(["Unexpected: Find3r/find3r-service.pdb."])
})

it("wants the notices of all four parts", () => {
  const text = "JAVASCRIPT PACKAGES\n\nRUST CRATES\n\nRUST STANDARD LIBRARY\n\nBUN RUNTIME\n"
  expect(NoticeProblem(text)).toEqual([])
  expect(NoticeProblem(text.replace("RUST CRATES", "about RUST CRATES"))).toEqual(["No notices for: RUST CRATES."])
})

it("wants the first line of the helper to be the right answer", () => {
  const answer = (version: string, tag = "Success") =>
    JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: tag, value: { version, host: "desktop" } } })
  expect(AnswerProblem(`${answer("0.2.0")}\n`, "0.2.0")).toBeUndefined()
  for (const text of [
    "",
    "ERROR find3r.lock\n",
    answer("0.1.0"),
    answer("0.2.0", "Failure"),
    `x\n${answer("0.2.0")}`
  ]) {
    expect(AnswerProblem(text, "0.2.0"), text).toContain("The unpacked helper did not answer with version 0.2.0")
  }
})

const scene = { name: "menu", client: 960, width: 976, height: 689, color: 400, share: 0.6, change: 0.04 }
const look = {
  title: "Find3r",
  width: 1096,
  height: 689,
  color: 353,
  share: 0.66,
  alive: true,
  exit: 0,
  left: 0,
  scene: [scene]
}
it("tells a drawn window from a blank one", () => {
  expect(LookProblem(look, ["find3r.lock"])).toEqual([])
  expect(LookProblem({ ...look, color: 2 }, ["find3r.lock"])[0]).toContain("the window is blank")
  expect(LookProblem({ ...look, share: 0.999 }, ["find3r.lock"])[0]).toContain("the window is blank")
  expect(LookProblem({ ...look, width: 0, height: 0 }, ["find3r.lock"])[0]).toContain("no window")
  expect(LookProblem({ ...look, alive: false }, ["find3r.lock"])).toEqual(["The window ended by itself."])
  expect(LookProblem({ ...look, exit: 101 }, ["find3r.lock"])).toEqual(["Closing the window ended the app with 101."])
  expect(LookProblem({ ...look, exit: null }, ["find3r.lock"])).toEqual(["Closing the window did not end the app."])
  expect(LookProblem({ ...look, left: 1 }, ["find3r.lock"])).toEqual(["The helper kept running without its window."])
  // A window that could not start its helper also shows something.
  expect(LookProblem(look, [])).toEqual(["The window's helper never opened its data folder."])
})

it.effect("reads the report of the photographer", () =>
  Effect.gen(function* () {
    expect(yield* ReadLook(JSON.stringify(look))).toEqual(look)
    // Windows PowerShell may write a byte order mark.
    expect(yield* ReadLook(`\uFEFF${JSON.stringify(look)}`)).toEqual(look)
    expect((yield* Effect.flip(ReadLook("Exception"))).message).toContain("report")
  })
)

it("tells the photographer which keys to press", () => {
  const play = ScenePlay([
    { name: "open", width: 1080, key: [["down"], ["ctrl", "o"]] },
    { name: "menu", width: 960, click: [28, 26], bare: true, wait: 9_000, key: [] }
  ])
  expect(play).toEqual([
    { name: "open", width: 1080, click: [], bare: false, wait: 1_500, key: [[0x28], [0xa2, 0x4f]] },
    { name: "menu", width: 960, click: [28, 26], bare: true, wait: 9_000, key: [] }
  ])
  // Each name becomes a file.
  const all = [...HealthyScene, ...Scene]
  expect(new Set(all.map(({ name }) => name)).size).toBe(all.length)
  for (const { name } of all) expect(name).toMatch(/^[a-z-]+$/)
})

it("takes one picture for the README, without the frame around the window", () => {
  expect(HealthyScene.map(({ bare, name }) => [name, bare])).toEqual([["readme", true]])
  expect(Scene.some(({ bare }) => bare)).toBe(false)
})

it("doubts a scene that is blank, looks like the one before it or has another width", () => {
  const wanted = [{ name: "menu", width: 960, key: [] }]
  expect(SceneProblem(wanted, [scene])).toEqual([])
  expect(SceneProblem(wanted, [])).toEqual(["menu: there is no picture."])
  expect(SceneProblem(wanted, [{ ...scene, color: 1 }])[0]).toContain("menu: the window is blank")
  expect(SceneProblem(wanted, [{ ...scene, change: 0.0001 }])).toEqual(["menu: it looks like the picture before it."])
  expect(SceneProblem(wanted, [{ ...scene, client: 1080 }])).toEqual(["menu: the window is 1080 wide and not 960."])
})

it.effect("makes a trial release that the installed app takes for the next one", () =>
  Effect.gen(function* () {
    const pair = generateKeyPairSync("ed25519")
    const pin = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex")
    const secret = Redacted.make(pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString())
    const [old, next] = [TrialBuild("1.2.3", 1), TrialBuild("1.2.3", 2)]
    const file = { size: 5, sha256: "a".repeat(64) }
    const { payload } = yield* DesktopFeed(TrialRelease(next, file), secret, pin)
    expect(JSON.parse(payload)).toMatchObject({
      channel: "edge",
      version: "1.2.3-edge.2",
      sequence: old.sequence + 1,
      files: expect.arrayContaining([{ name: "Find3r-Edge-1.2.3-edge.2-windows-x64.zip", ...file }])
    })
    expect(next.commit).not.toBe(old.commit)
  })
)
