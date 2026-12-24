import { Option, Redacted, Result } from "effect"
import { Base64, Hex } from "effect/encoding"

import { SecretSize } from "./privacy.adapter"

/** AES-256 needs exactly this many bytes. */
export const KeySize = 32

const encoder = new TextEncoder()

/**
 * Reads a master key as an operator writes it: base64 or hex, with surrounding white space. None when it is not 32
 * bytes, or when the text is over the limit, since whoever read it may have stopped there. Hex goes first because 64 hex digits are also valid base64, of a 48-byte value.
 */
export const DecodeKeyText = (text: string): Option.Option<Redacted.Redacted<Uint8Array>> => {
  if (encoder.encode(text).length > SecretSize) return Option.none()
  const trimmed = text.trim()
  const decoded = /^[0-9a-f]{64}$/i.test(trimmed) ? Hex.decode(trimmed) : Base64.decode(trimmed)
  return Result.isSuccess(decoded) && decoded.success.length === KeySize
    ? Option.some(Redacted.make(decoded.success))
    : Option.none()
}

/** 64 hex digits, as `openssl rand -hex 32` prints them. */
export const EncodeKeyText = (key: Redacted.Redacted<Uint8Array>): string => Hex.encode(Redacted.value(key))
