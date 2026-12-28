import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { BunCrypto, BunFileSystem, BunHttpServer, BunRuntime } from "@effect/platform-bun"
import { DateTime, Effect, FileSystem, Layer, Option, Redacted, Schema } from "effect"
import { HttpRouter } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"

import { CacheBunFrom } from "@/server/adapter/cache.bun.adapter"
import { CompressBunLayer } from "@/server/adapter/compress.bun.adapter"
import { File } from "@/server/adapter/file.adapter"
import { FileBunFrom } from "@/server/adapter/file.bun.adapter"
import { KeyBunFrom } from "@/server/adapter/key.bun.adapter"
import { LinkLayer } from "@/server/adapter/link.adapter"
import { LinkHttpLayer } from "@/server/adapter/link.bun.adapter"
import { PageFrom } from "@/server/adapter/page.adapter"
import { S3Layer } from "@/server/adapter/s3.adapter"
import { S3HttpLayer } from "@/server/adapter/s3.bun.adapter"
import { SentryLayer } from "@/server/adapter/sentry.adapter"
import { StopBunLayer } from "@/server/adapter/stop.bun.adapter"
import { StoreBunFrom } from "@/server/adapter/store.bun.adapter"
import { VaultLayer } from "@/server/adapter/vault.adapter"
import { EnvConfig } from "@/server/config/env.config"
import { ReportBuild } from "@/server/config/report.config"
import { RuntimeConfig } from "@/server/config/runtime.config"
import { AssetControllerFrom } from "@/server/controller/http/asset.controller"
import { ContentControllerLayer } from "@/server/controller/http/content.controller"
import { HeaderLayer, HttpSetting } from "@/server/controller/http/guard.controller"
import { SessionControllerLayer } from "@/server/controller/http/session.controller"
import { SocketControllerLayer } from "@/server/controller/http/socket.controller"
import { FinderControllerLayer, PageControllerLayer } from "@/server/controller/rpc/finder.controller"
import { SessionGuardLayer } from "@/server/controller/rpc/session.controller"
import { TargetOf } from "@/server/entity/report.entity"
import { CacheRepositoryLayer } from "@/server/repository/cache.repository"
import { GiftAbsentLayer } from "@/server/repository/gift.repository"
import { JobLayer } from "@/server/repository/job.repository"
import { ObjectLayer } from "@/server/repository/object.repository"
import { PageRepositoryLayer } from "@/server/repository/page.repository"
import { PathAbsentLayer } from "@/server/repository/path.repository"
import { ReleaseLayer } from "@/server/repository/release.repository"
import { RemoteLayer } from "@/server/repository/remote.repository"
import { ReportRepositoryLayer } from "@/server/repository/report.repository"
import { SessionLayer } from "@/server/repository/session.repository"
import { SignalRepositoryFrom } from "@/server/repository/signal.repository"
import { UpdateLayer } from "@/server/repository/update.repository"
import { VaultRepositoryLayer } from "@/server/repository/vault.repository"
import { CacheUsecaseLayer } from "@/server/usecase/cache.usecase"
import { JobUsecaseLayer } from "@/server/usecase/job.usecase"
import { ListingUsecaseLayer } from "@/server/usecase/listing.usecase"
import { ObjectUsecaseLayer } from "@/server/usecase/object.usecase"
import { PreviewUsecaseLayer } from "@/server/usecase/preview.usecase"
import { RemoteUsecaseLayer } from "@/server/usecase/remote.usecase"
import { ReadyFrom, ReporterLayer, ReportUsecaseFrom } from "@/server/usecase/report.usecase"
import { SessionUsecaseLayer } from "@/server/usecase/session.usecase"
import { StatusUsecaseLayer } from "@/server/usecase/status.usecase"
import { TransferUsecaseLayer } from "@/server/usecase/transfer.usecase"
import { UpdateUsecaseFrom } from "@/server/usecase/update.usecase"
import { VaultUsecase, VaultUsecaseLayer } from "@/server/usecase/vault.usecase"
import { AppHost, EnvName, WarningText } from "@/shared/config/app.config"
import { IsLoopback } from "@/shared/config/host.config"
import { TransferLimit } from "@/shared/config/transfer.config"
import { Archive } from "@/shared/config/update.config"
import { WebRpc } from "@/shared/dto/finder.dto"
import { PageIdentity } from "@/shared/dto/status.dto"
import { version } from "package.json"

class StartError extends Schema.TaggedError<StartError>()("StartError", { message: Schema.String }) {}

const ServerConfig = {
  /** Beside the compiled server. Otherwise as in the repository, whose layout the container keeps. */
  BUNDLE: import.meta.url.includes("/$bunfs/")
    ? join(dirname(process.execPath), "web")
    : fileURLToPath(new URL("../../.build/web", import.meta.url)),
  /** The largest part of the largest object. Bun's own limit would stop at 128 MiB. */
  BODY: Math.ceil(TransferLimit.OBJECT / TransferLimit.PART_COUNT),
  /** 1,000 selected or deselected keys of 1,024 percent-encoded bytes, with room for the envelope. */
  MESSAGE: 4 * 1024 * 1024,
  BACKLOG: 8 * 1024 * 1024,
  /** Seconds without a byte before a stuck connection is dropped. Bun's largest value. */
  IDLE: 255
} as const

const archive =
  process.platform === "linux"
    ? Option.some(process.arch === "arm64" ? Archive.SERVER_ARM64 : Archive.SERVER_X64)
    : Option.none()

const readPassword = Effect.fnUntraced(function* (env: EnvConfig) {
  const file = yield* FileSystem.FileSystem
  const password = Option.isSome(env.passwordFile)
    ? Option.some(
        Redacted.make(
          (yield* file
            .readFileString(env.passwordFile.value)
            .pipe(
              Effect.mapError(() => new StartError({ message: `${EnvName.PASSWORD_FILE} cannot be read.` }))
            )).replace(/\r?\n$/, "")
        )
      )
    : env.password
  if (Option.exists(password, (text) => Redacted.value(text) === "")) {
    return yield* new StartError({ message: "The operator password is empty." })
  }
  if (Option.isNone(password) && !IsLoopback(env.host)) {
    return yield* new StartError({
      message: `Set ${EnvName.PASSWORD_FILE} or ${EnvName.PASSWORD}. Only a loopback host may run without a password.`
    })
  }
  return password
})

const MainLayer = Layer.unwrap(
  Effect.gen(function* () {
    const env = yield* EnvConfig
    const password = yield* readPassword(env)
    const file = yield* FileSystem.FileSystem
    const pageBuild = yield* file.readFileString(join(ServerConfig.BUNDLE, "build.txt")).pipe(
      Effect.flatMap(Schema.decodeEffect(PageIdentity)),
      Effect.orElseSucceed(() => undefined)
    )
    const directory = yield* Effect.fromOption(env.dataDirectory).pipe(
      Effect.mapError(() => new StartError({ message: `Set ${EnvName.DATA_DIR}.` }))
    )

    // Every later layer builds on the one before it, so nothing reads the directory unlocked or serves without a key.
    const held = Layer.effectDiscard(Effect.flatMap(File, (file) => file.lock)).pipe(
      Layer.provideMerge(FileBunFrom(directory))
    )
    const unlocked = Layer.effectDiscard(
      Effect.gen(function* () {
        const { source, warning } = yield* (yield* VaultUsecase).unlock
        yield* Effect.logInfo(`Master key source: ${source}`)
        for (const name of warning) yield* Effect.logWarning(WarningText[name])
      })
    ).pipe(
      Layer.provideMerge(VaultUsecaseLayer),
      Layer.provide(VaultRepositoryLayer),
      Layer.provide(KeyBunFrom({ masterKey: env.masterKey, masterKeyFile: env.masterKeyFile, keychain: false })),
      Layer.provideMerge(VaultLayer),
      Layer.provideMerge(StoreBunFrom(directory)),
      Layer.provideMerge(held)
    )
    const repository = Layer.mergeAll(
      RemoteLayer,
      UpdateLayer,
      ReleaseLayer.pipe(Layer.provide(LinkLayer), Layer.provide(LinkHttpLayer)),
      CacheRepositoryLayer.pipe(Layer.provide([CacheBunFrom(directory), CompressBunLayer])),
      JobLayer,
      SessionLayer,
      ObjectLayer.pipe(Layer.provide(S3Layer), Layer.provide(S3HttpLayer)),
      PathAbsentLayer,
      GiftAbsentLayer
    )
    const target = TargetOf(ReportBuild)
    const origin = {
      version,
      host: AppHost.WEB,
      system: process.platform,
      processor: process.arch
    }
    const report = ReportUsecaseFrom({ enabled: env.report, linger: false, target, version }).pipe(
      Layer.provide([
        ReportRepositoryLayer,
        PageRepositoryLayer.pipe(Layer.provide(PageFrom(`${ServerConfig.BUNDLE}.map`)))
      ]),
      Layer.provide(
        SignalRepositoryFrom(target, origin).pipe(Layer.provide(SentryLayer), Layer.provide(LinkHttpLayer))
      ),
      Layer.provide(unlocked)
    )
    const usecase = Layer.mergeAll(
      StatusUsecaseLayer,
      CacheUsecaseLayer,
      UpdateUsecaseFrom({ enabled: env.updateCheck, archive }),
      SessionUsecaseLayer,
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

    const rpc = RpcServer.layer(WebRpc, { disableFatalDefects: true }).pipe(
      Layer.provide(SocketControllerLayer),
      Layer.provide([FinderControllerLayer, PageControllerLayer, SessionGuardLayer, RpcSerialization.layerNdjson])
    )
    const route = Layer.mergeAll(
      rpc,
      SessionControllerLayer,
      ContentControllerLayer,
      AssetControllerFrom(ServerConfig.BUNDLE),
      HeaderLayer
    )
    return ReadyFrom(() => performance.now()).pipe(
      Layer.provideMerge(HttpRouter.serve(route)),
      Layer.provide(
        BunHttpServer.layer({
          hostname: env.host,
          port: env.port,
          maxRequestBodySize: ServerConfig.BODY,
          idleTimeout: ServerConfig.IDLE,
          // Open sockets never finish by themselves, and a container gets ten seconds to stop.
          gracefulShutdownTimeout: "3 seconds",
          websocket: { maxPayloadLength: ServerConfig.MESSAGE, highWaterMark: ServerConfig.BACKLOG }
        })
      ),
      Layer.provide(ReporterLayer),
      Layer.provide(usecase),
      Layer.provide([
        BunCrypto.layer,
        DateTime.layerCurrentZoneNamed(env.timeZone),
        Layer.succeed(HttpSetting, { origin: env.origin }),
        Layer.succeed(RuntimeConfig, { host: AppHost.WEB, password, pageBuild })
      ])
    )
  })
).pipe(Layer.provide(BunFileSystem.layer))

BunRuntime.runMain(Layer.launch(StopBunLayer.pipe(Layer.provide(MainLayer))))
