import { homedir } from "node:os"
import { resolve } from "node:path"

import { BunCrypto, BunRuntime, BunStdio } from "@effect/platform-bun"
import { Cause, DateTime, Effect, Layer, Logger, Option, Runtime } from "effect"
import { RpcSerialization, RpcServer } from "effect/rpc"

import { CacheBunFrom } from "@/server/adapter/cache.bun.adapter"
import { CompressBunLayer } from "@/server/adapter/compress.bun.adapter"
import { DiskBunLayer } from "@/server/adapter/disk.bun.adapter"
import { File } from "@/server/adapter/file.adapter"
import { FileBunFrom } from "@/server/adapter/file.bun.adapter"
import { HostBun } from "@/server/adapter/host.bun.adapter"
import { KeyBunFrom } from "@/server/adapter/key.bun.adapter"
import { LinkLayer } from "@/server/adapter/link.adapter"
import { LinkHttpLayer } from "@/server/adapter/link.bun.adapter"
import { PlaceBunLayer } from "@/server/adapter/place.bun.adapter"
import { S3Layer } from "@/server/adapter/s3.adapter"
import { S3HttpLayer } from "@/server/adapter/s3.bun.adapter"
import { SentryLayer } from "@/server/adapter/sentry.adapter"
import { StopBunLayer } from "@/server/adapter/stop.bun.adapter"
import { StoreBunFrom } from "@/server/adapter/store.bun.adapter"
import { VaultLayer } from "@/server/adapter/vault.adapter"
import { DataDirectoryOf, FormerDirectoryOf } from "@/server/config/data.config"
import { EnvConfig } from "@/server/config/env.config"
import { ReportBuild } from "@/server/config/report.config"
import { RuntimeConfig } from "@/server/config/runtime.config"
import { FinderControllerLayer, NativeControllerLayer } from "@/server/controller/rpc/finder.controller"
import { TargetOf } from "@/server/entity/report.entity"
import { CacheRepositoryLayer } from "@/server/repository/cache.repository"
import { DeskLayer } from "@/server/repository/desk.repository"
import { GiftFrom } from "@/server/repository/gift.repository"
import { JobLayer } from "@/server/repository/job.repository"
import { ObjectLayer } from "@/server/repository/object.repository"
import { PageAbsentLayer } from "@/server/repository/page.repository"
import { PathLayer } from "@/server/repository/path.repository"
import { PlaceLayer } from "@/server/repository/place.repository"
import { ReleaseLayer } from "@/server/repository/release.repository"
import { RemoteLayer } from "@/server/repository/remote.repository"
import { ReportRepositoryLayer } from "@/server/repository/report.repository"
import { SignalRepositoryFrom } from "@/server/repository/signal.repository"
import { UpdateLayer } from "@/server/repository/update.repository"
import { VaultRepositoryLayer } from "@/server/repository/vault.repository"
import { CacheUsecaseLayer } from "@/server/usecase/cache.usecase"
import { DeskUsecaseLayer } from "@/server/usecase/desk.usecase"
import { JobUsecaseLayer } from "@/server/usecase/job.usecase"
import { ListingUsecaseLayer } from "@/server/usecase/listing.usecase"
import { ObjectUsecaseLayer } from "@/server/usecase/object.usecase"
import { PlaceUsecase, PlaceUsecaseLayer } from "@/server/usecase/place.usecase"
import { PreviewUsecaseLayer } from "@/server/usecase/preview.usecase"
import { RemoteUsecaseLayer } from "@/server/usecase/remote.usecase"
import { ReadyFrom, ReporterLayer, ReportUsecaseFrom } from "@/server/usecase/report.usecase"
import { StartCodeOf } from "@/server/usecase/start.usecase"
import { StatusUsecaseLayer } from "@/server/usecase/status.usecase"
import { TransferUsecaseLayer } from "@/server/usecase/transfer.usecase"
import { UpdateUsecaseFrom } from "@/server/usecase/update.usecase"
import { VaultUsecase, VaultUsecaseLayer } from "@/server/usecase/vault.usecase"
import { AppHost } from "@/shared/config/app.config"
import { Archive } from "@/shared/config/update.config"
import { HelperRpc } from "@/shared/dto/finder.dto"
import { version } from "package.json"

const archive = Option.some(process.platform === "win32" ? Archive.WINDOWS : Archive.MAC)

const MainLayer = Layer.unwrap(
  Effect.gen(function* () {
    const env = yield* EnvConfig
    // Every later layer builds on the one before it, so nothing reads the directory unlocked or serves without a key.
    const unlockedIn = (directory: string) => {
      const held = Layer.effectDiscard(Effect.flatMap(File, (file) => file.lock)).pipe(
        Layer.provideMerge(FileBunFrom(directory))
      )
      return Layer.effectDiscard(Effect.flatMap(VaultUsecase, (vault) => vault.unlock)).pipe(
        Layer.provideMerge(VaultUsecaseLayer),
        Layer.provide(VaultRepositoryLayer),
        Layer.provide(
          KeyBunFrom({
            masterKey: env.masterKey,
            masterKeyFile: env.masterKeyFile,
            keychain: env.keychain
          })
        ),
        Layer.provideMerge(VaultLayer),
        Layer.provideMerge(StoreBunFrom(directory)),
        Layer.provideMerge(held)
      )
    }
    const home = homedir()
    const settled = Effect.flatMap(PlaceUsecase, (place) =>
      place.settle(
        DataDirectoryOf(home),
        FormerDirectoryOf(HostBun, home, Option.getOrUndefined(env.localData)),
        (former) => Effect.scoped(Layer.build(unlockedIn(former).pipe(Layer.provide(BunCrypto.layer))))
      )
    ).pipe(Effect.provide(PlaceUsecaseLayer.pipe(Layer.provide(PlaceLayer), Layer.provide(PlaceBunLayer))))
    // Other apps are given paths below it.
    const directory = resolve(yield* Option.match(env.dataDirectory, { onNone: () => settled, onSome: Effect.succeed }))
    const unlocked = unlockedIn(directory)
    const repository = Layer.mergeAll(
      DeskLayer,
      RemoteLayer,
      UpdateLayer,
      ReleaseLayer.pipe(Layer.provide(LinkLayer), Layer.provide(LinkHttpLayer)),
      CacheRepositoryLayer.pipe(Layer.provide([CacheBunFrom(directory), CompressBunLayer])),
      JobLayer,
      ObjectLayer.pipe(Layer.provide(S3Layer), Layer.provide(S3HttpLayer)),
      PathLayer.pipe(Layer.provide(DiskBunLayer)),
      GiftFrom(directory).pipe(Layer.provide(DiskBunLayer))
    )
    const target = TargetOf(ReportBuild)
    const origin = {
      version,
      host: AppHost.DESKTOP,
      system: process.platform,
      processor: process.arch
    }
    const report = ReportUsecaseFrom({ enabled: env.report, linger: env.linger, target, version }).pipe(
      Layer.provide([ReportRepositoryLayer, PageAbsentLayer]),
      Layer.provide(
        SignalRepositoryFrom(target, origin).pipe(Layer.provide(SentryLayer), Layer.provide(LinkHttpLayer))
      ),
      Layer.provide(unlocked)
    )
    const usecase = Layer.mergeAll(
      StatusUsecaseLayer,
      CacheUsecaseLayer,
      UpdateUsecaseFrom({ enabled: env.updateCheck, archive }),
      DeskUsecaseLayer,
      RemoteUsecaseLayer,
      ObjectUsecaseLayer,
      PreviewUsecaseLayer,
      JobUsecaseLayer,
      TransferUsecaseLayer
    ).pipe(
      Layer.provideMerge(ListingUsecaseLayer),
      Layer.provide(repository),
      Layer.provide(unlocked),
      Layer.provide(ReporterLayer),
      Layer.provideMerge(report)
    )

    // Built last, so that it is the first to end. A window that opens again then waits for this helper.
    const leave = Layer.effectDiscard(Effect.flatMap(File, (file) => Effect.addFinalizer(() => file.leave))).pipe(
      Layer.provide(unlocked)
    )

    return leave.pipe(
      Layer.provideMerge(ReadyFrom(() => performance.now())),
      Layer.provideMerge(RpcServer.layer(HelperRpc)),
      Layer.provide(RpcServer.layerProtocolStdio({ onStdinEnd: "interrupt" })),
      Layer.provide([RpcSerialization.layerNdjson, FinderControllerLayer, NativeControllerLayer]),
      Layer.provide(ReporterLayer),
      Layer.provide(usecase),
      Layer.provide([
        BunCrypto.layer,
        DateTime.layerCurrentZoneNamed(env.timeZone),
        Layer.succeed(RuntimeConfig, { host: AppHost.DESKTOP, password: Option.none() })
      ])
    )
  })
)

// Stdout carries frames only. `runMain` would report a failed start there, so that is done here.
StopBunLayer.pipe(
  Layer.provide(MainLayer),
  Layer.provide(BunStdio.layer),
  Layer.launch,
  Effect.tapCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(cause))),
  Effect.provideService(Logger.LogToStderr, true),
  BunRuntime.runMain({
    disableErrorReporting: true,
    teardown: (exit, end) => {
      const code = StartCodeOf(exit)
      if (code === undefined) Runtime.defaultTeardown(exit, end)
      else end(code)
    }
  })
)
