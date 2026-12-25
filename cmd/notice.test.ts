import { readFileSync } from "node:fs"

import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { Digest } from "effect/crypto"

import { BunProblem, CrateOf, FolderOf, HeadOf, IsOwnText, LicenseIn, LicenseProblem, NoticeOf, TextOf } from "./notice"

const crateText = (name: string) => readFileSync(`deploy/notice/crate/${name}`, "utf8")
const mit = crateText("lyon.txt")
const apache = crateText("stacksafe.txt")
const zero = crateText("cc0.txt")
const gpl = "GNU GENERAL PUBLIC LICENSE\n Version 3"
const isc = `Copyright (c) 2020, Ann Example

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.`
const pack = (license: string, ...text: ReadonlyArray<string>) => ({
  name: "some-crate",
  version: "1.0.0",
  license,
  text,
  other: []
})
const problem = (...argument: Parameters<typeof pack>) => LicenseProblem(pack(...argument))
const test = (name: string, body: () => Effect.Effect<void, unknown, Digest.Digest>) =>
  it.effect(name, () => Effect.provide(body(), Digest.layerWebCrypto))

test("accepts an allowed licence whose text is there", () =>
  Effect.gen(function* () {
    expect(yield* problem("MIT", mit)).toBeUndefined()
    expect(yield* problem("Apache-2.0", apache)).toBeUndefined()
    expect(yield* problem("CC0-1.0", zero)).toBeUndefined()
  }))

test("needs only one side of a choice, and both sides of a sum", () =>
  Effect.gen(function* () {
    expect(yield* problem("MIT OR Apache-2.0", apache)).toBeUndefined()
    expect(yield* problem("MIT/Apache-2.0", mit)).toBeUndefined()
    expect(yield* problem("MIT / Apache-2.0", mit)).toBeUndefined()
    expect(yield* problem("GPL-3.0 OR MIT", gpl, mit)).toBeUndefined()
    expect(yield* problem("(MIT OR Apache-2.0) AND CC0-1.0", mit, zero)).toBeUndefined()
    expect(yield* problem("(MIT OR Apache-2.0) AND CC0-1.0", mit)).toContain("no complete text")
    expect(yield* problem("MIT AND GPL-3.0", mit, gpl)).toContain("not allowed")
    // AND binds tighter than OR.
    expect(yield* problem("MIT OR Apache-2.0 AND GPL-3.0", mit)).toBeUndefined()
  }))

test("refuses a licence without its text, or with another one", () =>
  Effect.gen(function* () {
    expect(yield* problem("MIT")).toBe("some-crate 1.0.0 has no complete text of its own for MIT.")
    expect(yield* problem("MIT", "See the website.")).toContain("no complete text")
    expect(yield* problem("MIT OR Apache-2.0", gpl)).toContain("no complete text")
  }))

test("refuses a text that stops early, lacks a part or says something else", () =>
  Effect.gen(function* () {
    const middle = Math.floor(mit.length / 2)
    for (const text of [
      mit.slice(0, middle),
      `${mit.slice(0, middle)}${mit.slice(middle + 60)}`,
      mit.replace("without restriction", "with restriction"),
      // The rest of another copy does not make the first one whole.
      `${mit.slice(0, middle)}\n\n${mit}`
    ]) {
      expect(yield* problem("MIT", text)).toContain("no complete text")
    }
    expect(yield* problem("Apache-2.0", apache.slice(0, 5_000))).toContain("no complete text")
  }))

test("refuses a text that names no holder before it", () =>
  Effect.gen(function* () {
    const permission = mit.slice(mit.indexOf("Permission is hereby"))
    for (const head of [
      "",
      "MIT License",
      "Copyright (c) 2020",
      "Copyright (c) 2020\n\nMIT License",
      "Copyright (c) <year> <copyright holders>",
      "Copyright (c) [year] [fullname]"
    ]) {
      expect(yield* problem("MIT", `${head}\n\n${permission}`)).toContain("no complete text")
    }
    expect(yield* problem("MIT", `${permission}\n\nCopyright (c) 2020 Ann`)).toContain("no complete text")
    for (const head of ["Copyright 2020 Ann", "Copyright (c) 2019-2020, Ann", "Copyright © Ann\nAll rights reserved"]) {
      expect(yield* problem("MIT", `${head}\n\n${permission}`)).toBeUndefined()
    }
    // These texts have no such line, not even in the original.
    expect(yield* problem("Apache-2.0 OR MIT", permission, apache)).toBeUndefined()
  }))

test("does not take the notices of copied code for the package's own licence", () =>
  Effect.gen(function* () {
    const effect = (name: string) => readFileSync(`node_modules/effect/${name}`, "utf8")
    const [own, third] = [effect("LICENSE"), effect("THIRD_PARTY_NOTICES.md")]
    expect(yield* LicenseProblem({ ...pack("MIT"), other: [third, mit] })).toContain("no complete text")
    expect(yield* LicenseProblem({ ...pack("MIT", own), other: [third] })).toBeUndefined()

    const name = ["LICENSE", "LICENSE-MIT", "license.md", "UNLICENSE", "COPYING", "Copyright.txt"]
    expect(name.filter((one) => !IsOwnText(one))).toEqual([])
    const copied = ["THIRD_PARTY_NOTICES.md", "NOTICE", "LICENSE-THIRD-PARTY", "vendor/a/LICENSE", "src/COPYING"]
    expect(copied.filter(IsOwnText)).toEqual([])
  }))

test("reads a text whatever its line breaks, comment signs and quotes", () =>
  Effect.gen(function* () {
    expect(yield* problem("MIT", mit.replace(/^/gm, "// "))).toBeUndefined()
    expect(yield* problem("MIT", mit.replaceAll("\n", "\r\n").replaceAll('"', "“"))).toBeUndefined()
  }))

test("refuses what is not on the list, a missing licence and one it cannot read", () =>
  Effect.gen(function* () {
    expect(yield* problem("GPL-3.0", gpl)).toBe("some-crate 1.0.0 is under GPL-3.0, which is not allowed.")
    expect(yield* problem("", mit)).toContain("not allowed")
    expect(yield* problem("toString", mit)).toContain("not allowed")
    expect(yield* problem("MIT OR", mit)).toContain("not allowed")
    expect(yield* problem("(MIT", mit)).toContain("not allowed")
    // An exception changes the licence, so it needs a decision of its own.
    expect(yield* problem("Apache-2.0 WITH LLVM-exception", apache)).toContain("not allowed")
    expect(yield* problem("Apache-2.0 WITH LLVM-exception OR MIT", mit)).toBeUndefined()
  }))

test("allows MPL-2.0 for option-ext only", () =>
  Effect.gen(function* () {
    expect(yield* problem("MPL-2.0", mit)).toContain("not allowed")
    expect(yield* LicenseProblem({ ...pack("MPL-2.0", mit), name: "option-ext" })).toContain("no complete text")
  }))

test("tells the short licences apart", () =>
  Effect.gen(function* () {
    const free = isc.replace(/, provided[^.]*\./, ".")
    expect(yield* problem("ISC", isc)).toBeUndefined()
    expect(yield* problem("0BSD", isc)).toContain("no complete text")
    expect(yield* problem("0BSD", free)).toBeUndefined()
    expect(yield* problem("ISC", free)).toContain("no complete text")
  }))

test("takes only the reviewed notices of the Bun that builds", () =>
  Effect.gen(function* () {
    const text = readFileSync("deploy/notice/bun-1.5.0.txt", "utf8")
    expect(yield* BunProblem("1.5.0", text)).toBeUndefined()
    expect(yield* BunProblem("1.5.0", "")).toContain("not the ones")
    expect(yield* BunProblem("1.5.0", text.slice(0, -100))).toContain("not the ones")
    expect(yield* BunProblem("1.5.1", text)).toContain("not for 1.5.1")
    const own = text.slice(text.indexOf("BUN'S OWN LICENCE\n"), text.indexOf("BUN'S OWN LICENCE DOCUMENT"))
    expect(own).toMatch(/Copyright \(c\).*Bun/)
    expect([...(yield* LicenseIn([own]))]).toEqual(["MIT"])
  }))

it("names every package and prints a shared text once", () => {
  const other = { ...pack("MIT", mit.replaceAll("\n", "\r\n")), name: "another" }
  const text = NoticeOf("Find3r", [{ ...pack("MIT OR Apache-2.0", mit, apache), other: ["Copied from Bob"] }, other])
  expect(text.indexOf("another 1.0.0  MIT\n")).toBeLessThan(text.indexOf("some-crate 1.0.0  MIT OR Apache-2.0\n"))
  expect(text.split("Copyright (c) 2013 Nicolas Silva").length).toBe(2)
  expect(text).toContain("another 1.0.0, some-crate 1.0.0\n")
  expect(text).toContain("Version 2.0, January 2004")
  expect(text).toContain("Copied from Bob")
})

it("reads the linked crates from cargo's list, each once", () => {
  const list =
    "find3r-gpui v0.0.0 (/some/folder)|MIT\nadler2 v2.0.1|0BSD OR MIT\nadler2 v2.0.1|0BSD OR MIT (*)\nring v0.17.14|\n"
  expect(CrateOf(list)).toEqual([
    { name: "adler2", version: "2.0.1", license: "0BSD OR MIT" },
    { name: "ring", version: "0.17.14", license: "" }
  ])
})

it("knows Find3r's own crate by its folder on Windows too", () => {
  for (const folder of ["C:\\a b\\gpui", "D:/a/gpui", "\\\\server\\share\\gpui"]) {
    expect(CrateOf(`find3r-gpui v0.0.0 (${folder})|MIT\r\nadler2 v2.0.1|0BSD\r\n`), folder).toEqual([
      { name: "adler2", version: "2.0.1", license: "0BSD" }
    ])
  }
})

it("names a patched crate, because others wrote it", () => {
  const list = "xattr v0.2.3 (/w/app/desktop/gpui/patch/xattr)|MIT/Apache-2.0\nxattr v0.2.4 (D:\\a\\patch\\xattr)|MIT\n"
  expect(CrateOf(list)).toEqual([
    { name: "xattr", version: "0.2.3", license: "MIT/Apache-2.0" },
    { name: "xattr", version: "0.2.4", license: "MIT" }
  ])
})

it("takes a licence from the first comment of a source file, or the whole of a text", () => {
  expect(HeadOf("/*\r\n** The author\r\n**\r\n** disclaims\r\n*/\r\n#define A /* b */")).toBe("The author\n\ndisclaims")
  expect(HeadOf("MIT License\n\nCopyright\n")).toBe("MIT License\n\nCopyright")
})

test("holds a complete text for the crates that only Linux links", () =>
  Effect.gen(function* () {
    for (const name of ["endi.txt", "wayland.txt", "xim.txt", "zvariant.txt"]) {
      expect(yield* problem("MIT", crateText(name)), name).toBeUndefined()
    }
  }))

it("finds the package folder of a bundled file on Windows", () => {
  const input = ["app\\api\\main.ts", "node_modules\\effect\\dist\\a.js", "..\\node_modules\\@b\\c\\index.js"]
  expect(FolderOf(input)).toEqual(["node_modules\\effect", "..\\node_modules\\@b\\c"])
})

test("holds a complete text for the crates that only Windows links and that bring none", () =>
  Effect.gen(function* () {
    expect(yield* problem("MIT OR Apache-2.0", crateText("gpu-alloc.txt"))).toBeUndefined()
    expect(yield* problem("Apache-2.0", crateText("spirv.txt"))).toBeUndefined()
  }))

it("finds the package folder of a bundled file, also below another package", () => {
  const input = ["app/api/main.ts", "node_modules/effect/dist/a.js", "node_modules/effect/dist/b.js"]
  expect(FolderOf([...input, "/src/node_modules/a/node_modules/@b/c/index.js"])).toEqual([
    "node_modules/effect",
    "/src/node_modules/a/node_modules/@b/c"
  ])
})

it("turns Rust's notices page into text", () => {
  const page =
    "<html><head><title>T</title></head><h1>Std</h1>\n\n\n   \n<p>By <a href='x'>Ann</a> &#60;a@b.c&#62;</p><pre>\n  &quot;AS&#x20;IS&quot; &amp;lt; it&#39;s &copy;</pre>"
  expect(TextOf(page)).toBe('Std\n\nBy Ann <a@b.c>\n  "AS IS" &lt; it\'s ©')
})
