import { expect, it } from "vitest"

import { FactOf, FactSize, MarkedAttribute } from "./lock-mark.adapter"

/** BY_HANDLE_FILE_INFORMATION, as Windows lays it out. */
const dataOf = ({ attribute = 0x20, created = 7n, volume = 3, high = 1, low = 2 } = {}) => {
  // Not at the start of its memory, as a part of a larger one.
  const data = new Uint8Array(FactSize + 8).subarray(8)
  const view = new DataView(data.buffer, data.byteOffset)
  view.setUint32(0, attribute, true)
  view.setBigUint64(4, created, true)
  view.setUint32(28, volume, true)
  view.setUint32(44, high, true)
  view.setUint32(48, low, true)
  return data
}

it("tells a file from a folder and a link, and whether it is read-only", () => {
  expect(FactOf(dataOf())).toMatchObject({ isFile: true, isLocked: false })
  expect(FactOf(dataOf({ attribute: 0x21 }))).toMatchObject({ isFile: true, isLocked: true })
  expect(FactOf(dataOf({ attribute: 0x11 }))).toMatchObject({ isFile: false, isLocked: true })
  expect(FactOf(dataOf({ attribute: 0x420 }))).toMatchObject({ isFile: false })
})

it("knows a file again whatever its marks are, and takes no other for it", () => {
  const { id } = FactOf(dataOf())
  expect(id).toBeDefined()
  expect(FactOf(dataOf({ attribute: 0x21 })).id).toBe(id)
  // FAT gives the number of a file to the next one in its place, so the time counts too.
  for (const other of [{ created: 8n }, { volume: 4 }, { high: 2 }, { low: 3 }, { high: 0x12, low: 0 }]) {
    expect(FactOf(dataOf(other)).id).not.toBe(id)
  }
})

it("knows no file again on a disk that gives it no number of its own", () => {
  const none = 0xffff_ffff
  for (const number of [0, none]) expect(FactOf(dataOf({ high: number, low: number })).id).toBeUndefined()
  // Half of it may look like that.
  for (const number of [
    { high: 0, low: none },
    { high: none, low: 0 }
  ])
    expect(FactOf(dataOf(number)).id).toBeDefined()
})

it("changes only the mark, and never says zero, which Windows takes for no change", () => {
  expect(MarkedAttribute(0x23, false)).toBe(0x22)
  expect(MarkedAttribute(0x22, true)).toBe(0x23)
  expect(MarkedAttribute(0x01, false)).toBe(0x80)
  expect(MarkedAttribute(0x80, true)).toBe(0x01)
})
