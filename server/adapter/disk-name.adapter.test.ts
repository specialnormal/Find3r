import { expect, it } from "@effect/vitest"

import { HostName } from "@/shared/config/host.config"

import { CollideName, FitName, IsPlainName } from "./disk-name.adapter"

const { POSIX, WINDOWS } = HostName
const every = Object.values(HostName)

it("accepts only names that stay below their folder", () => {
  for (const host of every) {
    for (const name of ["a", "a/b c/ก.txt", "..a", "a..b", ".env"]) expect(IsPlainName(name, host), name).toBe(true)
    for (const name of ["", ".", "..", "../a", "/a", "a/", "a//b", "a/./b", "a/../../b", "a\0", "a/\0/b"]) {
      expect(IsPlainName(name, host), name).toBe(false)
    }
  }
})

/** What Windows cannot hold, or holds as something else, and the name it gets there. */
const misfit = [
  ["10:00:00.log", "10_00_00.log"],
  ["a\\b", "a_b"],
  ['<a>"b"|c?*', "_a__b__c__"],
  ["tab\there", "tab_here"],
  ["x.", "x_"],
  ["x. .", "x___"],
  ["...", "___"],
  ["space ", "space_"],
  ["CON", "_CON"],
  ["nul.txt", "_nul.txt"],
  ["Aux.tar.gz", "_Aux.tar.gz"],
  ["com1", "_com1"],
  ["LPT9.log", "_LPT9.log"],
  ["COM\u00b2", "_COM\u00b2"],
  ["CON .txt", "_CON .txt"],
  ["CONOUT$", "_CONOUT$"],
  ["CON.", "CON_"],
  ["NUL:", "NUL_"],
  ["2026/10:00/x./CON", "2026/10_00/x_/_CON"]
] as const
const fitting = ["CONSOLE", "COM0", "COM10", "a.con", "a b", ".env", "ก. ข", "a'b&c;d%e", "a/b/c.txt"]

it("changes what Windows cannot hold, and nothing else", () => {
  for (const [name, fitted] of misfit) {
    expect(FitName(name, WINDOWS), name).toBe(fitted)
    expect(IsPlainName(name, WINDOWS), name).toBe(false)
    expect(IsPlainName(fitted, WINDOWS), fitted).toBe(true)
    expect([FitName(name, POSIX), IsPlainName(name, POSIX)], name).toEqual([name, true])
  }
  for (const name of fitting) {
    expect([FitName(name, WINDOWS), IsPlainName(name, WINDOWS)], name).toEqual([name, true])
  }
})

it("changes a fitted name no further", () => {
  const letter = ["C", "O", "N", "n", "u", "l", "1", ".", " ", ":", "_", "$", "/", "\\", "\u0001", "ก"]
  for (let serial = 0; serial < 20_000; serial++) {
    let [name, rest] = ["", serial * 7_919]
    for (; rest > 0; rest = Math.floor(rest / letter.length)) name += letter[rest % letter.length]
    const fitted = FitName(name, WINDOWS)
    expect(FitName(fitted, WINDOWS)).toBe(fitted)
    expect(fitted.split("/")).toHaveLength(name.split("/").length)
  }
})

// Each pair was checked with stat() on APFS, macOS 27.
it("groups what APFS treats as one name", () => {
  const same = [
    ["A.txt", "a.txt"],
    ["\u00e9", "e\u0301"],
    ["stra\u00dfe", "STRASSE"],
    ["\u1e9e", "\u00df"],
    ["\u03c3", "\u03c2"],
    ["\ufb01", "fi"],
    ["\u212a", "k"]
  ]
  for (const pair of same) expect(CollideName(pair, POSIX)).toEqual([pair])
  expect(CollideName(["\u0131", "i", "x", "y"], POSIX)).toEqual([])
  expect(CollideName(["photo/a", "Photo/A", "b"], POSIX)).toEqual([["photo/a", "Photo/A"]])
})

// The disk suite asks a real NTFS about these.
it("groups what NTFS treats as one name, which has no Unicode forms and maps letter by letter", () => {
  for (const pair of [
    ["A.txt", "a.txt"],
    ["\u00c9", "\u00e9"],
    ["\u03a3", "\u03c3"],
    ["photo/a", "Photo/A"]
  ]) {
    expect(CollideName(pair, WINDOWS)).toEqual([pair])
  }
  for (const pair of [
    ["\u00e9", "e\u0301"],
    ["stra\u00dfe", "STRASSE"],
    ["\u03c3", "\u03c2"],
    ["\ufb01", "fi"],
    ["\u212a", "k"],
    ["\u0131", "I"]
  ]) {
    expect(CollideName(pair, WINDOWS), pair.join(" ")).toEqual([])
  }
})
