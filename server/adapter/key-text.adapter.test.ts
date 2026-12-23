import { expect, it } from "@effect/vitest"
import { Option, Redacted } from "effect"

import { DecodeKeyText, EncodeKeyText } from "./key-text.adapter"
import { SecretSize } from "./privacy.adapter"

const byte = Uint8Array.from({ length: 32 }, (_, index) => index + 200)
const read = (text: string) => Option.map(DecodeKeyText(text), Redacted.value)

it("reads base64 and hex, with the newline a file ends in", () => {
  const base64 = "yMnKy8zNzs/Q0dLT1NXW19jZ2tvc3d7f4OHi4+Tl5uc="
  const hex = "c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7"
  expect(EncodeKeyText(Redacted.make(byte))).toBe(base64)
  for (const text of [base64, `${base64}\n`, hex, ` ${hex.toUpperCase()}\r\n`]) {
    expect(read(text)).toEqual(Option.some(byte))
  }
})

it("refuses anything that is not exactly 32 bytes", () => {
  for (const text of ["", "\n", "hunter2", "AAAA", "ab".repeat(31), "ab".repeat(33), "!".repeat(44)]) {
    expect(read(text)).toEqual(Option.none())
  }
})

it("refuses a text over the limit, which may have been cut off there", () => {
  const key = "ab".repeat(32)
  expect(Option.isSome(read(key.padEnd(SecretSize)))).toBe(true)
  expect(read(key.padEnd(SecretSize + 1))).toEqual(Option.none())
  // The limit is in bytes, and this space has three.
  const wide = "\u3000"
  expect(Option.isSome(read(key + wide.repeat((SecretSize - key.length) / 3)))).toBe(true)
  expect(read(key + wide.repeat((SecretSize - key.length) / 3 + 1))).toEqual(Option.none())
})
