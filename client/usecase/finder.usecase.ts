import { Effect, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, Subscription } from "effect/ui"
import { HtmlSubscription } from "effect/ui/html"

import { RemindInterval } from "@/client/config/finder.config"
import { JobRepository } from "@/client/repository/job.repository"
import { ListingRepository } from "@/client/repository/listing.repository"
import { RemoteQuery, StatusQuery } from "@/client/repository/remote.repository"
import { ConnectionRepository } from "@/client/repository/session.repository"
import { type ListingId } from "@/shared/dto/listing.dto"

import { ClaimsKey } from "./action.usecase"
import { FailureText } from "./failure.usecase"
import { ResolveShortcut } from "./keyboard.usecase"
import { RecallDesk } from "./order.usecase"
import { LiveListing } from "./pane.usecase"
import { AskReport, AskUpdate, Reduce } from "./reduce.usecase"
import { Session, SessionMessage } from "./session.usecase"
import { FinderMessage, FinderModel, StartModel } from "./state.usecase"

const connection = Subscription.make(
  "connection",
  Stream.unwrap(Effect.map(ConnectionRepository, ({ change }) => Stream.map(change, FinderMessage.ChangedConnection)))
)

/** The server knows when a day has passed. This only reminds it, also in a window that is open for weeks. */
const look = Subscription.make(
  "look",
  Stream.map(Stream.tick(RemindInterval), () => FinderMessage.AskedUpdate({ due: true }))
)

/** Runs once per opened listing and socket. A lost socket ends it, and the next one starts it again. */
const watch = (epoch: number, listingId: ListingId) =>
  Subscription.make("listing", [epoch, listingId], () =>
    Stream.unwrap(
      Effect.map(ListingRepository, (repository) =>
        repository.watch(listingId).pipe(
          Stream.map((listing): FinderMessage => FinderMessage.ChangedListing({ listing })),
          Stream.catch((failure): Stream.Stream<FinderMessage> => {
            if (failure._tag === "ListingExpired") return Stream.succeed(FinderMessage.LostListing({ listingId }))
            return failure._tag === "SessionExpired" ? Stream.succeed(FinderMessage.Expired()) : Stream.empty
          })
        )
      )
    )
  )

const feed = (epoch: number) =>
  Subscription.make("job", epoch, () =>
    Stream.unwrap(
      Effect.map(JobRepository, (repository) =>
        repository.feed.pipe(
          Stream.map((job): FinderMessage => FinderMessage.ChangedJob({ job })),
          Stream.catch((failure): Stream.Stream<FinderMessage> => {
            if (failure._tag === "SessionExpired") return Stream.succeed(FinderMessage.Expired())
            return failure._tag === "StateError"
              ? Stream.succeed(FinderMessage.Failed({ text: "Jobs cannot be shown.", detail: failure.detail }))
              : Stream.empty
          })
        )
      )
    )
  )

/** The Finder window without its looks. The views read it and send it messages; they decide nothing themselves. */
export const Finder = Component.define({
  name: "Finder",
  model: FinderModel,
  message: FinderMessage,
  reads: { session: Session },
  queries: {
    remote: {
      query: RemoteQuery,
      args: () => ({}),
      onChange: (result) => {
        if (AsyncResult.isFailure(result)) {
          const failure = AsyncResult.error(result)
          if (failure._tag === "None") return
          return failure.value._tag === "SessionExpired"
            ? FinderMessage.Expired()
            : FinderMessage.FailedRemote({ text: FailureText(failure.value) })
        }
        return AsyncResult.isSuccess(result) ? FinderMessage.ChangedRemote({ remote: result.value }) : undefined
      }
    },
    status: {
      query: StatusQuery,
      args: ({ model }) => ({ epoch: model.epoch }),
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? FinderMessage.ChangedStatus({ status: result.value }) : undefined
    }
  },
  shares: {
    value: ({ model }) => model,
    receives: [
      "Expired",
      "ChosePlace",
      "Acted",
      "Stepped",
      "Typed",
      "ClickedRow",
      "OpenedRow",
      "PointedRow",
      "PointedBlank",
      "ClickedBlank",
      "Scrolled",
      "Measured",
      "ChangedSort",
      "PickedSort",
      "PickedOrder",
      "PickedGroup",
      "PickedIconSize",
      "PickedItemInfo",
      "PickedDetail",
      "ChangedSearch",
      "ChangedScope",
      "AskedMore",
      "AskedCheck",
      "AskedRetry",
      "AskedReconnect",
      "HeldCopy",
      "DraggedRow",
      "EndedDrag",
      "DroppedRow",
      "ConfirmedJob",
      "ActedOnJob",
      "AnsweredJob",
      "ToggledPanel",
      "DraftedName",
      "SubmittedName",
      "CanceledRename",
      "SubmittedFolder",
      "PickedFile",
      "AnsweredUpload",
      "CanceledUpload",
      "DismissedUpload",
      "AskedRemote",
      "AskedRemove",
      "SavedRemote",
      "ConfirmedRemove",
      "AskedUpdate",
      "ChoseUpdate",
      "SawReport",
      "ChoseReport",
      "AskedClear",
      "ClosedSheet",
      "ClosedLook",
      "ClosedInfo",
      "ClosedOption"
    ]
  },
  restore: false
}).make({
  init: ($) => $.set(StartModel).run(RecallDesk.make(), AskUpdate(), AskReport()),
  update: ($, message) => {
    if (message._tag === "Expired") return $.send(Session, SessionMessage.Expired())
    const [model, order] = Reduce($.model, message)
    const next = $.set(model).run(...order)
    // A refused upgrade looks the same as a dead server. Asking over HTTP tells which one it is.
    return message._tag === "ChangedConnection" && !message.online
      ? next.send(Session, SessionMessage.RequestedCheck())
      : next
  },
  subscriptions: ({ model }) => [
    HtmlSubscription.onDocument(
      "keydown",
      (press) => {
        if (press.editable || press.modal || press.composing || press.defaultPrevented) return
        const intent = ResolveShortcut(press)
        return intent?._tag === "Act" && ClaimsKey(model, intent.action)
          ? FinderMessage.Acted({ action: intent.action })
          : undefined
      },
      { preventDefault: true }
    ),
    connection,
    ...(model.setting.update?.automatic === true ? [look] : []),
    feed(model.epoch),
    ...model.pane.flatMap((pane) => {
      const listing = LiveListing(pane)
      return listing ? [watch(model.epoch, listing.listingId)] : []
    })
  ]
})
