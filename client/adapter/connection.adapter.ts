import { Context, Effect, Layer, PubSub, Stream, SubscriptionRef } from "effect"

export interface ConnectionState {
  readonly online: boolean
  /** Grows with every new connection. Whatever the server kept for the old one must be asked for again. */
  readonly epoch: number
}

export interface ConnectionInterface {
  readonly state: SubscriptionRef.SubscriptionRef<ConnectionState>
  /** Ends the pause before the next try. */
  readonly retry: Effect.Effect<void>
  /** Waits for `retry`. */
  readonly hurry: Effect.Effect<void>
}

/** Whether the RPC socket is up, for the "Reconnecting" notice and for opening views again afterwards. */
export class Connection extends Context.Service<Connection, ConnectionInterface>()("find3r/Connection") {}

const start: ConnectionState = { online: true, epoch: 0 }

/** Starts online, so nothing flashes while the first socket opens. */
export const ConnectionLayer = Layer.effect(
  Connection,
  Effect.gen(function* () {
    const state = yield* SubscriptionRef.make(start)
    const asked = yield* PubSub.sliding<void>(1)
    return {
      state,
      retry: Effect.asVoid(PubSub.publish(asked, undefined)),
      hurry: Stream.fromPubSub(asked).pipe(Stream.take(1), Stream.runDrain)
    }
  })
)
