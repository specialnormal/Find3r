import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { expect, it } from "@effect/vitest"

import { IconSize, IconSource, IcoOf } from "./icon"

/** Width, height and the picture itself of every entry, read as the format is documented. */
const read = (file: Uint8Array) => {
  const view = new DataView(file.buffer, file.byteOffset, file.length)
  expect([view.getUint16(0, true), view.getUint16(2, true)]).toEqual([0, 1])
  return Array.from({ length: view.getUint16(4, true) }, (_, at) => {
    const entry = 6 + 16 * at
    const [length, offset] = [view.getUint32(entry + 8, true), view.getUint32(entry + 12, true)]
    const png = file.subarray(offset, offset + length)
    return { width: view.getUint8(entry) || 256, height: view.getUint8(entry + 1) || 256, png }
  })
}

it("finds each picture again where the file says it is", () => {
  const [small, large] = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]
  const file = IcoOf([
    { size: 16, png: small },
    { size: 256, png: large }
  ])
  expect(read(file)).toEqual([
    { width: 16, height: 16, png: small },
    { width: 256, height: 256, png: large }
  ])
})

it("has made the icon of the Windows app in every size, each a PNG of that size", () => {
  const icon = read(readFileSync(join(import.meta.dirname, "../deploy/icon.ico")))
  expect(icon.map(({ width }) => width)).toEqual([...IconSize])
  for (const { height, png, width } of icon) {
    const view = new DataView(png.buffer, png.byteOffset, png.length)
    expect([...png.subarray(1, 4)]).toEqual([..."PNG"].map((letter) => letter.charCodeAt(0)))
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([width, height])
  }
})

it("was drawn from today's icon.svg", () => {
  const drawing = readFileSync(join(import.meta.dirname, "../deploy/icon.svg"))
  expect(createHash("sha256").update(drawing).digest("hex"), "draw it again on a Mac: bun run icon").toBe(IconSource)
})
