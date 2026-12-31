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
  EncodedObjectKey,
  CanonicalObjectKey,
  IsAddressable,
  IsObjectKey,
  ObjectKey,
  ParentPrefix,
  ParseObjectKey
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

  it("checks a canonical key without constructing a brand", () => {
    expect(IsObjectKey("a%20b/%FF")).toBe(true)
    expect(IsObjectKey("")).toBe(false)
    expect(IsObjectKey("a b")).toBe(false)
    expect(IsObjectKey(1)).toBe(false)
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

it("keeps the plain fast path identical to canonical encoding and validation", () => {
  const plain = "folder/sub/file-00042.txt"
  expect(CanonicalKey(plain)).toBe(plain)
  expect(EncodeKey(plain)).toBe(plain)
  expect(CanonicalObjectKey(plain)).toBe(plain)
  expect(EncodedObjectKey(plain)).toBe(plain)

  expect(CanonicalObjectKey("a+b%2bc")).toBe("a%20b%2Bc")
  expect(EncodedObjectKey("a+b")).toBe("a%2Bb")
  expect(CanonicalObjectKey("a b")).toBe("a%20b")
  expect(CanonicalObjectKey("%41")).toBe("A")
  expect(CanonicalKey("%2f%7e")).toBe("/~")
  expect(CanonicalKey("100%")).toBe("100%25")
  expect(CanonicalKey("%ZZ")).toBe("%25ZZ")
  expect(CanonicalKey("raw%FF")).toBe("raw%FF")
  expect(CanonicalKey("😀")).toBe("%F0%9F%98%80")
  expect(EncodedObjectKey("😀")).toBe("%F0%9F%98%80")
  expect(CanonicalObjectKey("%FF%20x")).toBe("%FF%20x")
  expect(CanonicalObjectKey("😀%ff")).toBe("%F0%9F%98%80%FF")
  expect(EncodedObjectKey("raw%FF")).toBe("raw%25FF")
})

it("validates canonical keys in one pass with the 1,024-byte limit", () => {
  expect(ParseObjectKey("a%20b/%FF")).toBe("a%20b/%FF")
  expect(ParseObjectKey("")).toBeUndefined()
  expect(ParseObjectKey("a b")).toBeUndefined()
  expect(ParseObjectKey("%e0%b8%81")).toBeUndefined()
  expect(ParseObjectKey("%41")).toBeUndefined()
  expect(ParseObjectKey("%2F")).toBeUndefined()
  expect(ParseObjectKey("100%")).toBeUndefined()
  expect(ParseObjectKey("ก")).toBeUndefined()
  expect(ParseObjectKey("a".repeat(1_024))).toBe("a".repeat(1_024))
  expect(ParseObjectKey("a".repeat(1_025))).toBeUndefined()
  expect(ParseObjectKey("%FF".repeat(1_024))).toBe("%FF".repeat(1_024))
  expect(ParseObjectKey("%FF".repeat(1_025))).toBeUndefined()
  expect(CanonicalObjectKey("%FF".repeat(1_025))).toBeUndefined()
  expect(EncodedObjectKey("a".repeat(1_025))).toBeUndefined()
  expect(() => ObjectKey.make("%41")).toThrow()
  expect(() => ObjectKey.make("a".repeat(1_025))).toThrow()
})

it("checks a thousand plain keys through the fast path", () => {
  const keys = Array.from({ length: 1_000 }, (_, index) => `folder/sub/file-${String(index).padStart(5, "0")}.txt`)
  expect(keys.every((key) => CanonicalKey(key) === key)).toBe(true)
  expect(keys.every((key) => EncodeKey(key) === key)).toBe(true)
  expect(keys.every((key) => ParseObjectKey(key) === key)).toBe(true)
  expect(keys.every((key) => ObjectKey.make(key) === key)).toBe(true)
  expect(keys.every((key) => Schema.is(ObjectKey)(key))).toBe(true)
})
