import { Layer, Schema } from "effect"
import { UiRpc } from "effect/ui"

import { FinderClient } from "@/client/adapter/finder.adapter"
import { WebRpc } from "@/shared/dto/finder.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

const target = { group: WebRpc, client: FinderClient } as const

export class StatusQuery extends UiRpc.QueryService<StatusQuery>()("find3r/StatusQuery", {
  ...target,
  // A new socket can belong to a new deployment. Only the cache key changes.
  args: { epoch: Schema.Int },
  request: () => ({}),
  tag: "AppStatus",
  staleTime: "1 hour"
}) {}

export class RemoteQuery extends UiRpc.QueryService<RemoteQuery>()("find3r/RemoteQuery", {
  ...target,
  tag: "RemoteList",
  staleTime: "1 minute"
}) {}

/**
 * `edition` counts how often the remote was saved here. It is no part of the request, but gives each setting an entry of
 * its own, so that nobody sees the buckets of another credential while the new ones are on their way.
 */
const bucketOf = {
  args: { remoteId: RemoteId, edition: Schema.Int },
  request: ({ remoteId }: { readonly remoteId: RemoteId }) => ({ payload: { remoteId } })
}

export class BucketQuery extends UiRpc.QueryService<BucketQuery>()("find3r/BucketQuery", {
  ...target,
  ...bucketOf,
  tag: "BucketList",
  staleTime: "1 minute"
}) {}

/** What `BucketQuery` answered the last time, also before a restart. Shown while it is on its way. */
export class BucketCopyQuery extends UiRpc.QueryService<BucketCopyQuery>()("find3r/BucketCopyQuery", {
  ...target,
  ...bucketOf,
  tag: "BucketRecall",
  staleTime: "1 minute"
}) {}

export class SaveRemote extends UiRpc.CommandService<SaveRemote>()("find3r/SaveRemote", {
  ...target,
  tag: "RemoteSave",
  mode: "switch",
  invalidates: () => [RemoteQuery, BucketQuery, BucketCopyQuery]
}) {}

/** Asks the provider first, and saves only what works. */
export class ConnectRemote extends UiRpc.CommandService<ConnectRemote>()("find3r/ConnectRemote", {
  ...target,
  tag: "RemoteConnect",
  mode: "switch",
  invalidates: () => [RemoteQuery, BucketQuery, BucketCopyQuery]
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
  ConnectRemote.layer,
  RemoveRemote.layer
)
