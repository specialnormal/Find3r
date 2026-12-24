import { Layer } from "effect"
import { UiRpc } from "effect/ui"

import { FinderClient } from "@/client/adapter/finder.adapter"
import { WebRpc } from "@/shared/dto/finder.dto"

const target = { group: WebRpc, client: FinderClient } as const

export class StatusQuery extends UiRpc.QueryService<StatusQuery>()("find3r/StatusQuery", {
  ...target,
  tag: "AppStatus",
  staleTime: "1 hour"
}) {}

export class RemoteQuery extends UiRpc.QueryService<RemoteQuery>()("find3r/RemoteQuery", {
  ...target,
  tag: "RemoteList",
  staleTime: "1 minute"
}) {}

export class BucketQuery extends UiRpc.QueryService<BucketQuery>()("find3r/BucketQuery", {
  ...target,
  tag: "BucketList",
  staleTime: "1 minute"
}) {}

/** What `BucketQuery` answered the last time, also before a restart. Shown while it is on its way. */
export class BucketCopyQuery extends UiRpc.QueryService<BucketCopyQuery>()("find3r/BucketCopyQuery", {
  ...target,
  tag: "BucketRecall",
  staleTime: "1 minute"
}) {}

export class SaveRemote extends UiRpc.CommandService<SaveRemote>()("find3r/SaveRemote", {
  ...target,
  tag: "RemoteSave",
  mode: "switch",
  invalidates: () => [RemoteQuery, BucketQuery, BucketCopyQuery]
}) {}

export class TestRemote extends UiRpc.CommandService<TestRemote>()("find3r/TestRemote", {
  ...target,
  tag: "RemoteTest",
  mode: "switch"
}) {}

export class RemoveRemote extends UiRpc.CommandService<RemoveRemote>()("find3r/RemoveRemote", {
  ...target,
  tag: "RemoteRemove",
  mode: "switch",
  invalidates: () => [RemoteQuery]
}) {}

export const RemoteRepositoryLayer = Layer.mergeAll(
  StatusQuery.layer,
  RemoteQuery.layer,
  BucketQuery.layer,
  BucketCopyQuery.layer,
  SaveRemote.layer,
  TestRemote.layer,
  RemoveRemote.layer
)
