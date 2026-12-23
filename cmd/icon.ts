/** The sizes Windows asks for between a title bar and a large tile. */
export const IconSize = [16, 20, 24, 32, 40, 48, 64, 128, 256] as const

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
