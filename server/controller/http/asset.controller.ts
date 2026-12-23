import { Effect, Layer } from "effect"
import { HttpRouter, HttpServerResponse, HttpStaticServer } from "effect/http"

/** Script only from the bundle. Style attributes are allowed because row positions are set through them. */
const policy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ")

/**
 * The web bundle in `root`. Unknown page paths get the shell, so a reload inside the app works. File names carry no
 * hash, so the browser must ask each time and is mostly told 304.
 */
export const AssetControllerFrom = (root: string) =>
  HttpStaticServer.layer({ root, spa: true, cacheControl: "no-cache" }).pipe(
    Layer.provide(
      HttpRouter.middleware((httpEffect) =>
        Effect.map(httpEffect, HttpServerResponse.setHeader("content-security-policy", policy))
      ).layer
    )
  )
