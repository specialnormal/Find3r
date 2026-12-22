import { CloudflareHost, Provider, type Addressing } from "@/shared/config/remote.config"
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
}

/** What tells the kind of server. An address in an older journal has no provider. */
export interface ServerKind {
  readonly endpoint: string
  readonly provider?: Provider
}

/**
 * Whether the server is Cloudflare R2. The host decides for a remote that was saved as another kind, and the setting
 * decides for R2 behind a proxy, whose host says nothing.
 */
export const IsCloudflare = ({ endpoint, provider }: ServerKind): boolean =>
  provider === Provider.CLOUDFLARE_R2 || new URL(endpoint).hostname.replace(/\.$/, "").endsWith(CloudflareHost)

/**
 * What makes a key one object on this server: equal text means the same object. R2 takes all spellings of one Unicode
 * text for one key. Everywhere else a key is its bytes. Never send the result: it is for comparing alone.
 */
export const KeyIdentity = (server: ServerKind): ((key: string) => string) =>
  IsCloudflare(server) ? NormalKey : (key) => key
