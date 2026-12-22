import { AppWarning, KeySourceName, WarningText } from "@/shared/config/app.config"
import { JobAction } from "@/shared/config/job.config"
import { RemoteState, RemoteWarning } from "@/shared/config/remote.config"
import type { Job } from "@/shared/dto/job.dto"
import type { Remote } from "@/shared/dto/remote.dto"
import type { AppStatus } from "@/shared/dto/status.dto"

import { SizeText } from "./format.usecase"
import { IsActive } from "./job.usecase"
import { IsPlain, WarningOf } from "./remote.usecase"
import { UploadPhase, type FinderModel, type Upload } from "./state.usecase"

export interface Notice {
  /** Fits a status bar. */
  readonly short: string
  readonly full: string
}

const short = {
  [AppWarning.KEY_BESIDE_DATA]: "Key stored beside the data",
  [AppWarning.KEYCHAIN_UNAVAILABLE]: "Key stored in a file",
  [AppWarning.NO_PASSWORD]: "No password set"
} as const satisfies Record<AppWarning, string>

const source = {
  [KeySourceName.ENV_FILE]: "The master key comes from the file named by FIND3R_MASTER_KEY_FILE.",
  [KeySourceName.ENV]: "The master key comes from FIND3R_MASTER_KEY.",
  [KeySourceName.DATA_FILE]: "The master key is master.key in the data directory.",
  [KeySourceName.KEYCHAIN]: "The master key is in the macOS Keychain."
} as const satisfies Record<KeySourceName, string>

/** What the user should know about the open remote and this installation, the most pressing first. */
export const NoticeOf = (status: AppStatus | null, remote: Remote | undefined): ReadonlyArray<Notice> => {
  const plain = remote?.state === RemoteState.READY && IsPlain(remote.setting)
  return [
    ...(plain ? [{ short: "Unencrypted connection", full: WarningOf[RemoteWarning.PLAIN_HTTP] }] : []),
    ...(status?.warning ?? []).map((one) => ({
      short: short[one],
      full:
        one === AppWarning.NO_PASSWORD || !status ? WarningText[one] : `${source[status.keySource]} ${WarningText[one]}`
    }))
  ]
}

const working: ReadonlySet<Upload["phase"]> = new Set([UploadPhase.WAITING, UploadPhase.SENDING, UploadPhase.TAKEN])

export interface Activity {
  readonly upload: ReadonlyArray<Upload>
  readonly job: ReadonlyArray<Job>
}

/**
 * Everything under way, each once. The server lists an upload of this window as a job under the same id. This window
 * knows more about it while it is sending; once the server says it wants the file again, only the server can go on.
 */
export const ActivityOf = ({ job, upload }: Pick<FinderModel, "job" | "upload">): Activity => {
  const cut = new Set(job.filter(({ action }) => action.includes(JobAction.RESELECT)).map(({ jobId }) => jobId))
  const own = upload.filter(({ phase, uploadId }) => IsSending(phase) || !cut.has(uploadId))
  const known = new Set(own.map(({ uploadId }) => uploadId))
  return { upload: own, job: job.filter(({ jobId }) => !known.has(jobId)) }
}

export const IsSending = (phase: Upload["phase"]) => working.has(phase)

/** How many things are not finished yet, for the toolbar. */
export const BusyCount = (model: Pick<FinderModel, "job" | "upload">) => {
  const { job, upload } = ActivityOf(model)
  return job.filter(IsActive).length + upload.filter(({ phase }) => IsSending(phase)).length
}

export const UploadLine = ({ detail, phase, sent, size }: Pick<Upload, "detail" | "phase" | "sent" | "size">): string =>
  ({
    [UploadPhase.WAITING]: "Waiting for its turn",
    [UploadPhase.SENDING]: `${SizeText(sent)} of ${SizeText(size)}`,
    [UploadPhase.TAKEN]: "This name is already taken. What should happen?",
    [UploadPhase.DONE]: `Uploaded · ${SizeText(size)}`,
    [UploadPhase.SKIPPED]: "Skipped, the existing file stays",
    [UploadPhase.FAILED]: detail ?? "The upload failed",
    [UploadPhase.CANCELED]: "Canceled"
  })[phase]
