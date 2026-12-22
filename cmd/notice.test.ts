import { expect, it } from "vitest"

import { CrateOf, FolderOf, LicenseProblem, NoticeOf, TextOf } from "./notice"

const mit =
  "Copyright (c) Ann\n\nPermission is hereby granted, free of charge, to any\nperson obtaining a copy of this software"
const apache = "Apache License\n   Version 2.0, January 2004\n   http://www.apache.org/licenses/"
const gpl = "GNU GENERAL PUBLIC LICENSE\n Version 3"
const mpl = "Mozilla Public License Version 2.0\n=====\n"
const unicode = "UNICODE LICENSE V3\n\nCOPYRIGHT AND PERMISSION NOTICE"
const pack = (license: string, ...text: ReadonlyArray<string>) => ({
  name: "some-crate",
  version: "1.0.0",
  license,
  text
})

it("accepts an allowed licence whose text is there", () => {
  expect(LicenseProblem(pack("MIT", mit))).toBeUndefined()
  expect(LicenseProblem(pack("Apache-2.0", apache))).toBeUndefined()
})

it("needs only one side of a choice, and both sides of a sum", () => {
  expect(LicenseProblem(pack("MIT OR Apache-2.0", apache))).toBeUndefined()
  expect(LicenseProblem(pack("MIT/Apache-2.0", mit))).toBeUndefined()
  expect(LicenseProblem(pack("MIT / Apache-2.0", mit))).toBeUndefined()
  expect(LicenseProblem(pack("GPL-3.0 OR MIT", gpl, mit))).toBeUndefined()
  expect(LicenseProblem(pack("(MIT OR Apache-2.0) AND Unicode-3.0", mit, unicode))).toBeUndefined()
  expect(LicenseProblem(pack("(MIT OR Apache-2.0) AND Unicode-3.0", mit))).toContain("no text")
  expect(LicenseProblem(pack("MIT AND GPL-3.0", mit, gpl))).toContain("not allowed")
  // AND binds tighter than OR.
  expect(LicenseProblem(pack("MIT OR Apache-2.0 AND GPL-3.0", mit))).toBeUndefined()
})

it("refuses a licence without its text, or with another one", () => {
  expect(LicenseProblem(pack("MIT"))).toBe("some-crate 1.0.0 has no text for MIT.")
  expect(LicenseProblem(pack("MIT", "See the website."))).toContain("no text")
  expect(LicenseProblem(pack("MIT OR Apache-2.0", gpl))).toContain("no text")
})

it("reads a text that is written as a code comment", () => {
  expect(LicenseProblem(pack("MIT", mit.replace(/^/gm, "// ")))).toBeUndefined()
})

it("refuses what is not on the list, a missing licence and one it cannot read", () => {
  expect(LicenseProblem(pack("GPL-3.0", gpl))).toBe("some-crate 1.0.0 is under GPL-3.0, which is not allowed.")
  expect(LicenseProblem(pack("", mit))).toContain("not allowed")
  expect(LicenseProblem(pack("MIT OR", mit))).toContain("not allowed")
  expect(LicenseProblem(pack("(MIT", mit))).toContain("not allowed")
  // An exception changes the licence, so it needs a decision of its own.
  expect(LicenseProblem(pack("Apache-2.0 WITH LLVM-exception", apache))).toContain("not allowed")
  expect(LicenseProblem(pack("Apache-2.0 WITH LLVM-exception OR MIT", mit))).toBeUndefined()
})

it("allows MPL-2.0 for option-ext only", () => {
  expect(LicenseProblem(pack("MPL-2.0", mpl))).toContain("not allowed")
  expect(LicenseProblem({ ...pack("MPL-2.0", mpl), name: "option-ext" })).toBeUndefined()
})

it("tells the short licences apart", () => {
  const isc =
    "Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice"
  const zero =
    "Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted.\n"
  expect(LicenseProblem(pack("ISC", isc))).toBeUndefined()
  expect(LicenseProblem(pack("0BSD", isc))).toContain("no text")
  expect(LicenseProblem(pack("0BSD", zero))).toBeUndefined()
})

it("names every package and prints a shared text once", () => {
  const other = { ...pack("MIT", mit.replaceAll("\n", "\r\n")), name: "another" }
  const text = NoticeOf("Find3r", [pack("MIT OR Apache-2.0", mit, apache), other])
  expect(text.indexOf("another 1.0.0  MIT\n")).toBeLessThan(text.indexOf("some-crate 1.0.0  MIT OR Apache-2.0\n"))
  expect(text.split("Copyright (c) Ann").length).toBe(2)
  expect(text).toContain("another 1.0.0, some-crate 1.0.0\n")
  expect(text).toContain("Version 2.0, January 2004")
})

it("reads the linked crates from cargo's list, each once", () => {
  const list =
    "find3r-gpui v0.0.0 (/some/folder)|MIT\nadler2 v2.0.1|0BSD OR MIT\nadler2 v2.0.1|0BSD OR MIT (*)\nring v0.17.14|\n"
  expect(CrateOf(list)).toEqual([
    { name: "adler2", version: "2.0.1", license: "0BSD OR MIT" },
    { name: "ring", version: "0.17.14", license: "" }
  ])
})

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
