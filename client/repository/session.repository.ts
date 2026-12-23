import { Context, Effect, Layer, type Stream, SubscriptionRef } from "effect"

import { Connection, type ConnectionState } from "@/client/adapter/connection.adapter"
import { Content, type ContentError } from "@/client/adapter/content.adapter"
import type { LoginLimited, LoginRefused } from "@/shared/dto/error.dto"
import type { ObjectQuery } from "@/shared/dto/object.dto"
import type { LoginRequest, SessionState } from "@/shared/dto/session.dto"

export interface SessionRepositoryInterface {
  readonly state: Effect.Effect<SessionState, ContentError>
  readonly login: (request: LoginRequest) => Effect.Effect<void, LoginRefused | LoginLimited | ContentError>
  readonly logout: Effect.Effect<void, ContentError>
  readonly objectUrl: (query: ObjectQuery) => string
}

export class SessionRepository extends Context.Service<SessionRepository, SessionRepositoryInterface>()(
  "find3r/SessionRepository"
) {}

export const SessionRepositoryLayer = Layer.effect(
  SessionRepository,
  Effect.map(Content, ({ login, logout, objectUrl, session }) => ({ state: session, login, logout, objectUrl }))
)

export interface ConnectionRepositoryInterface {
  /** The socket's state now and after every change. */
  readonly change: Stream.Stream<ConnectionState>
  /** Tries a lost connection now instead of after the pause between two tries. */
  readonly retry: Effect.Effect<void>
}

export class ConnectionRepository extends Context.Service<ConnectionRepository, ConnectionRepositoryInterface>()(
  "find3r/ConnectionRepository"
) {}

export const ConnectionRepositoryLayer = Layer.effect(
  ConnectionRepository,
  Effect.map(Connection, ({ retry, state }) => ({ change: SubscriptionRef.changes(state), retry }))
)
