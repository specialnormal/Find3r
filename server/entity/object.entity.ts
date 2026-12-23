import type { Option } from "effect"

import type { BucketName, ObjectKey } from "@/shared/dto/key.dto"

export interface ObjectAddress {
  readonly bucket: BucketName
  readonly key: ObjectKey
}

/** One state of an object, or of a file on disk, which has no ETag. */
export interface Version {
  readonly etag: string | null
  readonly size: number
  readonly modifiedEpoch: number
}

const second = (epoch: number) => Math.floor(epoch / 1_000)

/**
 * The only way to ask whether something is still what was planned or agreed to. The ETag alone is not enough: writing
 * the same bytes again with other metadata keeps it. HEAD rounds times to seconds and a listing does not, so objects
 * are compared by the second.
 */
export const IsVersion = (left: Version, right: Version): boolean =>
  left.etag === right.etag &&
  left.size === right.size &&
  (left.etag === null
    ? left.modifiedEpoch === right.modifiedEpoch
    : second(left.modifiedEpoch) === second(right.modifiedEpoch))

/** A version as text, for a client to send back. Two of them are equal exactly when `IsVersion` holds. */
export const VersionText = ({ etag, modifiedEpoch, size }: ObjectEntry) => `${etag} ${size} ${second(modifiedEpoch)}`

/**
 * Whether two equal versions with this ETag surely have the same bytes. A weak ETag may stay when they change, and some
 * servers send an empty one.
 */
export const IsStrongEtag = (etag: string) => /^".+"$/.test(etag)

/**
 * What a read asks of the object. No version lacks an ETag, so an empty one matches nothing. A weak one never matches,
 * not even itself, where a provider follows RFC 9110 13.1.1. So a read that only shows something goes without it.
 */
export const ReadCondition = ({ etag }: Version, show: boolean): { readonly ifMatch?: string } =>
  show && etag?.startsWith("W/") ? {} : { ifMatch: etag ?? "" }

/** What a listing says about an object. */
export interface ObjectEntry {
  readonly key: ObjectKey
  readonly size: number
  /** Quoted, exactly as the provider sent it. Compare it only within one remote. */
  readonly etag: string
  readonly modifiedEpoch: number
  readonly storageClass: Option.Option<string>
}

/** Headers a copy must carry. A multipart copy restates them because S3 does not. */
export interface ObjectHeader {
  readonly contentType?: string
  readonly contentEncoding?: string
  readonly contentDisposition?: string
  readonly contentLanguage?: string
  readonly cacheControl?: string
  /** User metadata without the `x-amz-meta-` prefix. */
  readonly metadata: Readonly<Record<string, string>>
}

export interface ObjectHead extends ObjectEntry {
  readonly header: ObjectHeader
}

/** Bytes from `start` up to and including `end`, as in an HTTP Range. */
export interface ByteRange {
  readonly start: number
  readonly end: number
}

export interface UploadedPart {
  readonly number: number
  readonly etag: string
  readonly size: number
}

/** A multipart upload in progress. */
export interface UploadAddress extends ObjectAddress {
  readonly uploadId: string
}
