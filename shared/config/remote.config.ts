import { ProviderReason } from "./error.config"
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

/** What a form asks for beside the key. Whatever is not asked has a default that fits and stays under Advanced. */
export const Ask = { ENDPOINT: "endpoint", REGION: "region" } as const
export type Ask = ValueOf<typeof Ask>

interface Preset {
  readonly label: string
  /** Begins a sentence about whoever answers there. */
  readonly called: string
  /** `{region}` stands for the region. Empty when only the user knows the address. */
  readonly endpoint: string
  readonly region: string
  readonly addressing: Addressing
  readonly ask: ReadonlyArray<Ask>
  /** Shown in the empty field. */
  readonly sample: string
  /** Shown below the field. */
  readonly hint: string
  /** Where the key comes from. */
  readonly help: string
}

/** Form defaults only. Saved remotes keep their own values, so editing a preset never changes them. */
export const ProviderPreset = {
  [Provider.AWS]: {
    label: "Amazon S3",
    called: "Amazon S3",
    endpoint: "https://s3.{region}.amazonaws.com",
    region: "us-east-1",
    addressing: Addressing.VIRTUAL_HOST,
    ask: [Ask.REGION],
    sample: "https://",
    hint: "",
    help: "Create an access key in the AWS console, under IAM. The region is the one your bucket is in."
  },
  [Provider.CLOUDFLARE_R2]: {
    label: "Cloudflare R2",
    called: "Cloudflare R2",
    endpoint: "",
    region: "auto",
    addressing: Addressing.PATH,
    ask: [Ask.ENDPOINT],
    sample: "Account ID or address",
    hint: "Paste your account ID, or the S3 API address that Cloudflare shows.",
    help: "Create an API token under R2 in the Cloudflare dashboard. It shows the access key and the secret once."
  },
  [Provider.BACKBLAZE_B2]: {
    label: "Backblaze B2",
    called: "Backblaze B2",
    endpoint: "",
    region: "us-west-004",
    addressing: Addressing.PATH,
    ask: [Ask.ENDPOINT],
    sample: "s3.us-west-004.backblazeb2.com",
    hint: "Backblaze shows it with your bucket, as Endpoint.",
    help: "Create an application key on the Backblaze site. The master key does not work here."
  },
  [Provider.WASABI]: {
    label: "Wasabi",
    called: "Wasabi",
    endpoint: "https://s3.{region}.wasabisys.com",
    region: "us-east-1",
    addressing: Addressing.PATH,
    ask: [Ask.REGION],
    sample: "https://",
    hint: "",
    help: "Create an access key in the Wasabi console. The region is the one your bucket is in."
  },
  [Provider.MINIO]: {
    label: "MinIO",
    called: "MinIO",
    endpoint: "",
    region: "us-east-1",
    addressing: Addressing.PATH,
    ask: [Ask.ENDPOINT],
    sample: "http://nas.local:9000",
    hint: "",
    help: "Create an access key in the MinIO console, or ask whoever runs the server."
  },
  [Provider.GARAGE]: {
    label: "Garage",
    called: "Garage",
    endpoint: "",
    region: "garage",
    addressing: Addressing.PATH,
    ask: [Ask.ENDPOINT],
    sample: "http://nas.local:3900",
    hint: "",
    help: "Create a key with “garage key create”, or ask whoever runs the server."
  },
  [Provider.CUSTOM]: {
    label: "Other S3",
    called: "The server",
    endpoint: "",
    region: "us-east-1",
    addressing: Addressing.PATH,
    ask: [Ask.ENDPOINT, Ask.REGION],
    sample: "https://s3.example.com",
    hint: "",
    help: "Any storage that speaks S3. Ask whoever provides it for the address, the region and a key."
  }
} as const satisfies Record<Provider, Preset>

/** The host that Backblaze shows. Its region is part of it. */
export const BackblazeHost = { START: "s3.", END: ".backblazeb2.com" } as const

/** The words of the form that are not about one provider. */
export const RemoteText = {
  BUCKET_HINT: "Leave empty to see all. If your key is for certain buckets only, enter their names.",
  KEEP: "Stored. Leave empty to keep it",
  ADVANCED: "Advanced",
  CONNECT: "Connect",
  SAVE: "Save",
  CONNECTING: "Connecting…",
  ANYWAY: "Save Anyway",
  WELCOME_TITLE: "Welcome to Find3r",
  WELCOME:
    "Find3r shows the files in cloud storage you already have, such as Amazon S3, Cloudflare R2, Backblaze B2 or Wasabi. It comes with no storage of its own.",
  ADD: "Add Remote…",
  LIST_DENIED: "This key may not list buckets.",
  NAME_BUCKET: "Add Bucket Names…"
} as const

/** What a failed connection means for whoever fills in the form. `{provider}` is `called`, `{host}` the address. */
export const ConnectAdvice = {
  [ProviderReason.INVALID_CREDENTIAL]: {
    web: "{provider} did not accept this key. Copy both parts again.",
    desktop: "{provider} did not accept this key. Copy both parts again."
  },
  [ProviderReason.UNREACHABLE]: {
    web: "The computer that runs Find3r could not reach {host}. Check the address.",
    desktop: "Find3r could not reach {host}. Check the address and your internet connection."
  },
  [ProviderReason.TIMEOUT]: {
    web: "{host} took too long to answer. Check the address, or try again.",
    desktop: "{host} took too long to answer. Check the address, or try again."
  },
  [ProviderReason.WRONG_REGION]: {
    web: "Your bucket is in another region. Check the region.",
    desktop: "Your bucket is in another region. Check the region."
  },
  [ProviderReason.CLOCK_SKEW]: {
    web: "The clock of the computer that runs Find3r is wrong. Set it, and try again.",
    desktop: "This computer’s clock is wrong. Set the right time, and try again."
  }
} as const satisfies Partial<Record<ProviderReason, Readonly<Record<"web" | "desktop", string>>>>

export const RemoteState = {
  READY: "ready",
  /** The stored document could not be decoded or unsealed. It is shown, never skipped or overwritten. */
  BROKEN: "broken"
} as const
export type RemoteState = ValueOf<typeof RemoteState>

export const RemoteWarning = {
  /** Plain HTTP to a host other than loopback exposes object bytes to the network. */
  PLAIN_HTTP: "plain-http"
} as const
export type RemoteWarning = ValueOf<typeof RemoteWarning>

/** What is known about one conditional header on one bucket. Only a refused false condition proves support. */
export const GuardState = { PROVEN: "proven", UNSUPPORTED: "unsupported", UNKNOWN: "unknown" } as const
export type GuardState = ValueOf<typeof GuardState>

export const RemoteLimit = { NAME: 100, BUCKET: 200, ACCESS_KEY: 256, SECRET_KEY: 1024, SESSION_TOKEN: 8192 } as const
