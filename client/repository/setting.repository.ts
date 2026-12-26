import { Layer } from "effect"
import { UiRpc } from "effect/ui"

import { FinderClient } from "@/client/adapter/finder.adapter"
import { WebRpc } from "@/shared/dto/finder.dto"

const target = { group: WebRpc, client: FinderClient, mode: "switch" } as const

export class RecallUpdate extends UiRpc.CommandService<RecallUpdate>()("find3r/RecallUpdate", {
  ...target,
  tag: "UpdateRecall"
}) {}

export class CheckUpdate extends UiRpc.CommandService<CheckUpdate>()("find3r/CheckUpdate", {
  ...target,
  tag: "UpdateCheck"
}) {}

export class ChooseUpdate extends UiRpc.CommandService<ChooseUpdate>()("find3r/ChooseUpdate", {
  ...target,
  tag: "UpdateChoose"
}) {}

export class RecallReport extends UiRpc.CommandService<RecallReport>()("find3r/RecallReport", {
  ...target,
  tag: "ReportRecall"
}) {}

export class ShowReport extends UiRpc.CommandService<ShowReport>()("find3r/ShowReport", {
  ...target,
  tag: "ReportShow"
}) {}

export class ChooseReport extends UiRpc.CommandService<ChooseReport>()("find3r/ChooseReport", {
  ...target,
  tag: "ReportChoose"
}) {}

export class StatCache extends UiRpc.CommandService<StatCache>()("find3r/StatCache", {
  ...target,
  tag: "CacheStat"
}) {}

export class ClearCache extends UiRpc.CommandService<ClearCache>()("find3r/ClearCache", {
  ...target,
  tag: "CacheClear"
}) {}

export const SettingRepositoryLayer = Layer.mergeAll(
  RecallUpdate.layer,
  CheckUpdate.layer,
  ChooseUpdate.layer,
  RecallReport.layer,
  ShowReport.layer,
  ChooseReport.layer,
  StatCache.layer,
  ClearCache.layer
)
