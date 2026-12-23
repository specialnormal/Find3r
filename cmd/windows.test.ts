import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

import {
  AnswerProblem,
  ArchiveName,
  FileProblem,
  IconOf,
  IconSource,
  LookProblem,
  NewestKit,
  NoticeProblem,
  PackageFile,
  ProgramProblem,
  ReadLook,
  ReadProgram,
  ResourceOf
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

it("names the archive after its version", () => {
  expect(ArchiveName("0.2.0")).toBe("Find3r-0.2.0-windows-x64.zip")
})

it("takes the newest Windows SDK that has the tool", () => {
  const name = ["10.0.9000.0", "x64", "10.0.26100.0", "10.0.17134.0", "arm64"]
  expect(NewestKit(name, () => true)).toBe("10.0.26100.0")
  expect(NewestKit(name, (one) => one !== "10.0.26100.0")).toBe("10.0.17134.0")
  expect(NewestKit(["x64"], () => true)).toBeUndefined()
})

it("describes the window's program with its icon and version", () => {
  const text = ResourceOf("1.20.3")
  // GPUI loads the icon with the number 1. Its own resource brings the manifest, and a second one would not link.
  expect(text).toContain('1 ICON "icon.ico"')
  expect(text).toContain("FILEVERSION 1,20,3,0")
  expect(text).toContain('VALUE "ProductVersion", "1.20.3"')
  expect(text).toContain('VALUE "FileDescription", "Find3r"')
  expect(text).not.toMatch(/MANIFEST/i)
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

const look = { title: "Find3r", width: 1096, height: 689, color: 353, share: 0.66, alive: true, exit: 0, left: 0 }
it("tells a drawn window from a blank one", () => {
  expect(LookProblem(look, ["find3r.lock"])).toEqual([])
  expect(LookProblem({ ...look, color: 2 }, ["find3r.lock"])[0]).toContain("blank")
  expect(LookProblem({ ...look, share: 0.999 }, ["find3r.lock"])[0]).toContain("blank")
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

it("puts pictures of several sizes into one icon", () => {
  const icon = IconOf([
    { size: 16, body: Uint8Array.of(1, 2, 3) },
    { size: 256, body: Uint8Array.of(4, 5) }
  ])
  expect(Array.from(icon.slice(0, 6))).toEqual([0, 0, 1, 0, 2, 0])
  expect(Array.from(icon.slice(6, 22))).toEqual([16, 16, 0, 0, 1, 0, 32, 0, 3, 0, 0, 0, 38, 0, 0, 0])
  // 0 stands for 256.
  expect(Array.from(icon.slice(22, 38))).toEqual([0, 0, 0, 0, 1, 0, 32, 0, 2, 0, 0, 0, 41, 0, 0, 0])
  expect(Array.from(icon.slice(38))).toEqual([1, 2, 3, 4, 5])
})

it("has an icon that was made from today's drawing", () => {
  const drawing = readFileSync("deploy/icon.svg")
  expect(createHash("sha256").update(drawing).digest("hex"), "run bun cmd/icon.bun.ts on a Mac").toBe(IconSource)
  const icon = readFileSync("deploy/icon.ico")
  expect([icon.readUInt16LE(2), icon.readUInt16LE(4)]).toEqual([1, 7])
})
