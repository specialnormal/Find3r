import { Context, Effect, Layer, type Stream } from "effect"
import { UiRpc } from "effect/ui"

import { FinderClient } from "@/client/adapter/finder.adapter"
import type { ListingExpired, SessionExpired } from "@/shared/dto/error.dto"
import { WebRpc } from "@/shared/dto/finder.dto"
import type { Listing, ListingId } from "@/shared/dto/listing.dto"

const target = { group: WebRpc, client: FinderClient } as const

export class OpenListing extends UiRpc.CommandService<OpenListing>()("find3r/OpenListing", {
  ...target,
  tag: "ListingOpen"
}) {}

export class LoadWindow extends UiRpc.CommandService<LoadWindow>()("find3r/LoadWindow", {
  ...target,
  tag: "ListingWindow"
}) {}

export class ArrangeListing extends UiRpc.CommandService<ArrangeListing>()("find3r/ArrangeListing", {
  ...target,
  tag: "ListingArrange",
  // Typing in the filter overtakes itself; only the last text matters.
  mode: "switch",
  runGroup: ["listingId"]
}) {}

export class LocateRow extends UiRpc.CommandService<LocateRow>()("find3r/LocateRow", {
  ...target,
  tag: "ListingLocate",
  mode: "switch"
}) {}

export class LoadMore extends UiRpc.CommandService<LoadMore>()("find3r/LoadMore", {
  ...target,
  tag: "ListingMore"
}) {}

export class RefreshListing extends UiRpc.CommandService<RefreshListing>()("find3r/RefreshListing", {
  ...target,
  tag: "ListingRefresh"
}) {}

export class CloseListing extends UiRpc.CommandService<CloseListing>()("find3r/CloseListing", {
  ...target,
  tag: "ListingClose"
}) {}

// Every answer is awaited, even one nobody needs any more: only its id lets the client free what the server holds.
export class FreezeSelection extends UiRpc.CommandService<FreezeSelection>()("find3r/FreezeSelection", {
  ...target,
  tag: "SelectionFreeze"
}) {}

export class ReleaseSelection extends UiRpc.CommandService<ReleaseSelection>()("find3r/ReleaseSelection", {
  ...target,
  tag: "SelectionRelease"
}) {}

/** Which of the named rows are listed. One question for all of them. */
export class CheckListing extends UiRpc.CommandService<CheckListing>()("find3r/CheckListing", {
  ...target,
  tag: "ListingCheck"
}) {}

export interface ListingRepositoryInterface {
  /** State now and after every change. The server loads further pages only while this runs. */
  readonly watch: (listingId: ListingId) => Stream.Stream<Listing, ListingExpired | SessionExpired | UiRpc.UiRpcError>
}

export class ListingRepository extends Context.Service<ListingRepository, ListingRepositoryInterface>()(
  "find3r/ListingRepository"
) {}

export const ListingRepositoryLayer = Layer.mergeAll(
  OpenListing.layer,
  LoadWindow.layer,
  ArrangeListing.layer,
  LocateRow.layer,
  LoadMore.layer,
  RefreshListing.layer,
  CloseListing.layer,
  FreezeSelection.layer,
  ReleaseSelection.layer,
  CheckListing.layer,
  Layer.effect(
    ListingRepository,
    Effect.map(FinderClient, (client) => ({
      watch: (listingId) => UiRpc.wrapStream(client.ListingWatch({ listingId }))
    }))
  )
)
