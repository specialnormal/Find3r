import { Effect, Schema } from "effect"

import { ListingLimit, RowKind } from "@/shared/config/listing.config"
import { PreviewBound } from "@/shared/config/preview.config"
import { ContentMode } from "@/shared/config/transfer.config"

import { FastJson, IsPlainObject, IsUuid } from "./codec.dto"
import { BucketName, FolderPrefix, IsObjectKey, ObjectKey } from "./key.dto"
import { Count } from "./number.dto"
import { RemoteId } from "./remote.dto"
import { Moment } from "./time.dto"

/** A folder on one bucket of one remote. */
export const Location = Schema.Struct({ remoteId: RemoteId, bucket: BucketName, prefix: FolderPrefix })
export interface Location extends Schema.Schema.Type<typeof Location> {}

/** One object. A folder marker is an object whose key ends in `/`. */
export const ObjectRef = Schema.Struct({ remoteId: RemoteId, bucket: BucketName, key: ObjectKey })
export interface ObjectRef extends Schema.Schema.Type<typeof ObjectRef> {}

/** One version of an object, for a question about replacing it. */
export const ObjectVersion = Schema.Struct({
  etag: Schema.String.check(Schema.isMaxLength(1_024)),
  size: Count,
  modified: Moment
})
export interface ObjectVersion extends Schema.Schema.Type<typeof ObjectVersion> {}

const RowShape = Schema.Union([
  Schema.Struct({
    kind: Schema.tag(RowKind.FOLDER),
    /** Ends in `/`. */
    key: ObjectKey,
    name: Schema.String,
    addressable: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.tag(RowKind.OBJECT),
    key: ObjectKey,
    name: Schema.String,
    addressable: Schema.Boolean,
    size: Count,
    modified: Moment,
    /** The Kind column, such as "PDF document". */
    label: Schema.String
  })
]).pipe(Schema.toTaggedUnion("kind"))

const HasFolderRowKeys = (value: Record<string, unknown>) => {
  const key = Object.keys(value)
  return key.length === 4 && key[0] === "kind" && key[1] === "key" && key[2] === "name" && key[3] === "addressable"
}

const HasObjectRowKeys = (value: Record<string, unknown>) => {
  const key = Object.keys(value)
  return (
    key.length === 7 &&
    key[0] === "kind" &&
    key[1] === "key" &&
    key[2] === "name" &&
    key[3] === "addressable" &&
    key[4] === "size" &&
    key[5] === "modified" &&
    key[6] === "label"
  )
}

const HasMomentKeys = (value: Record<string, unknown>) => {
  const key = Object.keys(value)
  return key.length === 2 && key[0] === "epoch" && key[1] === "label"
}

const IsString = (value: unknown): value is string => typeof value === "string"
const IsBoolean = (value: unknown): value is boolean => typeof value === "boolean"
const IsInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value)
const IsCount = (value: unknown): value is number => IsInt(value) && value >= 0

const IsMoment = (value: unknown): value is Moment =>
  IsPlainObject(value) && HasMomentKeys(value) && IsInt(value.epoch) && IsString(value.label)

/** Fast row predicate for the RPC window codec, sharing the same rules as `Row`. */
export const IsRow = (value: unknown): value is typeof RowShape.Type => {
  if (!IsPlainObject(value)) return false
  if (value.kind === RowKind.FOLDER) {
    return HasFolderRowKeys(value) && IsObjectKey(value.key) && IsString(value.name) && IsBoolean(value.addressable)
  }
  if (value.kind === RowKind.OBJECT) {
    return (
      HasObjectRowKeys(value) &&
      IsObjectKey(value.key) &&
      IsString(value.name) &&
      IsBoolean(value.addressable) &&
      IsCount(value.size) &&
      IsMoment(value.modified) &&
      IsString(value.label)
    )
  }
  return false
}

/** One line of a folder view. `key` identifies it; offsets never do. */
export const Row = FastJson(RowShape, IsRow)
export type Row = typeof Row.Type

const SelectionShape = Schema.TaggedUnion({
  /** Rows picked one by one. A key ending in `/` means the folder and everything in it. */
  Pick: { key: Schema.Array(ObjectKey).check(Schema.isBetweenLength(1, ListingLimit.SELECTION)) },
  /** A frozen selection from `SelectionFreeze`, minus rows deselected afterwards. */
  Manifest: {
    manifestId: Schema.String.check(Schema.isUUID()),
    except: Schema.Array(ObjectKey).check(Schema.isMaxLength(ListingLimit.SELECTION))
  }
})

const HasPickKeys = (value: Record<string, unknown>) => {
  const key = Object.keys(value)
  return key.length === 2 && key[0] === "_tag" && key[1] === "key"
}

const HasManifestKeys = (value: Record<string, unknown>) => {
  const key = Object.keys(value)
  return key.length === 3 && key[0] === "_tag" && key[1] === "manifestId" && key[2] === "except"
}

const IsPickKeys = (value: unknown): value is ReadonlyArray<ObjectKey> => {
  if (!Array.isArray(value) || value.length < 1 || value.length > ListingLimit.SELECTION) return false
  for (let index = 0; index < value.length; index++) {
    if (!IsObjectKey(value[index])) return false
  }
  return true
}

const IsManifestKeys = (value: unknown): value is ReadonlyArray<ObjectKey> => {
  if (!Array.isArray(value) || value.length > ListingLimit.SELECTION) return false
  for (let index = 0; index < value.length; index++) {
    if (!IsObjectKey(value[index])) return false
  }
  return true
}

const IsSelection = (value: unknown): value is typeof SelectionShape.Type => {
  if (!IsPlainObject(value)) return false
  if (value._tag === "Pick") {
    return HasPickKeys(value) && IsPickKeys(value.key)
  }
  if (value._tag === "Manifest") {
    return HasManifestKeys(value) && IsUuid(value.manifestId) && IsManifestKeys(value.except)
  }
  return false
}

/** Items chosen by the user, all in one bucket. */
export const Selection = FastJson(SelectionShape, IsSelection)
export type Selection = typeof Selection.Type

/** Get Info. */
export const ObjectDetail = Schema.TaggedUnion({
  Object: {
    ref: ObjectRef,
    name: Schema.String,
    size: Count,
    modified: Moment,
    /** Opaque. It is not a checksum. */
    etag: Schema.String,
    contentType: Schema.String,
    storageClass: Schema.NullOr(Schema.String),
    metadata: Schema.Record(Schema.String, Schema.String),
    /** True when a replace or move here cannot rule out another writer. */
    race: Schema.Boolean
  },
  Folder: {
    ref: ObjectRef,
    name: Schema.String,
    /** Whether an empty object marks this folder. Without one the folder vanishes with its last object. */
    marker: Schema.Boolean
  }
})
export type ObjectDetail = typeof ObjectDetail.Type

/**
 * `Preview.version` of the description that led to this request. A bound is judged by what the client was shown, so a
 * bounded request without it, or with one that is no longer true, fails with `ObjectChanged`: describe again.
 */
export const PreviewVersion = Schema.optionalKey(Schema.String)

/** Query of `GET /content/object`. */
export const ObjectQuery = Schema.Struct({
  remote: RemoteId,
  bucket: BucketName,
  key: ObjectKey,
  mode: Schema.Enum(ContentMode),
  /** With a bound, the object is as if it ended there: sizes and ranges count up to it and not to the real end. */
  bound: Schema.Enum(PreviewBound).pipe(Schema.withDecodingDefaultKey(Effect.succeed(PreviewBound.NONE))),
  version: PreviewVersion
})
export interface ObjectQuery extends Schema.Schema.Type<typeof ObjectQuery> {}
