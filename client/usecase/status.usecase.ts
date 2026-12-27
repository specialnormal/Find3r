import { AppWarning, KeySourceName, WarningText } from "@/shared/config/app.config"
import { JobAction } from "@/shared/config/job.config"
import { RemoteState, RemoteWarning } from "@/shared/config/remote.config"
import type { ValueOf } from "@/shared/config/value.config"
import type { Job } from "@/shared/dto/job.dto"
import type { Remote } from "@/shared/dto/remote.dto"
import type { AppStatus } from "@/shared/dto/status.dto"

import { SizeText } from "./format.usecase"
import { IsActive } from "./job.usecase"
import { WaitState } from "./pane.usecase"
import { IsPlain, WarningOf } from "./remote.usecase"
import { ActivePane, CheckState, UploadPhase, type FinderModel, type Upload } from "./state.usecase"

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
  [KeySourceName.KEYCHAIN]: "The master key is in the system's password store."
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

export const PageChanged = ({ page, status, online }: Pick<FinderModel, "page" | "status" | "online">) =>
  online &&
  page !== null &&
  status !== null &&
  (page.version !== status.version ||
    (page.pageBuild !== undefined && status.pageBuild !== undefined && page.pageBuild !== status.pageBuild))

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

const unmoved =
  "The server did not answer, so the rows are as they were, and nothing can be done with the selection yet."
/** What the server left unanswered, for the status bar. */
export const LostText = {
  FILTER: { short: "Filter not applied", full: unmoved },
  ORDER: { short: "Order not applied", full: unmoved },
  CHECK: {
    short: "Selection not checked",
    full: "The server did not say whether the selected items are still there, so nothing can be done with them yet."
  }
} as const
export type LostText = ValueOf<typeof LostText>

/** The rows come first: once they have moved, the selection is checked anew. */
export const LostOf = (model: FinderModel): LostText | null => {
  const { listing, sought, wait } = ActivePane(model) ?? {}
  if (wait?.state === WaitState.LOST) {
    return sought?.filter === listing?.arrangement.filter ? LostText.ORDER : LostText.FILTER
  }
  return model.check?.state === CheckState.LOST ? LostText.CHECK : null
}
