import { Schema } from "effect"

import { ReportState } from "@/shared/config/report.config"
import { SettingPlaceText, SettingText } from "@/shared/config/setting.config"
import { UpdateState } from "@/shared/config/update.config"
import type { ValueOf } from "@/shared/config/value.config"
import { Report } from "@/shared/dto/report.dto"
import { CacheStat } from "@/shared/dto/status.dto"
import { Update } from "@/shared/dto/update.dto"

import { SizeText } from "./format.usecase"

/** What Settings knows. The window asks at its start, because the sidebar tells of a newer version too. */
export const Setting = Schema.Struct({
  /** Null until the server has said. */
  update: Schema.NullOr(Update),
  /** The user pressed the button and waits. */
  checking: Schema.Boolean,
  updateProblem: Schema.NullOr(Schema.String),
  /** Null until the server has said. */
  report: Schema.NullOr(Report),
  reportProblem: Schema.NullOr(Schema.String),
  cache: Schema.NullOr(CacheStat),
  clearing: Schema.Boolean,
  cleared: Schema.Boolean,
  cacheProblem: Schema.NullOr(Schema.String)
})
export interface Setting extends Schema.Schema.Type<typeof Setting> {}

export const StartSetting: Setting = {
  update: null,
  checking: false,
  updateProblem: null,
  report: null,
  reportProblem: null,
  cache: null,
  clearing: false,
  cleared: false,
  cacheProblem: null
}

/** What stands at the foot of the sidebar. */
export const Offer = {
  /** That reports are sent, until the user has said something about it. */
  REPORT: "report",
  /** Whether to look for new versions, until the user has said. */
  ASK: "ask",
  AVAILABLE: "available"
} as const
export type Offer = ValueOf<typeof Offer>

/**
 * One thing at a time. The notice about reports comes first and at once, because nothing is reported before it was seen.
 * Nobody is asked about updates before there is something to look at: a question comes badly between a person and their
 * first files.
 */
export const OfferOf = ({ report, update }: Setting, hasRemote: boolean): Offer | null => {
  if (report?.notice) return Offer.REPORT
  if (!update?.enabled) return null
  if (update.automatic === null && hasRemote) return Offer.ASK
  return update.state === UpdateState.AVAILABLE ? Offer.AVAILABLE : null
}

export const VersionText = (version: string) => SettingText.VERSION.replace("{version}", version)
export const AvailableText = (version: string) => SettingText.AVAILABLE.replace("{version}", version)

/** What is known about newer versions, in a sentence. Null when there is nothing to say yet. */
export const UpdateText = ({ update, updateProblem }: Setting): string | null => {
  if (updateProblem !== null) return updateProblem
  if (!update) return null
  if (!update.enabled) return SettingPlaceText.OFF.web
  switch (update.state) {
    case UpdateState.AVAILABLE:
      return AvailableText(update.latest ?? "")
    case UpdateState.NEWEST:
      return SettingPlaceText.NEWEST.web
    case UpdateState.UNKNOWN:
      return SettingText.UNKNOWN
    case null:
      return null
  }
}

/** Whether anybody here can choose about reports. */
export const MayReport = ({ report }: Setting): boolean =>
  report === null || report.state === ReportState.ON || report.state === ReportState.OFF

/** Why nobody can choose about reports, or what went wrong. Null when there is nothing to say. */
export const ReportText = ({ report, reportProblem }: Setting): string | null => {
  if (reportProblem !== null) return reportProblem
  switch (report?.state) {
    case ReportState.OPERATOR:
      return SettingPlaceText.SILENT.web
    case ReportState.ABSENT:
      return SettingText.ABSENT
    default:
      return null
  }
}

/** What is known about the copies. It says that they are gone only when they are. */
export const CacheText = ({ cache, cacheProblem, cleared }: Setting): string | null => {
  if (cacheProblem !== null) return cacheProblem
  if (!cache) return null
  if (cache.size === null) return SettingText.UNUSED
  return cleared ? SettingText.CLEARED : SettingText.USED.replace("{size}", SizeText(cache.size))
}
