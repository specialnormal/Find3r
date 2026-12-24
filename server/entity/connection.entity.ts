import { AmazonHost, CloudflareHost, Provider, type Addressing } from "@/shared/config/remote.config"
import type { ValueOf } from "@/shared/config/value.config"
import { NormalKey } from "@/shared/dto/key.dto"
import type { Credential, RemoteId } from "@/shared/dto/remote.dto"

/** Everything needed to call one remote. Holds redacted secrets, so never log, store or return it. */
export interface Connection {
  readonly remoteId: RemoteId
  /** What the user calls it. The endpoint may tell more, see `IsCloudflare`. */
  readonly provider: Provider
  readonly endpoint: string
  /** The configured region. The S3 adapter learns a different one by itself. */
  readonly region: string
  readonly addressing: Addressing
  readonly credential: Credential
  /** Changes whenever the remote leads somewhere else or as somebody else. A remote that is not saved yet has none. */
  readonly scope?: string
}

/** What tells the kind of server. An address in an older journal has no provider. */
export interface ServerKind {
  readonly endpoint: string
  readonly provider?: Provider
}

const hostOf = (endpoint: string) => new URL(endpoint).hostname.replace(/\.$/, "")

/**
 * Whether the server is Cloudflare R2. The host decides for a remote that was saved as another kind, and the setting
 * decides for R2 behind a proxy, whose host says nothing.
 */
export const IsCloudflare = ({ endpoint, provider }: ServerKind): boolean =>
  provider === Provider.CLOUDFLARE_R2 || hostOf(endpoint).endsWith(CloudflareHost)

/** Whether the server is Amazon S3, told in the same way. */
const isAmazon = ({ endpoint, provider }: ServerKind): boolean =>
  provider === Provider.AWS || AmazonHost.some((host) => hostOf(endpoint).endsWith(host))

/** How a server answers metadata beyond ASCII. */
export const WordForm = {
  /** As it was sent. What looks like an encoded word is the user's own text. */
  NONE: "none",
  /** Cloudflare R2: RFC 2047 words of the text. */
  TEXT: "text",
  /** Amazon: RFC 2047 words of the sent bytes, each taken for a Latin-1 letter. */
  LATIN: "latin"
} as const
export type WordForm = ValueOf<typeof WordForm>

/** The host goes first: an official host tells more than a setting. */
export const WordFormOf = (server: ServerKind): WordForm => {
  if (hostOf(server.endpoint).endsWith(CloudflareHost)) return WordForm.TEXT
  if (isAmazon({ endpoint: server.endpoint })) return WordForm.LATIN
  if (IsCloudflare(server)) return WordForm.TEXT
  return isAmazon(server) ? WordForm.LATIN : WordForm.NONE
}

/**
 * What makes a key one object on this server: equal text means the same object. R2 takes all spellings of one Unicode
 * text for one key. Everywhere else a key is its bytes. Never send the result: it is for comparing alone.
 */
export const KeyIdentity = (server: ServerKind): ((key: string) => string) =>
  IsCloudflare(server) ? NormalKey : (key) => key
