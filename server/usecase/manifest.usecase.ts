import { Clock, Effect, Option } from "effect"

import { JobLimit } from "@/shared/config/job.config"
import type { ObjectKey } from "@/shared/dto/key.dto"
import type { ManifestId } from "@/shared/dto/listing.dto"

import { FaultSource, Watched } from "../entity/report.entity"

/** The keys of frozen selections. One that nobody uses for as long as a plan lives is let go, whoever still holds it. */
export const MakeManifest = Effect.gen(function* () {
  const scope = yield* Effect.scope
  const held = new Map<string, { readonly key: ReadonlyArray<ObjectKey>; used: number }>()
  const isOld = ({ used }: { readonly used: number }, now: number) => now - used > JobLimit.PLAN_MILLIS
  let caring = false

  /** Runs only while something is held. */
  const care = Effect.gen(function* () {
    while (held.size > 0) {
      yield* Effect.sleep(JobLimit.PLAN_MILLIS / 5)
      const now = yield* Clock.currentTimeMillis
      for (const [manifestId, one] of held) if (isOld(one, now)) held.delete(manifestId)
    }
    caring = false
  })

  return {
    keep: Effect.fnUntraced(function* (manifestId: ManifestId, key: ReadonlyArray<ObjectKey>) {
      held.set(manifestId, { key, used: yield* Clock.currentTimeMillis })
      if (caring) return
      caring = true
      yield* Effect.forkIn(Watched(FaultSource.SELECTION)(care), scope)
    }),
    /** Its keys, which are then good for as long again. */
    take: (manifestId: string) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const found = held.get(manifestId)
        if (!found || isOld(found, now)) return Option.none()
        found.used = now
        return Option.some(found.key)
      }),
    drop: (manifestId: string) => Effect.sync(() => void held.delete(manifestId)),
    count: () => held.size
  }
})
