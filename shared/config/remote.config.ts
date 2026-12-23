import type { ValueOf } from "./value.config"

export const Provider = {
  AWS: "aws",
  CLOUDFLARE_R2: "cloudflare-r2",
  BACKBLAZE_B2: "backblaze-b2",
  WASABI: "wasabi",
  MINIO: "minio",
  GARAGE: "garage",
  CUSTOM: "custom"
} as const
export type Provider = ValueOf<typeof Provider>

/** Every account's own host at Cloudflare R2, also with a jurisdiction such as `eu` in front of it. */
export const CloudflareHost = ".r2.cloudflarestorage.com"
/** The hosts of Amazon, in China as well. */
export const AmazonHost = [".amazonaws.com", ".amazonaws.com.cn"] as const

export const Addressing = { PATH: "path", VIRTUAL_HOST: "virtual-host" } as const
export type Addressing = ValueOf<typeof Addressing>

interface Preset {
  readonly label: string
  /** Form placeholder. `{...}` marks the part the user replaces. */
  readonly endpoint: string
  readonly region: string
  readonly addressing: Addressing
}

/** Form defaults only. Saved remotes keep their own values, so editing a preset never changes them. */
export const ProviderPreset = {
  [Provider.AWS]: {
    label: "Amazon S3",
    endpoint: "https://s3.{region}.amazonaws.com",
    region: "us-east-1",
    addressing: Addressing.VIRTUAL_HOST
  },
  [Provider.CLOUDFLARE_R2]: {
    label: "Cloudflare R2",
    endpoint: "https://{account}.r2.cloudflarestorage.com",
    region: "auto",
    addressing: Addressing.PATH
  },
  [Provider.BACKBLAZE_B2]: {
    label: "Backblaze B2",
    endpoint: "https://s3.{region}.backblazeb2.com",
    region: "us-west-004",
    addressing: Addressing.PATH
  },
  [Provider.WASABI]: {
    label: "Wasabi",
    endpoint: "https://s3.{region}.wasabisys.com",
    region: "us-east-1",
    addressing: Addressing.PATH
  },
  [Provider.MINIO]: {
    label: "MinIO",
    endpoint: "http://{host}:9000",
    region: "us-east-1",
    addressing: Addressing.PATH
  },
  [Provider.GARAGE]: {
    label: "Garage",
    endpoint: "http://{host}:3900",
    region: "garage",
    addressing: Addressing.PATH
  },
  [Provider.CUSTOM]: { label: "Other S3", endpoint: "https://", region: "us-east-1", addressing: Addressing.PATH }
} as const satisfies Record<Provider, Preset>

export const RemoteState = {
  READY: "ready",
  /** The stored document could not be decoded or unsealed. It is shown, never skipped or overwritten. */
  BROKEN: "broken"
} as const
export type RemoteState = ValueOf<typeof RemoteState>

export const RemoteWarning = {
  /** Plain HTTP to a host other than loopback exposes object bytes to the network. */
  PLAIN_HTTP: "plain-http",
  /** The key may not list buckets; the user must pin bucket names. */
  BUCKET_LIST_DENIED: "bucket-list-denied"
} as const
export type RemoteWarning = ValueOf<typeof RemoteWarning>

/** What is known about one conditional header on one bucket. Only a refused false condition proves support. */
export const GuardState = { PROVEN: "proven", UNSUPPORTED: "unsupported", UNKNOWN: "unknown" } as const
export type GuardState = ValueOf<typeof GuardState>

export const RemoteLimit = { NAME: 100, BUCKET: 200, ACCESS_KEY: 256, SECRET_KEY: 1024, SESSION_TOKEN: 8192 } as const
