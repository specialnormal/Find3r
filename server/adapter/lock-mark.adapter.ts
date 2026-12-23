/** The mark "read-only" of Windows, which keeps a file from being replaced. */

/**
 * Changes the mark of one very file through a handle to it, so it never reaches another file that has taken the name.
 * Both steps throw an error with a `code`.
 */
export interface LockMark {
  /** Takes the mark away, and says by what to know the file again. Nothing when it was not marked or cannot be known. */
  readonly take: (path: string) => Promise<string | undefined>
  /** Marks what has this name now, if it is still that file. */
  readonly restore: (path: string, id: string) => Promise<void>
}

const Attribute = { LOCKED: 0x1, FOLDER: 0x10, NORMAL: 0x80, LINK: 0x400 } as const

/** Bytes of BY_HANDLE_FILE_INFORMATION. */
export const FactSize = 52

/** What Windows says about the file behind a handle. */
export const FactOf = (data: Uint8Array) => {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const attribute = view.getUint32(0, true)
  const number = [view.getUint32(44, true), view.getUint32(48, true)]
  // Either stands for a file without a number of its own.
  const isNumbered = ![0, 0xffff_ffff].some((none) => number.every((part) => part === none))
  // FAT gives the number of a file to the next one in its place, so the time counts too.
  const id = [view.getUint32(28, true), ...number, view.getBigUint64(4, true)].join(" ")
  return {
    attribute,
    isFile: (attribute & (Attribute.LINK | Attribute.FOLDER)) === 0,
    isLocked: (attribute & Attribute.LOCKED) !== 0,
    id: isNumbered ? id : undefined
  }
}

/** The same attributes with or without the mark. Windows takes zero for "no change", and has `NORMAL` for none. */
export const MarkedAttribute = (attribute: number, isLocked: boolean): number => {
  const rest = attribute & ~(Attribute.LOCKED | Attribute.NORMAL)
  return (isLocked ? rest | Attribute.LOCKED : rest) || Attribute.NORMAL
}
