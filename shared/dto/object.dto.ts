import { Effect, Schema } from "effect"

import { ListingLimit, RowKind } from "@/shared/config/listing.config"
import { PreviewBound } from "@/shared/config/preview.config"
import { ContentMode } from "@/shared/config/transfer.config"

import { BucketName, FolderPrefix, ObjectKey } from "./key.dto"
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

/** One line of a folder view. `key` identifies it; offsets never do. */
export const Row = Schema.Union([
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
export type Row = typeof Row.Type

/** Items chosen by the user, all in one bucket. */
export const Selection = Schema.TaggedUnion({
  /** Rows picked one by one. A key ending in `/` means the folder and everything in it. */
  Pick: { key: Schema.Array(ObjectKey).check(Schema.isBetweenLength(1, ListingLimit.SELECTION)) },
  /** A frozen selection from `SelectionFreeze`, minus rows deselected afterwards. */
  Manifest: {
    manifestId: Schema.String.check(Schema.isUUID()),
    except: Schema.Array(ObjectKey).check(Schema.isMaxLength(ListingLimit.SELECTION))
  }
})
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
