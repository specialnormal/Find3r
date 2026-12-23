import { Schema } from "effect"
import { describe, expect, it } from "vitest"

import {
  CanonicalKey,
  CompareKey,
  DisplayKey,
  DisplayName,
  EncodeKey,
  EntryName,
  FolderPrefix,
  IsAddressable,
  ObjectKey,
  ParentPrefix
} from "./key.dto"

describe("ObjectKey", () => {
  const accepts = Schema.is(ObjectKey)

  it("accepts one spelling of each key", () => {
    expect(accepts("photo/a%20b%2Bc.jpg")).toBe(true)
    expect(accepts("%E0%B8%81")).toBe(true)
    expect(accepts("raw%FFbyte")).toBe(true)
    expect(accepts("a//b")).toBe(true)
    // Lowercase hex, needless encoding and raw characters would give one object two identities.
    expect(accepts("%e0%b8%81")).toBe(false)
    expect(accepts("%41")).toBe(false)
    expect(accepts("a b")).toBe(false)
    expect(accepts("ก")).toBe(false)
    expect(accepts("100%")).toBe(false)
    expect(accepts("")).toBe(false)
  })

  it("limits the key to 1,024 bytes, not characters", () => {
    expect(accepts("a".repeat(1_024))).toBe(true)
    expect(accepts("a".repeat(1_025))).toBe(false)
    expect(accepts("%FF".repeat(1_024))).toBe(true)
  })
})

it("requires a folder prefix to be the root or end with a slash", () => {
  const accepts = Schema.is(FolderPrefix)
  expect(["", "a/", "a/b/"].every(accepts)).toBe(true)
  expect(accepts("a/b")).toBe(false)
})

it("rejects names that are not one path segment", () => {
  const accepts = Schema.is(EntryName)
  expect(["รายงาน 2026.pdf", "...", "a+b"].every(accepts)).toBe(true)
  expect(["", ".", "..", "a/b", "a\0", "\uD800"].some(accepts)).toBe(false)
})

it("encodes readable text and restores it for display", () => {
  expect(EncodeKey("a b+c/(1)*'!.txt")).toBe("a%20b%2Bc/%281%29%2A%27%21.txt")
  expect(DisplayKey("%E0%B8%81/%F0%9F%98%80")).toBe("ก/😀")
  expect(DisplayKey("%FF")).toBe("\uFFFD")
  expect(DisplayKey("%EF%BB%BFa")).toBe("\uFEFFa")
})

it("canonicalizes the spellings providers use", () => {
  expect(CanonicalKey("a+b%2bc")).toBe("a%20b%2Bc")
  expect(CanonicalKey("%7e%2F(1)")).toBe("~/%281%29")
  expect(CanonicalKey("😀%ff")).toBe("%F0%9F%98%80%FF")
})

it("derives names and parents from the wire form", () => {
  expect(DisplayName("a/b%20c/")).toBe("b c")
  expect(DisplayName("a/b.txt")).toBe("b.txt")
  expect(ParentPrefix("a/b/")).toBe("a/")
  expect(ParentPrefix("a/b.txt")).toBe("a/")
  expect(ParentPrefix("b.txt")).toBe("")
})

it("marks dot segments unaddressable", () => {
  expect(IsAddressable("a/.hidden/...")).toBe(true)
  expect(IsAddressable("a/../b")).toBe(false)
  expect(IsAddressable("./a")).toBe(false)
})

it("compares by bytes like S3", () => {
  // As strings "%" sorts before "a"; as bytes 0xFF sorts after it.
  expect(["%FF", "a", "B", "a/b", "%20"].sort(CompareKey)).toEqual(["%20", "B", "a", "a/b", "%FF"])
  expect(CompareKey("a", "a")).toBe(0)
})
