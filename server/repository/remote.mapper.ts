import { Option, Schema } from "effect"

import { DataPath } from "@/shared/config/app.config"
import { Credential, RemoteId, RemoteSetting } from "@/shared/dto/remote.dto"

import { Sealed } from "../adapter/vault.adapter"

/** `DATA_DIR/remote/<id>.json`. A new version of this shape needs a new number and a decoder for the old one. */
export const RemoteDocument = Schema.Struct({
  version: Schema.tag(1),
  setting: RemoteSetting,
  /** `CredentialText`, sealed for `SealContext`. Null while the remote has no credential. */
  credential: Schema.NullOr(Sealed)
})
export interface RemoteDocument extends Schema.Schema.Type<typeof RemoteDocument> {}

export const RemoteText = Schema.fromJsonString(RemoteDocument, { space: 2 })
export const CredentialText = Schema.fromJsonString(Credential)

const suffix = ".json"
const decodeId = Schema.decodeUnknownOption(RemoteId)

export const RemoteFile = (remoteId: RemoteId) => `${DataPath.REMOTE}/${remoteId}${suffix}`

/** None for a file that no remote could have written, such as `.DS_Store`. */
export const FileRemote = (name: string): Option.Option<RemoteId> =>
  name.endsWith(suffix) ? decodeId(name.slice(0, -suffix.length)) : Option.none()

/** The UUID has a fixed length, so two pairs never give the same text. */
export const SealContext = ({ endpoint, id }: RemoteSetting) => `${id}|${endpoint}`
