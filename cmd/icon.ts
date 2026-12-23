/** The sizes Windows asks for between a title bar and a large tile. */
export const IconSize = [16, 20, 24, 32, 40, 48, 64, 128, 256] as const

/**
 * SHA-256 of the `deploy/icon.svg` that `deploy/icon.ico` was drawn from. Only a Mac can draw it, so a test on any
 * machine compares this instead.
 */
export const IconSource = "b96bc556b9587d470cd2ebdf373a796df4b55890736b282cea0c4e24ab8624d7"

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
