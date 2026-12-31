import { Brand, Schema } from "effect"

import { TransferLimit } from "@/shared/config/transfer.config"

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { ignoreBOM: true })

// The RFC 3986 unreserved set plus `/`, which SigV4 leaves unencoded in an object path. A table keeps
// validating a 250,000-key listing cheap.
const wireOf = Array.from({ length: 256 }, (_, byte) => {
  const text = String.fromCharCode(byte)
  return /[A-Za-z0-9\-._~/]/.test(text) ? text : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
})

const plainAllowed = new Uint8Array(128)
for (const char of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~/") {
  plainAllowed[char.charCodeAt(0)] = 1
}

const hexValue = (code: number): number => {
  if (code >= 0x30 && code <= 0x39) return code - 0x30
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10
  return -1
}

const upperHexValue = (code: number): number => {
  if (code >= 0x30 && code <= 0x39) return code - 0x30
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10
  return -1
}

const toWire = (byte: Uint8Array) => {
  let wire = ""
  for (const value of byte) wire += wireOf[value] ?? ""
  return wire
}

/** Undoes percent-encoding into raw bytes, because a key need not be valid UTF-8. */
const toByte = (wire: string) => {
  const byte: number[] = []
  for (let index = 0; index < wire.length; index++) {
    const code = wire.charCodeAt(index)
    if (code === 0x25 && index + 2 < wire.length) {
      const high = hexValue(wire.charCodeAt(index + 1))
      const low = hexValue(wire.charCodeAt(index + 2))
      if (high >= 0 && low >= 0) {
        byte.push((high << 4) | low)
        index += 2
        continue
      }
    }
    if (code < 0x80) {
      byte.push(code)
      continue
    }
    const point = wire.codePointAt(index) ?? 0
    for (const value of encoder.encode(String.fromCodePoint(point))) byte.push(value)
    if (point > 0xffff) index++
  }
  return Uint8Array.from(byte)
}

/** A plain key that is already its own canonical wire form. Most keys take this path. */
const isPlain = (wire: string): boolean => {
  for (let index = 0; index < wire.length; index++) {
    const code = wire.charCodeAt(index)
    if (code >= 128 || plainAllowed[code] !== 1) return false
  }
  return true
}

/** Undefined when canonical and within the byte limit; otherwise the reason it is refused. */
const keyError = (wire: string): string | undefined => {
  let length = 0
  let tooLong = false
  for (let index = 0; index < wire.length; index++) {
    const code = wire.charCodeAt(index)
    if (code < 128 && plainAllowed[code] === 1) {
      length++
      if (length > TransferLimit.KEY_BYTE) tooLong = true
      continue
    }
    if (code === 0x25 && index + 2 < wire.length) {
      const high = upperHexValue(wire.charCodeAt(index + 1))
      const low = upperHexValue(wire.charCodeAt(index + 2))
      if (high >= 0 && low >= 0) {
        const value = (high << 4) | low
        // Encoding an allowed byte would give one key two identities.
        if (value < 128 && plainAllowed[value] === 1) return "must be canonically percent-encoded"
        index += 2
        length++
        if (length > TransferLimit.KEY_BYTE) tooLong = true
        continue
      }
    }
    return "must be canonically percent-encoded"
  }
  return tooLong ? "must fit in 1,024 bytes" : undefined
}

const canonical = Schema.String.check(Schema.makeFilter((wire: string) => keyError(wire) ?? true))

/**
 * An object's identity: its key's bytes, percent-encoded with uppercase hex, `/` and unreserved
 * characters left plain. One key has exactly one wire form, so string equality is key equality.
 * It can hold bytes that are not UTF-8. Never build it from a display name; use `EncodeKey`.
 */
export const ObjectKey = canonical.check(Schema.isNonEmpty()).pipe(Schema.brand("ObjectKey"))
export type ObjectKey = typeof ObjectKey.Type

const ObjectKeyOf = Brand.nominal<ObjectKey>()

/** True when a wire string is already a valid canonical key. */
export const IsObjectKey = (wire: unknown): wire is ObjectKey =>
  typeof wire === "string" && wire !== "" && keyError(wire) === undefined

/**
 * Validates a wire key with the same check as `ObjectKey` without the Schema construction cost per
 * listing row. Undefined when the key is empty, not canonical or longer than 1,024 bytes.
 */
export const ParseObjectKey = (wire: string): ObjectKey | undefined =>
  IsObjectKey(wire) ? ObjectKeyOf(wire) : undefined

/** Canonicalizes a provider spelling and validates it in one plain-ASCII pass. */
export const CanonicalObjectKey = (wire: string): ObjectKey | undefined => {
  if (wire.length > 0 && wire.length <= TransferLimit.KEY_BYTE && isPlain(wire)) return ObjectKeyOf(wire)
  return ParseObjectKey(CanonicalKey(wire))
}

/** Encodes readable text and validates it in one plain-ASCII pass, for providers that ignored `encoding-type`. */
export const EncodedObjectKey = (text: string): ObjectKey | undefined => {
  if (text.length > 0 && text.length <= TransferLimit.KEY_BYTE && isPlain(text)) return ObjectKeyOf(text)
  return ParseObjectKey(EncodeKey(text))
}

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
export const EncodeKey = (text: string): string => (isPlain(text) ? text : toWire(encoder.encode(text)))

/**
 * Canonicalizes a key from a response sent with `encoding-type=url`. Providers differ in hex case and in
 * which characters they encode, and AWS writes a space as `+`.
 */
export const CanonicalKey = (wire: string): string =>
  isPlain(wire) ? wire : toWire(toByte(wire.replaceAll("+", "%20")))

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
