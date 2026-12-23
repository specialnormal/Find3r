import { homedir } from "node:os"
import { join, resolve } from "node:path"

import { BunCrypto, BunRuntime, BunStdio } from "@effect/platform-bun"
import { DateTime, Effect, Layer, Logger, Option } from "effect"
import { RpcSerialization, RpcServer } from "effect/rpc"

import { DiskBunLayer } from "@/server/adapter/disk.bun.adapter"
import { File } from "@/server/adapter/file.adapter"
import { FileBunFrom } from "@/server/adapter/file.bun.adapter"
import { KeyBunFrom } from "@/server/adapter/key.bun.adapter"
import { S3Layer } from "@/server/adapter/s3.adapter"
import { S3HttpLayer } from "@/server/adapter/s3.bun.adapter"
import { StopBunLayer } from "@/server/adapter/stop.bun.adapter"
import { VaultLayer } from "@/server/adapter/vault.adapter"
import { EnvConfig } from "@/server/config/env.config"
import { RuntimeConfig } from "@/server/config/runtime.config"
import { FinderControllerLayer, NativeControllerLayer } from "@/server/controller/rpc/finder.controller"
import { DeskLayer } from "@/server/repository/desk.repository"
import { GiftFrom } from "@/server/repository/gift.repository"
import { JobLayer } from "@/server/repository/job.repository"
import { ObjectLayer } from "@/server/repository/object.repository"
import { PathLayer } from "@/server/repository/path.repository"
import { RemoteLayer } from "@/server/repository/remote.repository"
import { VaultRepositoryLayer } from "@/server/repository/vault.repository"
import { DeskUsecaseLayer } from "@/server/usecase/desk.usecase"
import { JobUsecaseLayer } from "@/server/usecase/job.usecase"
import { ListingUsecaseLayer } from "@/server/usecase/listing.usecase"
import { ObjectUsecaseLayer } from "@/server/usecase/object.usecase"
import { PreviewUsecaseLayer } from "@/server/usecase/preview.usecase"
import { RemoteUsecaseLayer } from "@/server/usecase/remote.usecase"
import { StatusUsecaseLayer } from "@/server/usecase/status.usecase"
import { TransferUsecaseLayer } from "@/server/usecase/transfer.usecase"
import { VaultUsecase, VaultUsecaseLayer } from "@/server/usecase/vault.usecase"
import { AppConfig, AppHost } from "@/shared/config/app.config"
import { HelperRpc } from "@/shared/dto/finder.dto"

const MainLayer = Layer.unwrap(
  Effect.gen(function* () {
    const env = yield* EnvConfig
    // Other apps are given paths below it.
    const directory = resolve(
      Option.getOrElse(env.dataDirectory, () => join(homedir(), "Library", "Application Support", AppConfig.NAME))
    )

    // Every later layer builds on the one before it, so nothing reads the directory unlocked or serves without a key.
    const held = Layer.effectDiscard(Effect.flatMap(File, (file) => file.lock)).pipe(
      Layer.provideMerge(FileBunFrom(directory))
    )
    const unlocked = Layer.effectDiscard(Effect.flatMap(VaultUsecase, (vault) => vault.unlock)).pipe(
      Layer.provideMerge(VaultUsecaseLayer),
      Layer.provide(VaultRepositoryLayer),
      Layer.provide(KeyBunFrom({ masterKey: env.masterKey, masterKeyFile: env.masterKeyFile, keychain: true })),
      Layer.provideMerge(VaultLayer),
      Layer.provideMerge(held)
    )
    const repository = Layer.mergeAll(
      DeskLayer,
      RemoteLayer,
      JobLayer,
      ObjectLayer.pipe(Layer.provide(S3Layer), Layer.provide(S3HttpLayer)),
      PathLayer.pipe(Layer.provide(DiskBunLayer)),
      GiftFrom(directory).pipe(Layer.provide(DiskBunLayer))
    )
    const usecase = Layer.mergeAll(
      StatusUsecaseLayer,
      DeskUsecaseLayer,
      RemoteUsecaseLayer,
      ObjectUsecaseLayer,
      PreviewUsecaseLayer,
      JobUsecaseLayer,
      TransferUsecaseLayer
    ).pipe(Layer.provideMerge(ListingUsecaseLayer), Layer.provide(repository), Layer.provide(unlocked))

    return RpcServer.layer(HelperRpc).pipe(
      Layer.provide(RpcServer.layerProtocolStdio({ onStdinEnd: "interrupt" })),
      Layer.provide([RpcSerialization.layerNdjson, FinderControllerLayer, NativeControllerLayer]),
      Layer.provide(usecase),
      Layer.provide([
        BunCrypto.layer,
        DateTime.layerCurrentZoneNamed(env.timeZone),
        Layer.succeed(RuntimeConfig, { host: AppHost.DESKTOP, password: Option.none() })
      ])
    )
  })
)

// Stdout carries frames only.
StopBunLayer.pipe(
  Layer.provide(MainLayer),
  Layer.provide(BunStdio.layer),
  Layer.provide(Layer.succeed(Logger.LogToStderr, true)),
  Layer.launch,
  BunRuntime.runMain
)
