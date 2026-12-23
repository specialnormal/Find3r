import { Context, Effect, Exit, Fiber, Layer, Option, type Stream } from "effect"
import { Command, UiRpc } from "effect/ui"

import { FinderClient } from "@/client/adapter/finder.adapter"
import { LateMillis } from "@/client/config/finder.config"
import type { ListingExpired, SessionExpired } from "@/shared/dto/error.dto"
import { WebRpc } from "@/shared/dto/finder.dto"
import type { Listing, ListingId, Manifest } from "@/shared/dto/listing.dto"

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

const freeze = UiRpc.schemas({ group: WebRpc, tag: "SelectionFreeze" })

/**
 * Only the answer names what the server keeps, so a freeze that nobody wants any more is waited for a little longer and
 * then freed. The next one starts after that: there is never more than one.
 */
export class FreezeSelection extends Command.Service<FreezeSelection>()("find3r/FreezeSelection", {
  args: freeze.args,
  success: freeze.success,
  error: freeze.error,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.map(FinderClient, (client) => {
      const drop = (asked: Fiber.Fiber<Manifest, unknown>) =>
        Effect.raceFirst(
          Effect.interruptible(Effect.asSome(Effect.exit(Fiber.join(asked)))),
          Effect.interruptible(Effect.as(Effect.sleep(LateMillis), Option.none()))
        ).pipe(
          Effect.flatMap((late) =>
            Option.isSome(late) && Exit.isSuccess(late.value)
              ? Effect.ignore(client.SelectionRelease({ manifestId: late.value.value.manifestId }))
              : Fiber.interrupt(asked)
          )
        )
      return (args) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.flatMap(Effect.forkChild(restore(UiRpc.wrap(client.SelectionFreeze(args)))), (asked) =>
            Effect.onInterrupt(restore(Fiber.join(asked)), () => drop(asked))
          )
        )
    })
  )
}

export class ReleaseSelection extends UiRpc.CommandService<ReleaseSelection>()("find3r/ReleaseSelection", {
  ...target,
  tag: "SelectionRelease"
}) {}

/** Which of the named rows are listed. One question for all of them, and a newer one takes the place of an older one. */
export class CheckListing extends UiRpc.CommandService<CheckListing>()("find3r/CheckListing", {
  ...target,
  tag: "ListingCheck",
  mode: "switch"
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
