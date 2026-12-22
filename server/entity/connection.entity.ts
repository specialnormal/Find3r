import type { Addressing } from "@/shared/config/remote.config"
import type { Credential, RemoteId } from "@/shared/dto/remote.dto"

/** Everything needed to call one remote. Holds redacted secrets, so never log, store or return it. */
export interface Connection {
  readonly remoteId: RemoteId
  readonly endpoint: string
  /** The configured region. The S3 adapter learns a different one by itself. */
  readonly region: string
  readonly addressing: Addressing
  readonly credential: Credential
}
