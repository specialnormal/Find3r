import { Effect, Layer } from "effect"

const StopConfig = {
  /** Docker kills a container after ten seconds. The server's own graceful shutdown takes at most three. */
  MILLIS: 8_000,
  /** The same code as an ordinary end by a signal. */
  CODE: 130
} as const

/**
 * Ends the process when an orderly stop takes too long, because a request that a provider never answers cannot be
 * called back. Losing it is safe: its Intent is on disk before it is sent, so the next start reserves its object.
 *
 * Build it last. Layers end in the reverse order, so its clock then starts first.
 */
export const StopBunFrom = (millis: number) =>
  Layer.effectDiscard(
    Effect.addFinalizer(() =>
      Effect.sync(() => {
        // Without a reference, so that a stop in time does not wait for it.
        setTimeout(() => process.exit(StopConfig.CODE), millis).unref()
      })
    )
  )

export const StopBunLayer = StopBunFrom(StopConfig.MILLIS)
