import { crc32, deflateSync, inflateSync } from "node:zlib"

import { Effect, Schema } from "effect"

export class IconError extends Schema.TaggedError<IconError>()("IconError", { message: Schema.String }) {}

/** The sizes Windows asks for between a title bar and a large tile. */
export const IconSize = [16, 20, 24, 32, 40, 48, 64, 128, 256] as const

/**
 * What a browser shows: in a tab, and larger in bookmarks. No `apple-touch-icon`, because iOS paints black what is
 * transparent. That one needs a full square.
 */
export const WebIcon = [
  { path: "app/web/icon-32.png", size: 32 },
  { path: "app/web/icon-96.png", size: 96 }
] as const

/** The picture that everything is drawn from, and the icon of the Windows app. */
export const IconPath = { SOURCE: "deploy/icon.png", WINDOWS: "deploy/icon.ico" } as const
/** The same for Find3r Edge, and the picture in the menu of a Linux desktop. */
export const EdgeIconPath = {
  SOURCE: "deploy/edge-icon.png",
  WINDOWS: "deploy/edge-icon.ico",
  LINUX: "deploy/edge-icon-512.png"
} as const

/**
 * SHA-256 of the source and of every file that `bun run icon` drew from it. That command writes these lines. Only a Mac
 * can draw, so a test on any machine compares this instead.
 */
export const IconDigest = {
  "deploy/icon.png": "fb7f7127fd5295947d11605220fd73ba163739a281f152ea6241f05fa1ee8968",
  "deploy/icon.ico": "e361b70c9eeb4bc949ded919696946d5f9847699e1b2290b3f257f0929156a6f",
  "app/web/icon-32.png": "2618f0eae47b8cfb1759288085226a4f976026e52a9d6313c0538a0f8406b87e",
  "app/web/icon-96.png": "a2aa82054719e16b86b152d4fd8f17e787724c3f7816db1e29e54379406f57ca",
  "deploy/edge-icon.png": "a71b8ca64b6f61b5449b1505b343b6eb39bb9ca92fce9a49f802d8c43f27f21f",
  "deploy/edge-icon.ico": "4b37611cc090490ac6a6db877f468f6ea7a7a79c285baee562012e7f2ad910d7",
  "deploy/edge-icon-512.png": "076cd4267ff771ace8d4e7bd879e212c78cb22fa76d494d6c24cb1d90ee97408"
} as const

/** The code of this file with another digest for `path`. */
export const RecordOf = Effect.fnUntraced(function* (code: string, path: string, digest: string) {
  const start = `  "${path}": "`
  const at = code.indexOf(start)
  if (at < 0) return yield* new IconError({ message: `IconDigest has no line for ${path}.` })
  return code.slice(0, at + start.length) + digest + code.slice(at + start.length + digest.length)
})

/** Four bytes for each pixel: red, green, blue and alpha. */
export interface Bitmap {
  readonly width: number
  readonly height: number
  readonly pixel: Uint8Array
}

const Png = {
  SIGNATURE: [137, 80, 78, 71, 13, 10, 26, 10],
  /** Eight bits for each value, red, green, blue and alpha, and the one way to pack, to filter and to order them. */
  KIND: [8, 6, 0, 0, 0],
  /** Bytes of a pixel, and of what surrounds the data of a chunk. */
  PIXEL: 4,
  FRAME: 12
} as const

const chunk = (name: string, data: Uint8Array) => {
  const body = Buffer.concat([Buffer.from(name), data])
  const frame = Buffer.alloc(body.length + 8)
  frame.writeUInt32BE(data.length)
  body.copy(frame, 4)
  frame.writeUInt32BE(crc32(body), body.length + 4)
  return frame
}

/** `line` holds the rows, each after the number of the rule that it is stored by. */
export const PngFile = (width: number, height: number, line: Uint8Array): Uint8Array => {
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width)
  head.writeUInt32BE(height, 4)
  head.set(Png.KIND, 8)
  const part = [chunk("IHDR", head), chunk("IDAT", deflateSync(line)), chunk("IEND", new Uint8Array())]
  return new Uint8Array(Buffer.concat([Buffer.from(Png.SIGNATURE), ...part]))
}

export const PngOf = ({ height, pixel, width }: Bitmap): Uint8Array => {
  const step = width * Png.PIXEL
  const line = new Uint8Array((step + 1) * height)
  for (let y = 0; y < height; y++) line.set(pixel.subarray(y * step, (y + 1) * step), y * (step + 1) + 1)
  return PngFile(width, height, line)
}

/** The neighbour that is closest to `left + above - corner`, by the PNG specification. */
const nearest = (left: number, above: number, corner: number) => {
  const toLeft = Math.abs(above - corner)
  const toAbove = Math.abs(left - corner)
  const toCorner = Math.abs(left + above - 2 * corner)
  if (toLeft <= toAbove && toLeft <= toCorner) return left
  return toAbove <= toCorner ? above : corner
}

/** What each rule adds to a stored byte, from the bytes to the left, above, and above to the left. */
const Rule: ReadonlyArray<(left: number, above: number, corner: number) => number> = [
  () => 0,
  (left) => left,
  (_, above) => above,
  (left, above) => Math.floor((left + above) / 2),
  nearest
]

const refused = (reason: string) => new IconError({ message: `This PNG cannot be read: ${reason}.` })

/** Reads the one kind of PNG that `sips` writes for a picture with transparency. */
export const ReadPng = Effect.fnUntraced(function* (file: Uint8Array) {
  const view = Buffer.from(file.buffer, file.byteOffset, file.length)
  if (Png.SIGNATURE.some((byte, at) => file[at] !== byte)) return yield* refused("it has another signature")
  if (Png.KIND.some((byte, at) => file[24 + at] !== byte)) return yield* refused("its pixels have another form")
  const [width, height] = [view.readUInt32BE(16), view.readUInt32BE(20)]
  const part: Uint8Array[] = []
  for (let at = Png.SIGNATURE.length; at + Png.FRAME <= file.length; at += view.readUInt32BE(at) + Png.FRAME) {
    if (view.toString("latin1", at + 4, at + 8) === "IDAT") {
      part.push(view.subarray(at + 8, at + 8 + view.readUInt32BE(at)))
    }
  }
  const line = yield* Effect.try({
    try: () => inflateSync(Buffer.concat(part)),
    catch: () => refused("its data is damaged")
  })
  const step = width * Png.PIXEL
  if (line.length !== (step + 1) * height) return yield* refused("its data has another length")
  // The row above the first one, and the pixel before each first one, count as zeros. So both are there.
  const padded = Buffer.alloc((step + Png.PIXEL) * (height + 1))
  const pixel = new Uint8Array(step * height)
  for (let y = 0; y < height; y++) {
    const add = Rule[line.readUInt8(y * (step + 1))]
    if (!add) return yield* refused("a row has an unknown rule")
    const above = y * (step + Png.PIXEL)
    const own = above + step + Png.PIXEL
    for (let x = 0; x < step; x++) {
      const at = own + Png.PIXEL + x
      const sum = add(
        padded.readUInt8(at - Png.PIXEL),
        padded.readUInt8(above + Png.PIXEL + x),
        padded.readUInt8(above + x)
      )
      padded.writeUInt8((line.readUInt8(y * (step + 1) + 1 + x) + sum) % 256, at)
    }
    pixel.set(padded.subarray(own + Png.PIXEL, own + Png.PIXEL + step), y * step)
  }
  const picture: Bitmap = { width, height, pixel }
  return picture
})

/** Only the body of the icon is opaque, and its shadow is never above the other. Between them is the body's soft edge. */
const Alpha = { BODY: 255, SHADOW: 128 } as const

/**
 * The body of a Mac icon as a square, for Windows and browsers, without the empty margin and without the shadow. The
 * shadow is mixed into the soft edge of the body too, in its colour and in its alpha. So the edge keeps only how much of
 * the body is there, and takes its colour from the opaque pixels that it touches.
 */
export const CutOf = Effect.fnUntraced(function* ({ height, pixel, width }: Bitmap) {
  const view = Buffer.from(pixel.buffer, pixel.byteOffset, pixel.length)
  const bound = { left: width, top: height, right: -1, bottom: -1 }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (view.readUInt8((y * width + x) * Png.PIXEL + 3) < Alpha.BODY) continue
      bound.left = Math.min(bound.left, x)
      bound.right = Math.max(bound.right, x)
      bound.top = Math.min(bound.top, y)
      bound.bottom = Math.max(bound.bottom, y)
    }
  }
  if (bound.right < 0) return yield* new IconError({ message: "The picture has no opaque body." })
  const [wide, tall] = [bound.right - bound.left + 1, bound.bottom - bound.top + 1]
  const size = Math.max(wide, tall)
  const [moveX, moveY] = [Math.floor((size - wide) / 2), Math.floor((size - tall) / 2)]
  const cut: Bitmap = { width: size, height: size, pixel: new Uint8Array(size * size * Png.PIXEL) }
  for (let y = 0; y < tall; y++) {
    for (let x = 0; x < wide; x++) {
      const from = ((bound.top + y) * width + bound.left + x) * Png.PIXEL
      const to = ((y + moveY) * size + x + moveX) * Png.PIXEL
      const alpha = view.readUInt8(from + 3)
      if (alpha === Alpha.BODY) cut.pixel.set(pixel.subarray(from, from + Png.PIXEL), to)
      if (alpha === Alpha.BODY || alpha <= Alpha.SHADOW) continue
      const sum = [0, 0, 0]
      let count = 0
      for (let nextY = Math.max(0, y - 1); nextY <= Math.min(tall - 1, y + 1); nextY++) {
        for (let nextX = Math.max(0, x - 1); nextX <= Math.min(wide - 1, x + 1); nextX++) {
          const next = ((bound.top + nextY) * width + bound.left + nextX) * Png.PIXEL
          if (view.readUInt8(next + 3) < Alpha.BODY) continue
          count++
          for (const [at, value] of sum.entries()) sum[at] = value + view.readUInt8(next + at)
        }
      }
      if (count === 0) continue
      const share = (alpha - Alpha.SHADOW) / (Alpha.BODY - Alpha.SHADOW)
      cut.pixel.set([...sum.map((value) => Math.round(value / count)), Math.round(share * 255)], to)
    }
  }
  return cut
})

const Header = { FILE: 6, ENTRY: 16 } as const

export interface IconPicture {
  readonly size: number
  readonly png: Uint8Array
}

/** Puts square PNG pictures into one `.ico` file. */
export const IcoOf = (picture: ReadonlyArray<IconPicture>): Uint8Array => {
  const head = Header.FILE + Header.ENTRY * picture.length
  const file = new Uint8Array(picture.reduce((sum, { png }) => sum + png.length, head))
  const view = new DataView(file.buffer)
  view.setUint16(2, 1, true)
  view.setUint16(4, picture.length, true)
  let offset = head
  for (const [at, { png, size }] of picture.entries()) {
    const entry = Header.FILE + Header.ENTRY * at
    // One byte each, so 256 is written as 0.
    view.setUint8(entry, size % 256)
    view.setUint8(entry + 1, size % 256)
    view.setUint16(entry + 4, 1, true)
    view.setUint16(entry + 6, 32, true)
    view.setUint32(entry + 8, png.length, true)
    view.setUint32(entry + 12, offset, true)
    file.set(png, offset)
    offset += png.length
  }
  return file
}
