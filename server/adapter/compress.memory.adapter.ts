import { Effect, Layer } from "effect"

import { Compress, CompressError } from "./compress.adapter"

/** Writes each run of one byte as its length and the byte, after a mark by which it knows its own work again. */
const mark = 0x5a

export const CompressMemoryLayer = Layer.succeed(
  Compress,
  Compress.of({
    pack: (plain) =>
      Effect.sync(() => {
        const packed = [mark]
        for (let index = 0; index < plain.length;) {
          const byte = plain[index] ?? 0
          let count = 1
          while (count < 255 && plain[index + count] === byte) count++
          packed.push(count, byte)
          index += count
        }
        return Uint8Array.from(packed)
      }),
    unpack: (packed, limit) =>
      Effect.suspend(() => {
        const plain: number[] = []
        for (let index = 1; index < packed.length; index += 2) {
          for (let count = packed[index] ?? 0; count > 0; count--) plain.push(packed[index + 1] ?? 0)
        }
        const isFit = packed[0] === mark && plain.length <= limit
        return isFit ? Effect.succeed(Uint8Array.from(plain)) : new CompressError()
      })
  })
)
