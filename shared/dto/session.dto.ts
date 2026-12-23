import { Schema } from "effect"

/** Body of `POST /session/login`. The reply only sets a cookie. */
export const LoginRequest = Schema.Struct({
  password: Schema.RedactedFromValue(Schema.NonEmptyString.check(Schema.isMaxLength(1_024)))
})
export interface LoginRequest extends Schema.Schema.Type<typeof LoginRequest> {}

/** Body of `GET /session`, so the web app knows whether to show the login page. */
export const SessionState = Schema.Struct({
  /** False when the server runs on loopback without a password. */
  passwordRequired: Schema.Boolean,
  authenticated: Schema.Boolean
})
export interface SessionState extends Schema.Schema.Type<typeof SessionState> {}
