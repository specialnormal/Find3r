import { Context, Effect, Layer, Schema, type Stream } from "effect"
import { Command, UiRpc } from "effect/ui"

import { FinderClient } from "@/client/adapter/finder.adapter"
import { ListingLimit } from "@/shared/config/listing.config"
import { ListingExpired, RevisionStale, SessionExpired } from "@/shared/dto/error.dto"
import { WebRpc } from "@/shared/dto/finder.dto"
import { ObjectKey } from "@/shared/dto/key.dto"
import { ListingId, Revision, type Listing } from "@/shared/dto/listing.dto"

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

const LackLimit = {
  /** Up to so many windows it is cheaper to read all rows than to look for each key. */
  WINDOW: 4,
  /** Questions on their way at once. */
  QUESTION: 16
} as const

/** Which of these keys are not in one revision of a listing. */
export class LackRow extends Command.Service<LackRow>()("find3r/LackRow", {
  args: {
    listingId: ListingId,
    revision: Revision,
    /** How many rows that revision has. */
    rowCount: Schema.Int,
    key: Schema.Array(ObjectKey)
  },
  success: Schema.Array(ObjectKey),
  error: Schema.Union([ListingExpired, RevisionStale, SessionExpired, UiRpc.UiRpcError]),
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.map(FinderClient, (client) => ({ key, listingId, revision, rowCount }) => {
      const window = Math.ceil(rowCount / ListingLimit.WINDOW)
      const concurrency = LackLimit.QUESTION
      if (window <= LackLimit.WINDOW && window < key.length) {
        const offset = Array.from({ length: window }, (_, index) => index * ListingLimit.WINDOW)
        return Effect.forEach(
          offset,
          (start) => client.ListingWindow({ listingId, revision, offset: start, limit: ListingLimit.WINDOW }),
          { concurrency }
        ).pipe(
          Effect.map((page) => {
            const here = new Set<string>(page.flatMap(({ row }) => row.map((one) => one.key)))
            return key.filter((one) => !here.has(one))
          }),
          UiRpc.wrap
        )
      }
      return Effect.forEach(
        key,
        (one) => client.ListingLocate({ listingId, revision, seek: { _tag: "Key", key: one } }),
        { concurrency }
      ).pipe(
        Effect.map((position) => key.filter((_, index) => position[index]?.offset === null)),
        UiRpc.wrap
      )
    })
  )
}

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
  LackRow.layer,
  Layer.effect(
    ListingRepository,
    Effect.map(FinderClient, (client) => ({
      watch: (listingId) => UiRpc.wrapStream(client.ListingWatch({ listingId }))
    }))
  )
)
