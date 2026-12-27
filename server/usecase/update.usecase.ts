import { Clock, Context, DateTime, Duration, Effect, Layer, Option, Semaphore, SynchronizedRef } from "effect"

import { UpdateLimit, UpdateState, type Archive } from "@/shared/config/update.config"
import type { Update } from "@/shared/dto/update.dto"
import { version } from "package.json"

import type { Call } from "../entity/call.entity"
import { ToMoment } from "../entity/moment.entity"
import type { UpdateRecord } from "../entity/update.entity"
import { ReleaseRepository } from "../repository/release.repository"
import { UpdateRepository } from "../repository/update.repository"

/**
 * Checks for the web app and development windows after a manual request or agreement to daily checks.
 * Release windows own their signed channel checks in the desktop updater.
 */
export interface UpdateUsecaseInterface {
  readonly recall: Call<"UpdateRecall">
  readonly check: Call<"UpdateCheck">
  readonly choose: Call<"UpdateChoose">
}

export class UpdateUsecase extends Context.Service<UpdateUsecase, UpdateUsecaseInterface>()("find3r/UpdateUsecase") {}

export interface UpdateSetting {
  /** False when the operator wants no such request at all. */
  readonly enabled: boolean
  /** The package this program came in. None when it was built by hand for another system. */
  readonly archive: Option.Option<Archive>
  /** For tests. */
  readonly version?: string
}

/** Whether one version comes after another. Both are three numbers, and what follows a dash comes before them. */
export const IsNewer = (one: string, than: string): boolean => {
  const read = (text: string) => {
    const [number = "", preview] = text.split("-", 2)
    return [...number.split(".").map(Number), preview === undefined ? 1 : 0]
  }
  const [left, right] = [read(one), read(than)]
  const at = left.findIndex((part, index) => part !== right[index])
  return at >= 0 && (left[at] ?? 0) > (right[at] ?? 0)
}

const off: Update = { enabled: false, automatic: null, state: null, latest: null, checked: null }

export const UpdateUsecaseFrom = ({ archive, enabled, version: own = version }: UpdateSetting) =>
  Layer.effect(
    UpdateUsecase,
    Effect.gen(function* () {
      const [release, update] = [yield* ReleaseRepository, yield* UpdateRepository]
      const zone = yield* DateTime.CurrentTimeZone
      /** Several windows may ask at once, and one request is enough. */
      const gate = yield* Semaphore.make(1)
      /** Kept here as well, so that a full disk does not turn a daily look into one for each start of a window. */
      const known = yield* SynchronizedRef.make(yield* update.recall)

      const tell = Effect.fnUntraced(function* ({ automatic, found }: UpdateRecord) {
        if (found === null) return { enabled: true, automatic, state: null, latest: null, checked: null }
        // The version may have been installed since.
        const isNew = found.ready && IsNewer(found.version, own)
        const told: Update = {
          enabled: true,
          automatic,
          state: isNew ? UpdateState.AVAILABLE : UpdateState.NEWEST,
          latest: isNew ? found.version : null,
          checked: yield* Effect.provideService(ToMoment(found.epoch), DateTime.CurrentTimeZone, zone)
        }
        return told
      })
      const recall = Effect.flatMap(SynchronizedRef.get(known), tell)

      const ask = Effect.gen(function* () {
        const latest = yield* release.latest
        const isWanted = IsNewer(latest, own) && Option.isSome(archive)
        const ready = isWanted ? yield* release.has(latest, archive.value) : true
        return { epoch: yield* Clock.currentTimeMillis, version: latest, ready }
      })

      const isDue = Effect.gen(function* () {
        const { asked, automatic } = yield* SynchronizedRef.get(known)
        if (automatic !== true) return false
        if (asked === null) return true
        const past = (yield* Clock.currentTimeMillis) - asked
        // A clock that was set back must not end the daily look for good.
        return past < 0 || past >= Duration.toMillis(UpdateLimit.REST)
      })

      /** What is noted counts even when it cannot be kept. */
      const note = (change: (old: UpdateRecord) => UpdateRecord) =>
        SynchronizedRef.updateEffect(known, (old) => {
          const next = change(old)
          return update.save(next).pipe(
            Effect.catch(({ detail }) => Effect.logWarning(`What is known of updates cannot be kept: ${detail}`)),
            Effect.as(next)
          )
        })

      const check = Effect.fn("UpdateUsecase.check")(function* (due: boolean) {
        if (due && !(yield* isDue)) return yield* recall
        // First, so that a look that is cut off counts too.
        const asked = yield* Clock.currentTimeMillis
        yield* note((old) => ({ ...old, asked }))
        // Somebody may have said no while that was written.
        if (due && (yield* SynchronizedRef.get(known)).automatic !== true) return yield* recall
        const found = yield* Effect.option(
          Effect.tapError(ask, ({ detail }) => Effect.logInfo(`github.com could not be asked: ${detail}`))
        )
        if (Option.isSome(found)) yield* note((old) => ({ ...old, found: found.value }))
        const told = yield* recall
        // Whoever pressed the button wants to know that it did not work. Nobody else does.
        return Option.isNone(found) && !due ? { ...told, state: UpdateState.UNKNOWN, latest: null } : told
      })

      return UpdateUsecase.of({
        recall: () => (enabled ? recall : Effect.succeed(off)),
        check: ({ due }) => (enabled ? gate.withPermit(check(due)) : Effect.succeed(off)),
        choose: Effect.fn("UpdateUsecase.choose")(function* ({ automatic }) {
          if (!enabled) return off
          yield* SynchronizedRef.updateEffect(known, (old) => {
            const next = { ...old, automatic }
            return Effect.as(update.save(next), next)
          })
          return yield* recall
        })
      })
    })
  )
