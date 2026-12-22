import { Schema } from "effect"

import {
  Addressing,
  GuardState,
  Provider,
  RemoteLimit,
  RemoteState,
  RemoteWarning
} from "@/shared/config/remote.config"

import { BucketName } from "./key.dto"
import { Count } from "./number.dto"
import { Moment } from "./time.dto"

/** Client-generated, so saving again after a lost reply updates the same remote. */
export const RemoteId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("RemoteId"))
export type RemoteId = typeof RemoteId.Type

/** A server origin such as `https://s3.example.com`. Credentials, query and fragment are refused. */
export const Endpoint = Schema.String.check(
  Schema.isMaxLength(2_048),
  Schema.makeFilter((text: string) => {
    if (!URL.canParse(text)) return "must be a URL"
    const url = new URL(text)
    if (url.protocol !== "https:" && url.protocol !== "http:") return "must use http or https"
    return (url.username === "" && url.password === "" && !/[?#]/.test(text)) || "must not hold credentials, ? or #"
  })
)

/** What the user edits and the store keeps, without the credential. */
export const RemoteSetting = Schema.Struct({
  id: RemoteId,
  name: Schema.NonEmptyString.check(Schema.isMaxLength(RemoteLimit.NAME)),
  provider: Schema.Enum(Provider),
  endpoint: Endpoint,
  region: Schema.NonEmptyString.check(Schema.isMaxLength(64)),
  addressing: Schema.Enum(Addressing),
  /** Buckets to show when the key may not list them. Empty means ask the provider. */
  bucket: Schema.Array(BucketName).check(Schema.isMaxLength(RemoteLimit.BUCKET))
})
export interface RemoteSetting extends Schema.Schema.Type<typeof RemoteSetting> {}

const secret = (limit: number) => Schema.RedactedFromValue(Schema.NonEmptyString.check(Schema.isMaxLength(limit)))

/** Travels from client to server only. No response schema refers to it. */
export const Credential = Schema.Struct({
  accessKeyId: secret(RemoteLimit.ACCESS_KEY),
  secretAccessKey: secret(RemoteLimit.SECRET_KEY),
  sessionToken: Schema.optionalKey(secret(RemoteLimit.SESSION_TOKEN))
})
export interface Credential extends Schema.Schema.Type<typeof Credential> {}

export const RemoteDraft = Schema.Struct({
  setting: RemoteSetting,
  /** Leave out to keep the stored credential, which works only while endpoint, region and addressing stay the same. */
  credential: Schema.optionalKey(Credential)
})
export interface RemoteDraft extends Schema.Schema.Type<typeof RemoteDraft> {}

/** A remote in the sidebar. */
export const Remote = Schema.Union([
  Schema.Struct({
    state: Schema.tag(RemoteState.READY),
    id: RemoteId,
    setting: RemoteSetting,
    hasSecret: Schema.Boolean,
    warning: Schema.Array(Schema.Enum(RemoteWarning))
  }),
  Schema.Struct({
    state: Schema.tag(RemoteState.BROKEN),
    id: RemoteId,
    /** Why the stored document is unusable. Its content is never echoed. */
    detail: Schema.String
  })
]).pipe(Schema.toTaggedUnion("state"))
export type Remote = typeof Remote.Type

export const RemoteCheck = Schema.Struct({
  /** Null when the key may not list buckets. */
  bucketCount: Schema.NullOr(Count),
  /** The region the provider reported, when it differs from the setting. */
  region: Schema.NullOr(Schema.String),
  warning: Schema.Array(Schema.Enum(RemoteWarning))
})
export interface RemoteCheck extends Schema.Schema.Type<typeof RemoteCheck> {}

/** Whether this bucket honours each conditional header. */
export const Guard = Schema.Struct({
  /** `x-amz-copy-source-if-match` on a copy. */
  copySourceIfMatch: Schema.Enum(GuardState),
  /** `if-none-match: *` on a write. */
  putIfNoneMatch: Schema.Enum(GuardState),
  /** `if-match` on a delete. */
  deleteIfMatch: Schema.Enum(GuardState)
})
export interface Guard extends Schema.Schema.Type<typeof Guard> {}

export const Bucket = Schema.Struct({ name: BucketName, created: Schema.NullOr(Moment) })
export interface Bucket extends Schema.Schema.Type<typeof Bucket> {}

export const BucketCatalog = Schema.Struct({
  bucket: Schema.Array(Bucket),
  /** True when these are the setting's pinned names rather than the provider's answer. */
  pinned: Schema.Boolean
})
export interface BucketCatalog extends Schema.Schema.Type<typeof BucketCatalog> {}
