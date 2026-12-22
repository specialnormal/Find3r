import { Context, Effect, Layer, SubscriptionRef } from "effect"

export interface ConnectionState {
  readonly online: boolean
  /** Grows with every new connection. Whatever the server kept for the old one must be asked for again. */
  readonly epoch: number
}

export interface ConnectionInterface {
  readonly state: SubscriptionRef.SubscriptionRef<ConnectionState>
}

/** Whether the RPC socket is up, for the "Reconnecting" notice and for opening views again afterwards. */
export class Connection extends Context.Service<Connection, ConnectionInterface>()("find3r/Connection") {}

const start: ConnectionState = { online: true, epoch: 0 }

/** Starts online, so nothing flashes while the first socket opens. */
export const ConnectionLayer = Layer.effect(
  Connection,
  Effect.map(SubscriptionRef.make(start), (state) => ({ state }))
)
