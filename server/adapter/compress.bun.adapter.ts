import { constants, zstdCompress, zstdDecompress } from "node:zlib"

import { Effect, Layer } from "effect"

import { Compress, CompressError } from "./compress.adapter"

const run = (work: (done: (error: Error | null, byte: Uint8Array) => void) => void) =>
  Effect.callback<Uint8Array, CompressError>((resume) =>
    work((error, byte) => resume(error ? new CompressError() : Effect.succeed(byte)))
  )

export const CompressBunLayer = Layer.succeed(
  Compress,
  Compress.of({
    pack: (plain) => run((done) => zstdCompress(plain, { params: { [constants.ZSTD_c_compressionLevel]: 1 } }, done)),
    unpack: (packed, limit) => run((done) => zstdDecompress(packed, { maxOutputLength: limit }, done))
  })
)
