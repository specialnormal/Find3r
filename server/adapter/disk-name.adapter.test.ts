import { expect, it } from "@effect/vitest"

import { CollideName, IsPlainName } from "./disk-name.adapter"

it("accepts only names that stay below their folder", () => {
  expect(["a", "a/b c/ก.txt", "..a", "a..", "...", "a\\b"].every(IsPlainName)).toBe(true)
  expect(["", ".", "..", "../a", "/a", "a/", "a//b", "a/./b", "a/../../b", "a\0", "a/\0/b"].some(IsPlainName)).toBe(
    false
  )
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
  for (const pair of same) expect(CollideName(pair)).toEqual([pair])
  expect(CollideName(["\u0131", "i", "x", "y"])).toEqual([])
  expect(CollideName(["photo/a", "Photo/A", "b"])).toEqual([["photo/a", "Photo/A"]])
})
