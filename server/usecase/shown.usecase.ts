import { Effect, Option, Stream } from "effect"

import { CacheLimit } from "../config/cache.config"
import type { Connection } from "../entity/connection.entity"
import { IsStrongEtag, VersionText, type ByteRange, type ObjectAddress, type ObjectHead } from "../entity/object.entity"
import { CacheRepository } from "../repository/cache.repository"
import { ObjectRepository } from "../repository/object.repository"
import { SameMeaning } from "./bound.usecase"
import { RangeSize } from "./step.usecase"

export interface ShownRequest extends ObjectAddress {
  /** What a HEAD said just now. Bytes that were kept are used on its word alone. */
  readonly head: ObjectHead
  /** The bytes of the preview, counted from the start of the object. */
  readonly size: number
  /** A part of them. */
  readonly range?: ByteRange
}

/**
 * Reads bytes that are only looked at. They come from the last look while the provider says that the object is still
 * that one, which a weak ETag cannot say. Otherwise they are read and, if they are few, kept once all of them went by.
 */
export const MakeShown = Effect.gen(function* () {
  const object = yield* ObjectRepository
  const { preview } = yield* CacheRepository

  return Effect.fnUntraced(function* (connection: Connection, { bucket, head, key, range, size }: ShownRequest) {
    const address = [bucket, key, `${size}`]
    const version = VersionText(head)
    const small = size > 0 && size <= CacheLimit.PREVIEW && IsStrongEtag(head.etag)
    const copy = small ? yield* preview.read(connection, address) : Option.none()
    if (Option.isSome(copy) && copy.value.version === version && copy.value.byte.length === size) {
      const byte = range ? copy.value.byte.subarray(range.start, range.end + 1) : copy.value.byte
      return { head, length: byte.length, body: Stream.make(byte) }
    }

    const asked = range ?? (size < head.size ? { start: 0, end: size - 1 } : undefined)
    const found = yield* object
      .read(connection, { bucket, key, version: head, show: true, ...(asked ? { range: asked } : {}) })
      .pipe(Effect.flatMap((one) => SameMeaning(head, one)))
    if (!small || (range && RangeSize(range) !== size)) return found
    const byte = new Uint8Array(size)
    let end = 0
    const body = found.body.pipe(
      Stream.tap((chunk) =>
        Effect.sync(() => {
          if (end + chunk.length <= size) byte.set(chunk, end)
          end += chunk.length
        })
      ),
      Stream.onEnd(
        Effect.suspend(() => (end === size ? preview.save(connection, address, { version, byte }) : Effect.void))
      )
    )
    return { ...found, body }
  })
})
