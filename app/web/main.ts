import { Effect, Layer } from "effect"
import { FetchHttpClient, type HttpClient } from "effect/http"
import type { KeyValueStore } from "effect/persistence"
import { Component, Query } from "effect/ui"
import { BrowserHost } from "effect/ui/html"
import { Toaster } from "effect/ui/kit"

import { ConnectionLayer, type Connection } from "@/client/adapter/connection.adapter"
import { ContentLayer, type Content } from "@/client/adapter/content.adapter"
import { FaultLayer, FaultLoggerLayer } from "@/client/adapter/fault.adapter"
import { FinderClientLayer, type FinderClient } from "@/client/adapter/finder.adapter"
import { StoreFrom } from "@/client/adapter/store.adapter"
import { FaultRepositoryFrom } from "@/client/repository/fault.repository"
import { JobRepositoryLayer } from "@/client/repository/job.repository"
import { ListingRepositoryLayer } from "@/client/repository/listing.repository"
import { LookRepositoryLayer } from "@/client/repository/look.repository"
import { ObjectRepositoryLayer } from "@/client/repository/object.repository"
import { PlaceRepositoryLayer } from "@/client/repository/place.repository"
import { RemoteRepositoryLayer } from "@/client/repository/remote.repository"
import { ConnectionRepositoryLayer, SessionRepositoryLayer } from "@/client/repository/session.repository"
import { SettingRepositoryLayer } from "@/client/repository/setting.repository"
import { DescribeUpload, UploadRepositoryLayer } from "@/client/repository/upload.repository"
import { WatchFaultLayer } from "@/client/usecase/fault.usecase"
import { Finder } from "@/client/usecase/finder.usecase"
import { Notify, RecallDesk, Reconnect, SaveLook, SaveObject, SavePlace } from "@/client/usecase/order.usecase"
import { CheckSession, Login, Logout, Session } from "@/client/usecase/session.usecase"
import { SendUpload } from "@/client/usecase/upload.usecase"

import { MakeApp } from "./controller/app.controller"
import { Workspace } from "./controller/workspace.controller"

/** What lies outside the page. The entrypoint brings the server and the browser, the tests bring twins in memory. */
export interface Outside {
  readonly content: Layer.Layer<Content | HttpClient.HttpClient>
  readonly socket: Layer.Layer<FinderClient | Connection>
  /** Outlives the window. */
  readonly look: Layer.Layer<KeyValueStore.KeyValueStore>
  /** Belongs to one window. */
  readonly place: Layer.Layer<KeyValueStore.KeyValueStore>
}

/** The whole app: the login page, and the window for as long as the session lasts. */
export const Assemble = ({ content, look, place, socket }: Outside) => {
  const account = SessionRepositoryLayer.pipe(Layer.provide(content))
  const connection = ConnectionRepositoryLayer
  const desk = Layer.merge(
    LookRepositoryLayer.pipe(Layer.provide(look)),
    PlaceRepositoryLayer.pipe(Layer.provide(place))
  )
  /** Everything that talks over the socket. A new window gets a new socket and forgets every earlier answer. */
  const window = Layer.mergeAll(
    Query.layer(),
    RemoteRepositoryLayer,
    SettingRepositoryLayer,
    ListingRepositoryLayer,
    JobRepositoryLayer,
    ObjectRepositoryLayer,
    Reconnect.layer.pipe(Layer.provideMerge(connection)),
    DescribeUpload.layer,
    SendUpload.layer.pipe(Layer.provide(UploadRepositoryLayer)),
    Layer.mergeAll(RecallDesk.layer, SaveLook.layer, SavePlace.layer).pipe(Layer.provide(desk)),
    Notify.layer,
    SaveObject.layer.pipe(Layer.provide(account))
  ).pipe(Layer.provide(socket), Layer.provide(content))
  const Window = Component.provide(Workspace, [Finder, window])
  return MakeApp((h) => Window(h, { key: "window" })).pipe(
    Component.provide([
      Session,
      Toaster.layer,
      Layer.mergeAll(CheckSession.layer, Login.layer, Logout.layer).pipe(Layer.provide(account))
    ])
  )
}

const MainLayer = Layer.suspend(() => {
  const container = document.getElementById("app")
  if (!container) return Layer.empty
  const socket = FinderClientLayer.pipe(Layer.provideMerge(ConnectionLayer))
  const App = Assemble({
    content: ContentLayer.pipe(Layer.provideMerge(FetchHttpClient.layer)),
    socket,
    look: StoreFrom(() => localStorage),
    place: StoreFrom(() => sessionStorage)
  })
  return BrowserHost.mount(App, {}, container).pipe(
    Layer.provide(FaultLoggerLayer),
    // First, so that it hears a defect of the first drawing.
    Layer.provide(WatchFaultLayer.pipe(Layer.provide(FaultRepositoryFrom(socket)))),
    Layer.provide(FaultLayer)
  )
})

// The tests take the assembly from here and have no page to start it in.
if ("document" in globalThis) Effect.runFork(Layer.launch(MainLayer))
