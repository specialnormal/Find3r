import { Context, Duration, Effect, Layer, Schedule, SubscriptionRef } from "effect"
import { RpcClient, RpcSerialization, type RpcClientError } from "effect/rpc"
import { Socket } from "effect/socket"

import { SocketConfig } from "@/client/config/transfer.config"
import { HttpRoute } from "@/shared/config/transfer.config"
import { SessionGuard, WebRpc } from "@/shared/dto/finder.dto"

import { Connection } from "./connection.adapter"

/**
 * The typed RPC client over WebSocket. Pass this tag as `client` to `UiRpc.QueryService`, `StreamService` and
 * `CommandService`, with `WebRpc` as `group`. Losing the socket fails calls with `RpcClientError`.
 */
export class FinderClient extends Context.Service<
  FinderClient,
  RpcClient.FromGroup<typeof WebRpc, RpcClientError.RpcClientError>
>()("find3r/FinderClient") {}

/** The server checks the session cookie on every call, so the browser's half has nothing to add. */
const guard = Layer.succeed(SessionGuard, (effect) => effect)

const hook = Layer.effect(
  RpcClient.ConnectionHooks,
  Effect.map(Connection, ({ state }) => ({
    onConnect: SubscriptionRef.update(state, ({ epoch }) => ({ online: true, epoch: epoch + 1 })),
    onDisconnect: SubscriptionRef.update(state, ({ epoch }) => ({ online: false, epoch }))
  }))
)

/** `FinderClient` over any socket. NDJSON is what the server speaks on both transports. */
export const FinderClientFrom = <E, R>(socket: Layer.Layer<Socket.Socket, E, R>) =>
  Layer.effect(FinderClient, RpcClient.make(WebRpc)).pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.map(Connection, ({ hurry }) =>
          RpcClient.layerProtocolSocket({
            pingInterval: SocketConfig.PING,
            pingTimeout: SocketConfig.PING_TIMEOUT,
            // A sleeping laptop should come back at once, and a dead server should not be hammered.
            retryPolicy: Schedule.min([
              Schedule.exponential(SocketConfig.RETRY_FIRST, 1.5),
              Schedule.spaced(SocketConfig.RETRY_LAST)
            ]).pipe(
              // The pause is spent here, where the user can end it.
              Schedule.modifyDelay(({ duration }) =>
                Effect.as(Effect.race(Effect.sleep(duration), hurry), Duration.zero)
              )
            )
          })
        )
      )
    ),
    Layer.provide([socket, RpcSerialization.layerNdjson, guard, hook])
  )

/** Where the socket lives on the page's own origin. */
export const SocketUrl = ({ host, protocol }: Pick<Location, "host" | "protocol">) =>
  `${protocol === "https:" ? "wss" : "ws"}://${host}${HttpRoute.RPC}`

/** The browser's connection. Build it only after signing in: the upgrade request carries the cookie. */
export const FinderClientLayer = Layer.suspend(() =>
  FinderClientFrom(
    Socket.layerWebSocket(SocketUrl(location)).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
  )
)
