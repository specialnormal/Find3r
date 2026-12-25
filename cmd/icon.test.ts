import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

import {
  type Bitmap,
  CutOf,
  EdgeIconPath,
  IconDigest,
  IconPath,
  IconSize,
  IcoOf,
  PngFile,
  PngOf,
  ReadPng,
  RecordOf,
  WebIcon
} from "./icon"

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

/**
 * How much darker a partly transparent pixel is than the darkest of the opaque pixels closest to it, at worst.
 * `sips` keeps a colour times its alpha in whole numbers and so loses up to one, which is `255 / alpha` in the file. That
 * much nobody sees, and it does not count.
 */
const fringeOf = ({ height, pixel, width }: Bitmap) => {
  const view = Buffer.from(pixel.buffer, pixel.byteOffset, pixel.length)
  const alpha = (x: number, y: number) => view.readUInt8((y * width + x) * 4 + 3)
  const light = (x: number, y: number) => {
    const at = (y * width + x) * 4
    return (view.readUInt8(at) + view.readUInt8(at + 1) + view.readUInt8(at + 2)) / 3
  }
  const closest = (x: number, y: number) => {
    let [distance, darkest] = [Infinity, Infinity]
    for (let otherY = Math.max(0, y - 4); otherY < Math.min(height, y + 5); otherY++) {
      for (let otherX = Math.max(0, x - 4); otherX < Math.min(width, x + 5); otherX++) {
        const away = (otherX - x) ** 2 + (otherY - y) ** 2
        if (away > distance || alpha(otherX, otherY) < 255) continue
        darkest = away < distance ? light(otherX, otherY) : Math.min(darkest, light(otherX, otherY))
        distance = away
      }
    }
    return darkest
  }
  let worst = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const own = alpha(x, y)
      if (own === 0 || own === 255) continue
      worst = Math.max(worst, closest(x, y) - light(x, y) - 255 / own)
    }
  }
  return worst
}

/** The picture's own colours differ by less than this from one pixel to the next. Shadow in the edge made it 140. */
const FRINGE = 24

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

it.effect("cuts out the body, without the margin, and without the shadow in its corners and its edge", () =>
  Effect.gen(function* () {
    const cut = yield* CutOf(
      bitmap([
        [0, 0, 0, 0, 0, 0],
        [0, 20, 200, 90, 20, 0],
        [0, 60, 255, 255, 60, 0],
        [0, 255, 255, 255, 255, 0],
        [0, 190, 255, 255, 120, 0],
        [0, 129, 200, 255, 120, 0],
        [0, 200, 129, 255, 120, 0],
        [0, 90, 120, 120, 90, 0]
      ])
    )
    expect(alphaOf(cut)).toEqual([
      [0, 255, 255, 0, 0],
      [255, 255, 255, 255, 0],
      // From the most that a shadow has to opaque is from nothing to all of the body.
      [124, 255, 255, 0, 0],
      [2, 145, 255, 0, 0],
      [0, 2, 255, 0, 0]
    ])
    const at = (x: number, y: number) => [...cut.pixel.subarray((y * cut.width + x) * 4, (y * cut.width + x) * 4 + 4)]
    expect(at(1, 0)).toEqual([2, 2, 7, 255])
    expect(at(0, 0)).toEqual([0, 0, 0, 0])
    // The edge has the mean colour of the opaque pixels that it touches, and none of its own. Here (1,3) (2,3) (2,4).
    expect(at(0, 2)).toEqual([2, 3, 7, 124])
    // What touches no opaque pixel is not the edge of the body.
    expect(at(0, 4)).toEqual([0, 0, 0, 0])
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
    for (const { height, png, width } of icon) {
      const picture = yield* ReadPng(png)
      expect([picture.width, picture.height]).toEqual([width, height])
      expect(height).toBe(width)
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

it.effect("has no shadow left in the edge of any picture", () =>
  Effect.gen(function* () {
    // This pixel was in the round corner of the first cut: half shadow, half body.
    const wrong = { width: 2, height: 1, pixel: new Uint8Array([95, 75, 104, 142, 159, 133, 175, 255]) }
    expect(fringeOf(wrong)).toBeGreaterThan(50)
    const cut = yield* CutOf(yield* ReadPng(file(IconPath.SOURCE)))
    expect(fringeOf(cut)).toBeLessThan(FRINGE)
    for (const { png, width } of read(file(IconPath.WINDOWS))) {
      expect(fringeOf(yield* ReadPng(png)), `${width}`).toBeLessThan(FRINGE)
    }
    for (const { path } of WebIcon) expect(fringeOf(yield* ReadPng(file(path))), path).toBeLessThan(FRINGE)
  })
)

it("has the source and every file as the last drawing left them", () => {
  const path = [IconPath.SOURCE, IconPath.WINDOWS, ...WebIcon.map((one) => one.path), ...Object.values(EdgeIconPath)]
  expect(Object.keys(IconDigest)).toEqual(path)
  const digest = path.map((one) => [one, createHash("sha256").update(file(one)).digest("hex")])
  expect(Object.fromEntries(digest), "draw them again on a Mac: bun run icon").toEqual(IconDigest)
})

it.effect("records a digest in its own line, and refuses a path that has none", () =>
  Effect.gen(function* () {
    const [old, next] = ["0".repeat(64), "f".repeat(64)]
    const code = `{\n  "a.png": "${old}",\n  "b.png": "${old}"\n}`
    expect(yield* RecordOf(code, "b.png", next)).toBe(`{\n  "a.png": "${old}",\n  "b.png": "${next}"\n}`)
    expect((yield* Effect.flip(RecordOf(code, "c.png", next))).message).toContain("c.png")
    expect(yield* RecordOf(`${file("cmd/icon.ts")}`, IconPath.WINDOWS, next)).toContain(next)
  })
)
