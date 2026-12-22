import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { Component, Query } from "effect/ui"
import { BrowserHost } from "effect/ui/html"
import { Toaster } from "effect/ui/kit"

import { ConnectionLayer } from "@/client/adapter/connection.adapter"
import { ContentLayer } from "@/client/adapter/content.adapter"
import { FinderClientLayer } from "@/client/adapter/finder.adapter"
import { JobRepositoryLayer } from "@/client/repository/job.repository"
import { ListingRepositoryLayer } from "@/client/repository/listing.repository"
import { ObjectRepositoryLayer } from "@/client/repository/object.repository"
import { PlaceRepositoryLayer } from "@/client/repository/place.repository"
import { RemoteRepositoryLayer } from "@/client/repository/remote.repository"
import { ConnectionRepositoryLayer, SessionRepositoryLayer } from "@/client/repository/session.repository"
import { DescribeUpload, UploadRepositoryLayer } from "@/client/repository/upload.repository"
import { Finder } from "@/client/usecase/finder.usecase"
import { Notify, RecallDesk, SaveDesk, SaveObject } from "@/client/usecase/order.usecase"
import { CheckSession, Login, Logout, Session } from "@/client/usecase/session.usecase"
import { SendUpload } from "@/client/usecase/upload.usecase"

import { MakeApp } from "./controller/app.controller"
import { Workspace } from "./controller/workspace.controller"

const HttpLayer = ContentLayer.pipe(Layer.provideMerge(FetchHttpClient.layer))
const AccountLayer = SessionRepositoryLayer.pipe(Layer.provide(HttpLayer))
const DeskLayer = PlaceRepositoryLayer.pipe(Layer.provide(KeyValueStore.layerStorage(() => sessionStorage)))
const SocketLayer = FinderClientLayer.pipe(Layer.provideMerge(ConnectionLayer))

/** Everything that talks over the socket. A new window gets a new socket and forgets every earlier answer. */
const WindowLayer = Layer.mergeAll(
  Query.layer(),
  RemoteRepositoryLayer,
  ListingRepositoryLayer,
  JobRepositoryLayer,
  ObjectRepositoryLayer,
  ConnectionRepositoryLayer,
  DescribeUpload.layer,
  SendUpload.layer.pipe(Layer.provide(UploadRepositoryLayer)),
  Layer.mergeAll(RecallDesk.layer, SaveDesk.layer).pipe(Layer.provide(DeskLayer)),
  Notify.layer,
  SaveObject.layer.pipe(Layer.provide(AccountLayer))
).pipe(Layer.provide(SocketLayer), Layer.provide(HttpLayer))

const Window = Component.provide(Workspace, [Finder, WindowLayer])

const App = MakeApp((h) => Window(h, { key: "window" })).pipe(
  Component.provide([
    Session,
    Toaster.layer,
    Layer.mergeAll(CheckSession.layer, Login.layer, Logout.layer).pipe(Layer.provide(AccountLayer))
  ])
)

const MainLayer = Layer.suspend(() => {
  const container = document.getElementById("app")
  return container ? BrowserHost.mount(App, {}, container) : Layer.empty
})

Effect.runFork(Layer.launch(MainLayer))
