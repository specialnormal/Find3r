import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { type Bitmap, CutOf, IconSize, IconSource, IcoOf, PngFile, PngOf, ReadPng, WebIcon } from "./icon"

const file = (path: string) => readFileSync(join(import.meta.dirname, "..", path))

/** Width, height and the picture itself of every entry, read as the format is documented. */
const read = (icon: Uint8Array) => {
  const view = new DataView(icon.buffer, icon.byteOffset, icon.length)
  expect([view.getUint16(0, true), view.getUint16(2, true)]).toEqual([0, 1])
  return Array.from({ length: view.getUint16(4, true) }, (_, at) => {
    const entry = 6 + 16 * at
    const [length, offset] = [view.getUint32(entry + 8, true), view.getUint32(entry + 12, true)]
    const png = icon.subarray(offset, offset + length)
    return { width: view.getUint8(entry) || 256, height: view.getUint8(entry + 1) || 256, png }
  })
}

/** A picture from rows of alpha values. The other three values tell where a pixel came from. */
const bitmap = (alpha: ReadonlyArray<ReadonlyArray<number>>): Bitmap => ({
  width: alpha[0]?.length ?? 0,
  height: alpha.length,
  pixel: new Uint8Array(alpha.flatMap((row, y) => row.flatMap((value, x) => [x, y, 7, value])))
})
const alphaOf = ({ height, pixel, width }: Bitmap) =>
  Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) => pixel[(y * width + x) * 4 + 3]))

it("finds each picture again where the file says it is", () => {
  const [small, large] = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]
  const icon = IcoOf([
    { size: 16, png: small },
    { size: 256, png: large }
  ])
  expect(read(icon)).toEqual([
    { width: 16, height: 16, png: small },
    { width: 256, height: 256, png: large }
  ])
})

it.effect("reads the pixels that it wrote, and refuses what it cannot read", () =>
  Effect.gen(function* () {
    const picture = bitmap([
      [0, 90, 255],
      [255, 128, 1]
    ])
    expect(yield* ReadPng(PngOf(picture))).toEqual(picture)
    const png = PngOf(picture)
    // The byte after the size says how many bits a value has, and the next one which values there are.
    for (const [at, value] of [
      [1, 0],
      [24, 16],
      [25, 2],
      [28, 1]
    ] as const) {
      const other = png.slice()
      other[at] = value
      expect((yield* Effect.flip(ReadPng(other))).message, `byte ${at}`).toContain("PNG")
    }
    expect((yield* Effect.flip(ReadPng(png.slice(0, 45)))).message).toContain("PNG")
  })
)

it.effect("reads every way in which a PNG stores a row", () =>
  Effect.gen(function* () {
    // Each row is told as a difference to what is left of it and above it, by another rule. All mean the same pixels.
    const line = [
      [0, 10, 20, 30, 40, 11, 22, 33, 44],
      [1, 10, 20, 30, 40, 1, 2, 3, 4],
      [2, 0, 0, 0, 0, 0, 0, 0, 0],
      [3, 5, 10, 15, 20, 1, 1, 2, 2],
      [4, 0, 0, 0, 0, 0, 0, 0, 0]
    ]
    const { pixel } = yield* ReadPng(PngFile(2, 5, new Uint8Array(line.flat())))
    for (let row = 0; row < 5; row++) {
      expect([...pixel.subarray(row * 8, row * 8 + 8)], `rule ${row}`).toEqual([10, 20, 30, 40, 11, 22, 33, 44])
    }
    const wrong = PngFile(2, 1, new Uint8Array([5, 0, 0, 0, 0, 0, 0, 0, 0]))
    expect((yield* Effect.flip(ReadPng(wrong))).message).toContain("PNG")
  })
)

it.effect("cuts out the body, without the margin, and without the shadow in its corners", () =>
  Effect.gen(function* () {
    const cut = yield* CutOf(
      bitmap([
        [0, 0, 0, 0, 0, 0],
        [0, 20, 200, 90, 20, 0],
        [0, 60, 255, 255, 60, 0],
        [0, 255, 255, 255, 255, 0],
        [0, 190, 255, 255, 120, 0],
        [0, 120, 255, 255, 120, 0],
        [0, 90, 120, 120, 90, 0]
      ])
    )
    expect(alphaOf(cut)).toEqual([
      [0, 255, 255, 0],
      [255, 255, 255, 255],
      // What is more than half there is the soft edge of the body, and stays.
      [190, 255, 255, 0],
      [0, 255, 255, 0]
    ])
    expect([...cut.pixel.subarray(4, 8)]).toEqual([2, 2, 7, 255])
    expect([...cut.pixel.subarray(0, 4)]).toEqual([0, 0, 0, 0])
  })
)

it.effect("adds empty rows or columns to a body that is not square", () =>
  Effect.gen(function* () {
    const wide = yield* CutOf(bitmap([[255, 255, 255]]))
    expect(alphaOf(wide)).toEqual([
      [0, 0, 0],
      [255, 255, 255],
      [0, 0, 0]
    ])
    const tall = yield* CutOf(
      bitmap([
        [0, 255],
        [0, 255],
        [0, 255],
        [0, 0]
      ])
    )
    expect(alphaOf(tall)).toEqual([
      [0, 255, 0],
      [0, 255, 0],
      [0, 255, 0]
    ])
    expect((yield* Effect.flip(CutOf(bitmap([[0, 120]])))).message).toContain("body")
  })
)

it.effect("has made the icon of the Windows app in every size, filled to its edges and round at its corners", () =>
  Effect.gen(function* () {
    const icon = read(file("deploy/icon.ico"))
    expect(icon.map(({ width }) => width)).toEqual([...IconSize])
    for (const { png, width } of icon) {
      const picture = yield* ReadPng(png)
      expect([picture.width, picture.height]).toEqual([width, width])
      const alpha = alphaOf(picture)
      const [last, middle] = [width - 1, width / 2]
      const edge = [alpha[0]?.[middle], alpha[last]?.[middle], alpha[middle]?.[0], alpha[middle]?.[last]]
      for (const one of edge) expect(one, `${width}`).toBeGreaterThan(240)
      const corner = [alpha[0]?.[0], alpha[0]?.[last], alpha[last]?.[0], alpha[last]?.[last]]
      for (const one of corner) expect(one, `${width}`).toBeLessThan(16)
    }
  })
)

it.effect("has the same picture for the browser, and the page and its build name every size", () =>
  Effect.gen(function* () {
    const [page, build] = [`${file("app/web/index.html")}`, `${file("cmd/build-web.bun.ts")}`]
    const windows = read(file("deploy/icon.ico"))
    for (const { path, size } of WebIcon) {
      const png = file(path)
      const { height, width } = yield* ReadPng(png)
      expect([width, height]).toEqual([size, size])
      expect(page).toContain(
        `<link rel="icon" href="/${path.split("/").at(-1)}" type="image/png" sizes="${size}x${size}" />`
      )
      expect(build).toContain(`"${path}"`)
      const same = windows.find((one) => one.width === size)
      if (same) expect(Buffer.compare(png, same.png), path).toBe(0)
    }
    // iOS turns what is transparent black, so it needs a picture of its own.
    expect(page).not.toContain("apple-touch-icon")
  })
)

it("was drawn from today's icon.png", () => {
  const digest = createHash("sha256").update(file("deploy/icon.png")).digest("hex")
  expect(digest, "draw it again on a Mac: bun run icon").toBe(IconSource)
})
