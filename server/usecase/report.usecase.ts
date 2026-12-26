import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  ErrorReporter,
  Exit,
  Latch,
  Layer,
  Metric,
  Option,
  Predicate,
  Queue,
  Schema,
  SynchronizedRef,
  type Cause
} from "effect"

import { ProviderReason, RemoteReason, StateReason } from "@/shared/config/error.config"
import { ReportLimit, ReportState } from "@/shared/config/report.config"
import type { Report } from "@/shared/dto/report.dto"

import type { Call } from "../entity/call.entity"
import {
  CurrentFaultSource,
  UsageName,
  type Crash,
  type FaultSource,
  type ReportRecord,
  type ReportTarget,
  type Usage
} from "../entity/report.entity"
import { ReportRepository } from "../repository/report.repository"
import { SignalRepository } from "../repository/signal.repository"
import { CrashMark, ToCrash } from "./crash.usecase"

/**
 * Reports defects and counts to the developer of Find3r, unless the user says no. Nothing is noted before the user could
 * see the notice about it, and nothing leaves before they agreed or an hour has passed since then.
 */
export interface ReportUsecaseInterface {
  readonly recall: Call<"ReportRecall">
  readonly show: Call<"ReportShow">
  readonly choose: Call<"ReportChoose">
  /** Notes how a call or a piece of work failed. It takes no time and never fails itself. */
  readonly note: (cause: Cause.Cause<unknown>, source: FaultSource) => void
}

export class ReportUsecase extends Context.Service<ReportUsecase, ReportUsecaseInterface>()("find3r/ReportUsecase") {}

export interface ReportSetting {
  /** False when the operator wants no reports at all. */
  readonly enabled: boolean
  /** None in every build but a release. */
  readonly target: Option.Option<ReportTarget>
}

/** Failures worth counting. What a person does wrong and what is merely out of date is not among them. */
const isFailure = Schema.is(
  Schema.Union([
    Schema.Struct({ _tag: Schema.Literal("ProviderError"), reason: Schema.Enum(ProviderReason) }),
    Schema.Struct({ _tag: Schema.Literal("StateError"), reason: Schema.Enum(StateReason) }),
    Schema.Struct({ _tag: Schema.Literal("RemoteInvalid"), reason: Schema.Enum(RemoteReason) })
  ])
)
const isUsage = Schema.is(Schema.Enum(UsageName))

const [grace, rest] = [Duration.toMillis(ReportLimit.GRACE), Duration.toMillis(ReportLimit.REST)]

/** Whether anything may be noted. */
const isHeard = ({ choice, shown }: ReportRecord) => choice ?? shown !== null
/** Whether anything may leave. A clock that was set back makes it wait longer, never shorter. */
const isOpen = ({ choice, shown }: ReportRecord, now: number) => choice ?? (shown !== null && now - shown >= grace)

export const ReportUsecaseFrom = ({ enabled, target }: ReportSetting) =>
  Layer.effect(
    ReportUsecase,
    Effect.gen(function* () {
      const silent = Option.isNone(target) ? ReportState.ABSENT : enabled ? undefined : ReportState.OPERATOR
      if (silent !== undefined || Option.isNone(target)) {
        const none: Report = { state: silent ?? ReportState.ABSENT, notice: false }
        const answer = () => Effect.succeed(none)
        return ReportUsecase.of({ recall: answer, show: answer, choose: answer, note: () => {} })
      }

      const { source: own } = target.value
      const [repository, signal] = [yield* ReportRepository, yield* SignalRepository]
      const zone = yield* DateTime.CurrentTimeZone
      const known = yield* SynchronizedRef.make(yield* repository.recall)
      /** Open while nothing may leave. A request on its way ends when it opens. */
      const stop = yield* Latch.make(false)
      /** Somebody has something to tell before the next minute is over. */
      const wake = yield* Queue.sliding<void>(1)

      let heard = isHeard(yield* SynchronizedRef.get(known))
      /** Counted before this process may tell anything, or already told. */
      let told = new Map<string, number>()
      let started = 0
      const crash = new Map<string, Crash>()
      const failure = new Map<string, Usage>()
      const reported = new WeakSet<object>()

      const counted = Effect.map(Metric.snapshot, (all) =>
        all.flatMap(({ attributes, id, state, type }) =>
          type === "Counter" && isUsage(id)
            ? [{ name: id, count: Number(state.count), attribute: { ...attributes } }]
            : []
        )
      )
      const nameOf = ({ attribute, name }: Omit<Usage, "count">) => JSON.stringify([name, attribute])

      /** Begins to note, with nothing from before. */
      const begin = Effect.gen(function* () {
        told = new Map((yield* counted).map((usage) => [nameOf(usage), usage.count]))
        heard = true
        yield* stop.close
      })
      /** Forgets everything, and ends what is on its way. */
      const end = Effect.suspend(() => {
        heard = false
        started = 0
        crash.clear()
        failure.clear()
        return stop.open
      })

      const takeUsage = Effect.map(counted, (all) => {
        const fresh = all.flatMap((usage) => {
          const name = nameOf(usage)
          const count = usage.count - (told.get(name) ?? 0)
          told.set(name, usage.count)
          return count > 0 ? [{ ...usage, count }] : []
        })
        if (started > 0) fresh.unshift({ name: UsageName.START, count: started, attribute: {} })
        fresh.push(...failure.values())
        started = 0
        failure.clear()
        return fresh
      })

      const tell = ({ choice }: ReportRecord): Report =>
        choice === false
          ? { state: ReportState.OFF, notice: false }
          : { state: ReportState.ON, notice: choice === null }
      const recall = Effect.map(SynchronizedRef.get(known), tell)

      const today = Effect.map(Clock.currentTimeMillis, (now) =>
        DateTime.formatIsoDate(DateTime.makeZonedUnsafe(now, { timeZone: zone }))
      )
      /** True when the change is on the disk. What is not cannot be counted on after a restart, so it does not happen. */
      const reserve = (change: (record: ReportRecord) => ReportRecord | undefined) =>
        SynchronizedRef.modifyEffect(known, (old) => {
          const next = heard ? change(old) : undefined
          return next === undefined
            ? Effect.succeed([false, old] as const)
            : repository.save(next).pipe(
                Effect.as([true, next] as const),
                Effect.orElseSucceed(() => [false, old] as const)
              )
        })
      const leave = (send: Effect.Effect<void>) =>
        Effect.suspend(() => (heard ? Effect.raceFirst(send, stop.await) : Effect.void))

      const flush = Effect.gen(function* () {
        if (!heard || !isOpen(yield* SynchronizedRef.get(known), yield* Clock.currentTimeMillis)) return
        const day = yield* today
        const isNewDay = yield* reserve((old) => (old.used === day ? undefined : { ...old, used: day }))
        const usage = yield* takeUsage
        if (isNewDay) usage.push({ name: UsageName.DAY, count: 1, attribute: {} })
        yield* leave(signal.usage(usage))

        for (const [mark, one] of Array.from(crash)) {
          crash.delete(mark)
          // Counted before it leaves, so that a Find3r that fails at each start cannot use up what all others share.
          const isAllowed = yield* reserve((old) => {
            const before = old.day === day ? old.crash : []
            return before.length >= ReportLimit.CRASH || before.includes(mark)
              ? undefined
              : { ...old, day, crash: [...before, mark] }
          })
          if (isAllowed) yield* leave(signal.crash(one))
        }
      })

      if (heard) {
        yield* begin
        started = 1
        yield* Queue.offer(wake, undefined)
      }
      yield* Queue.take(wake).pipe(
        Effect.andThen(Effect.sleep(ReportLimit.DELAY)),
        Effect.timeoutOption(rest),
        Effect.andThen(flush),
        Effect.forever,
        Effect.forkScoped({ startImmediately: true })
      )

      return ReportUsecase.of({
        recall: () => recall,
        show: Effect.fn("ReportUsecase.show")(function* () {
          yield* SynchronizedRef.updateEffect(known, (old) => {
            if (old.choice !== null || old.shown !== null) return Effect.succeed(old)
            return Effect.gen(function* () {
              const next = { ...old, shown: yield* Clock.currentTimeMillis }
              yield* repository.save(next)
              yield* begin
              return next
            }).pipe(
              // Then it was not shown, as far as anybody will know later.
              Effect.catch(({ detail }) =>
                Effect.as(Effect.logWarning(`That the notice about reports was shown cannot be kept: ${detail}`), old)
              )
            )
          })
          return yield* recall
        }),
        choose: Effect.fn("ReportUsecase.choose")(function* ({ enabled: choice }) {
          // Before anything that can fail or take time.
          if (!choice) yield* end
          const saved = yield* SynchronizedRef.modifyEffect(known, (old) =>
            Effect.gen(function* () {
              const next = { ...old, choice }
              const exit = yield* Effect.exit(repository.save(next))
              if (choice) {
                if (Exit.isFailure(exit)) return [exit, old] as const
                if (!heard) yield* begin
                yield* Queue.offer(wake, undefined)
                return [exit, next] as const
              }
              // Again, for another window may have shown the notice or said yes meanwhile.
              yield* end
              // The yes from before would come back with the next start. Without a file, the notice does.
              if (Exit.isFailure(exit)) yield* Effect.ignore(repository.forget)
              return [exit, next] as const
            })
          )
          yield* saved
          return yield* recall
        }, Effect.uninterruptible),
        note: (cause, source) => {
          if (!heard || reported.has(cause)) return
          reported.add(cause)
          const defect = cause.reasons.flatMap((reason) => (reason._tag === "Die" ? [reason.defect] : []))
          for (const one of defect) {
            // The same error may pass more than one place that reports it.
            if (Predicate.isObject(one)) {
              if (reported.has(one)) continue
              reported.add(one)
            }
            const found = ToCrash(one, source, own)
            if (crash.size < ReportLimit.CRASH) crash.set(CrashMark(found), found)
            Queue.offerUnsafe(wake, undefined)
          }
          if (defect.length > 0) return
          for (const reason of cause.reasons) {
            if (reason._tag !== "Fail" || !isFailure(reason.error)) continue
            const usage = {
              name: UsageName.FAILURE,
              attribute: { type: reason.error._tag, reason: reason.error.reason }
            }
            const name = nameOf(usage)
            failure.set(name, { ...usage, count: (failure.get(name)?.count ?? 0) + 1 })
          }
        }
      })
    })
  )

/**
 * Effect hands every failed call, and every defect in `Watched` work, to this. Provide it to the usecases and to the
 * server, because work that a call starts belongs to the call.
 */
export const ReporterLayer = Layer.effect(
  ErrorReporter.CurrentErrorReporters,
  Effect.map(
    ReportUsecase,
    ({ note }) =>
      new Set([
        {
          [ErrorReporter.TypeId]: ErrorReporter.TypeId,
          // Not `ErrorReporter.make`, which first turns each failure into a text.
          report: ({ cause, fiber }) => note(cause, Context.get(fiber.context, CurrentFaultSource))
        } satisfies ErrorReporter.ErrorReporter
      ])
  )
)
