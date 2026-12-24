import { Option, Schema } from "effect"

import { DataPath } from "@/shared/config/app.config"
import { Credential, RemoteId, RemoteSetting } from "@/shared/dto/remote.dto"

import { Sealed } from "../adapter/vault.adapter"

/** Drawn anew whenever the remote is made or leads somewhere else, so that nothing kept for the old one fits it. */
export const RemoteScope = Schema.String.check(Schema.isUUID())

/**
 * A remote as it lies in `find3r.db`, sealed as a whole for `DocumentContext`. A new version of this shape needs a new
 * number and a decoder for the old one.
 */
export const RemoteDocument = Schema.Struct({
  version: Schema.tag(2),
  setting: RemoteSetting,
  /** `CredentialText`, sealed for `SealContext`. Null while the remote has no credential. */
  credential: Schema.NullOr(Sealed),
  scope: RemoteScope
})
export interface RemoteDocument extends Schema.Schema.Type<typeof RemoteDocument> {}

/** `DATA_DIR/remote/<id>.json` of a version before 0.4, where only the credential was sealed. */
const FormerDocument = Schema.Struct({
  version: Schema.tag(1),
  setting: RemoteSetting,
  credential: Schema.NullOr(Sealed)
})

export const RemoteText = Schema.fromJsonString(RemoteDocument)
export const SealedText = Schema.fromJsonString(Sealed)
export const CredentialText = Schema.fromJsonString(Credential)
const FormerText = Schema.fromJsonString(FormerDocument, { space: 2 })

const suffix = ".json"
export const DecodeRemoteId = Schema.decodeUnknownOption(RemoteId)

export const RemoteFile = (remoteId: RemoteId) => `${DataPath.REMOTE}/${remoteId}${suffix}`
export const IsRemoteFile = (name: string) => name.endsWith(suffix)

/** None for a file that no remote could have written, such as `.DS_Store`. */
export const FileRemote = (name: string): Option.Option<RemoteId> =>
  IsRemoteFile(name) ? DecodeRemoteId(name.slice(0, -suffix.length)) : Option.none()

/** The UUID has a fixed length, so two pairs never give the same text. */
export const SealContext = ({ endpoint, id }: RemoteSetting) => `${id}|${endpoint}`
/** No id begins like this, so a credential never passes for a document. */
export const DocumentContext = (remoteId: RemoteId) => `document|${remoteId}`

/** A damaged file stays what it is. Its remote is then shown as broken, as it was before. */
export const FormerToText = (text: string, scope: string): string =>
  Option.match(Schema.decodeOption(FormerText)(text), {
    onNone: () => text,
    onSome: ({ credential, setting }) => Schema.encodeSync(RemoteText)({ version: 2, setting, credential, scope })
  })
