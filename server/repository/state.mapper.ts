import { StateReason } from "@/shared/config/error.config"
import { StateError } from "@/shared/dto/error.dto"

import { FileReason, type FileError } from "../adapter/file.adapter"
import { KeyReason, type KeyError } from "../adapter/key.adapter"
import { StoreReason, type StoreError } from "../adapter/store.adapter"
import { VaultReason, type VaultError } from "../adapter/vault.adapter"

const fileReason = {
  [FileReason.READ]: StateReason.READ,
  [FileReason.WRITE]: StateReason.WRITE,
  [FileReason.EXISTS]: StateReason.WRITE,
  [FileReason.LOCKED]: StateReason.LOCKED,
  [FileReason.NAME]: StateReason.WRITE
} as const satisfies Record<FileError["reason"], StateReason>

const keyReason = {
  [KeyReason.UNAVAILABLE]: StateReason.KEY_UNAVAILABLE,
  [KeyReason.INVALID]: StateReason.KEY_INVALID,
  [KeyReason.REFUSED]: StateReason.WRITE
} as const satisfies Record<KeyError["reason"], StateReason>

const storeReason = {
  [StoreReason.READ]: StateReason.READ,
  [StoreReason.WRITE]: StateReason.WRITE,
  [StoreReason.EXISTS]: StateReason.WRITE,
  [StoreReason.CORRUPT]: StateReason.CORRUPT,
  [StoreReason.NEWER]: StateReason.NEWER
} as const satisfies Record<StoreError["reason"], StateReason>

const vaultFailure = {
  [VaultReason.LOCKED]: { reason: StateReason.KEY_MISSING, detail: "The master key has not been loaded." },
  [VaultReason.KEY_INVALID]: { reason: StateReason.KEY_INVALID, detail: "A master key must be 32 bytes." },
  [VaultReason.REJECTED]: { reason: StateReason.CORRUPT, detail: "Sealed data does not open with this key." }
} as const satisfies Record<VaultError["reason"], { readonly reason: StateReason; readonly detail: string }>

/** Adapter failures in the terms clients see. Adapters already leave content and absolute paths out of `detail`. */
export const FileToState = ({ detail, reason }: FileError) => new StateError({ reason: fileReason[reason], detail })

export const KeyToState = ({ detail, reason }: KeyError) => new StateError({ reason: keyReason[reason], detail })

export const StoreToState = ({ detail, reason }: StoreError) => new StateError({ reason: storeReason[reason], detail })

export const VaultToState = ({ reason }: VaultError) => new StateError(vaultFailure[reason])
