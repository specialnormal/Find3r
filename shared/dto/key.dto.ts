import { Schema } from "effect"

import { TransferLimit } from "@/shared/config/transfer.config"

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { ignoreBOM: true })

// The RFC 3986 unreserved set plus `/`, which SigV4 leaves unencoded in an object path. A table keeps
// validating a 250,000-key listing cheap.
const wireOf = Array.from({ length: 256 }, (_, byte) => {
  const text = String.fromCharCode(byte)
  return /[A-Za-z0-9\-._~/]/.test(text) ? text : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
})

const toWire = (byte: Uint8Array) => {
  let wire = ""
  for (const value of byte) wire += wireOf[value]
  return wire
}

/** Undoes percent-encoding into raw bytes, because a key need not be valid UTF-8. */
const toByte = (wire: string) => {
  const byte: number[] = []
  for (let index = 0; index < wire.length; index++) {
    const hex = wire[index] === "%" ? /^[0-9A-Fa-f]{2}$/.exec(wire.slice(index + 1, index + 3)) : null
    if (hex) {
      byte.push(Number.parseInt(hex[0], 16))
      index += 2
    } else {
      const code = wire.codePointAt(index) ?? 0
      byte.push(...encoder.encode(String.fromCodePoint(code)))
      if (code > 0xffff) index++
    }
  }
  return Uint8Array.from(byte)
}

const isCanonical = (wire: string) => toWire(toByte(wire)) === wire

const canonical = Schema.String.check(
  Schema.makeFilter((wire: string) => isCanonical(wire) || "must be canonically percent-encoded"),
  Schema.makeFilter((wire: string) => toByte(wire).length <= TransferLimit.KEY_BYTE || "must fit in 1,024 bytes")
)

/**
 * An object's identity: its key's bytes, percent-encoded with uppercase hex, `/` and unreserved
 * characters left plain. One key has exactly one wire form, so string equality is key equality.
 * It can hold bytes that are not UTF-8. Never build it from a display name; use `EncodeKey`.
 */
export const ObjectKey = canonical.check(Schema.isNonEmpty()).pipe(Schema.brand("ObjectKey"))
export type ObjectKey = typeof ObjectKey.Type

/** A folder in ObjectKey wire form: empty for the bucket root, otherwise ending in `/`. */
export const FolderPrefix = canonical
  .check(Schema.makeFilter((wire: string) => wire === "" || wire.endsWith("/") || "must be empty or end with /"))
  .pipe(Schema.brand("FolderPrefix"))
export type FolderPrefix = typeof FolderPrefix.Type

/** The start of a key in ObjectKey wire form, for prefix search. It need not end at a folder. */
export const KeyPrefix = canonical.pipe(Schema.brand("KeyPrefix"))
export type KeyPrefix = typeof KeyPrefix.Type

/** One path segment as the user typed it. */
export const EntryName = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.makeFilter(
    (name: string) =>
      (!name.includes("/") && !name.includes("\0") && name !== "." && name !== ".." && name.isWellFormed()) ||
      "must be a single file name"
  )
).pipe(Schema.brand("EntryName"))
export type EntryName = typeof EntryName.Type

export const BucketName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{1,254}$/)).pipe(
  Schema.brand("BucketName")
)
export type BucketName = typeof BucketName.Type

/** Encodes readable text, such as a typed name or search, into the wire form shared by keys and prefixes. */
export const EncodeKey = (text: string): string => toWire(encoder.encode(text))

/**
 * Canonicalizes a key from a response sent with `encoding-type=url`. Providers differ in hex case and in
 * which characters they encode, and AWS writes a space as `+`.
 */
export const CanonicalKey = (wire: string): string => toWire(toByte(wire.replaceAll("+", "%20")))

/**
 * The key with its text in Unicode's composed form (NFC), so that two spellings of one name become equal. Only some
 * servers take them for one object: see `KeyIdentity`. A key that is not UTF-8 stays as it is.
 */
export const NormalKey = (wire: string): string => {
  if (!wire.includes("%")) return wire
  const text = DisplayKey(wire)
  const normal = text.normalize("NFC")
  // Bytes that are not UTF-8 do not survive the way through text.
  return normal === text || EncodeKey(text) !== wire ? wire : EncodeKey(normal)
}

/** Readable text for a key or prefix. Bytes that are not UTF-8 show as U+FFFD, so this is never identity. */
export const DisplayKey = (wire: string): string => decoder.decode(toByte(wire))

/** The readable last segment, without a folder's trailing slash. */
export const DisplayName = (wire: string): string => DisplayKey(wire.replace(/\/$/, "").split("/").at(-1) ?? "")

/** The folder that directly contains a key or prefix. */
export const ParentPrefix = (wire: string): FolderPrefix =>
  FolderPrefix.make(wire.slice(0, wire.replace(/\/$/, "").lastIndexOf("/") + 1))

/**
 * False for keys with a `.` or `..` segment. HTTP clients and proxies collapse those segments, so a request
 * could reach a different object. Such keys are listed but no operation accepts them.
 */
export const IsAddressable = (wire: string): boolean =>
  !wire.split("/").some((segment) => segment === "." || segment === "..")

/** Text whose plain `<` order is the key's byte order, which is how S3 sorts. It is not Finder order. */
export const KeyOrder = (wire: string): string => {
  let order = ""
  for (const value of toByte(wire)) order += String.fromCharCode(value)
  return order
}

export const CompareKey = (left: string, right: string): number => {
  const [first, second] = [KeyOrder(left), KeyOrder(right)]
  return first < second ? -1 : first > second ? 1 : 0
}
