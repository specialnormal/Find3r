import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  ErrorReporter,
  Exit,
  Fiber,
  Latch,
  Layer,
  Option,
  Predicate,
  Queue,
  Random,
  Schema,
  SynchronizedRef,
  type Cause
} from "effect"

import { ProviderReason, RemoteReason, StateReason } from "@/shared/config/error.config"
import { ReportLimit, ReportNotice, ReportNoticeNow, ReportState } from "@/shared/config/report.config"
import { NoticeOf, type Report } from "@/shared/dto/report.dto"

import type { Call } from "../entity/call.entity"
import {
  Attribute,
  CurrentCounter,
  CurrentFaultSource,
  CurrentTimer,
  CurrentTrafficMeter,
  Elapsed,
  PendingNothing,
  SignalKind,
  SignalOutcome,
  Time,
  TimeName,
  UsageName,
  type Batch,
  type Crash,
  type FaultSource,
  type Pending,
  type ReportRecord,
  type ReportTarget,
  type Traffic,
  type TrafficBatch,
  type TrafficMeter,
  type Usage
} from "../entity/report.entity"
import { PageRepository } from "../repository/page.repository"
import { ReportRepository } from "../repository/report.repository"
import { SignalRepository } from "../repository/signal.repository"
import { CrashMark, PageToCrash, PanicToCrash, ToCrash } from "./crash.usecase"
import {
  DayOf,
  IsRecent,
  JoinBatch,
  JoinCount,
  JoinTraffic,
  JoinTrafficBatch,
  MakeSampler,
  MakeTraffic
} from "./pending.usecase"

/**
 * Reports defects and counts to the developer of Find3r, unless the user says no. Nothing is noted before the user could
 * see the notice about it, and nothing leaves before they agreed or an hour has passed since then. What could not leave
 * yet waits on the disk, also for the next start.
 */
export interface ReportUsecaseInterface {
  readonly recall: Call<"ReportRecall">
  readonly show: Call<"ReportShow">
  readonly choose: Call<"ReportChoose">
  /** A panic of the window. The helper ends right after the window, so what may leave does so before this answers. */
  readonly panic: Call<"ReportPanic">
  readonly page: Call<"ReportPage">
  /** Notes how a call or a piece of work failed. It takes no time and never fails itself. */
  readonly note: (cause: Cause.Cause<unknown>, source: FaultSource) => void
  readonly count: (name: UsageName, attribute: Attribute) => void
  /** Notes how long something took, in milliseconds. */
  readonly time: (name: TimeName, attribute: Attribute, millis: number) => void
  /** Adds up what is moved and asked. */
  readonly traffic: TrafficMeter
}

export class ReportUsecase extends Context.Service<ReportUsecase, ReportUsecaseInterface>()("find3r/ReportUsecase") {}

export interface ReportSetting {
  /** False when the operator wants no reports at all. */
  readonly enabled: boolean
  /** None in every build but a release. */
  readonly target: Option.Option<ReportTarget>
  /** Of this build. What is told later still names it. */
  readonly version: string
  /** Whether it stays a moment when it ends, for what may still leave. Nobody must be waiting for its end. */
  readonly linger: boolean
}

/** Failures worth counting. What a person does wrong and what is merely out of date is not among them. */
const isFailure = Schema.is(
  Schema.Union([
    Schema.TaggedStruct("ProviderError", { reason: Schema.Enum(ProviderReason) }),
    Schema.TaggedStruct("StateError", { reason: Schema.Enum(StateReason) }),
    Schema.TaggedStruct("RemoteInvalid", { reason: Schema.Enum(RemoteReason) })
  ])
)

const [grace, rest] = [Duration.toMillis(ReportLimit.GRACE), Duration.toMillis(ReportLimit.REST)]
const pace = Duration.toMillis(ReportLimit.TRAFFIC)
const [stay, least] = [Duration.toMillis(ReportLimit.LINGER), Duration.toMillis(ReportLimit.LEAST)]

/** Whether the yes was said to a notice that named this much. */
const isAware = ({ choice, notice }: ReportRecord, level: number) =>
  choice === true && (notice ?? ReportNotice.COUNT) >= level
/** When a notice that named this was first on the screen. */
const seenOf = ({ seen, shown, traffic }: ReportRecord, level: ReportNotice) =>
  level === ReportNotice.COUNT ? shown : ((level === ReportNotice.TIME ? seen : traffic) ?? null)
/** Whether it may be noted. Somebody who said yes to an older notice has not heard of what later ones named. */
const isHeard = (record: ReportRecord, level: ReportNotice = ReportNotice.COUNT) =>
  record.choice !== false && (isAware(record, level) || seenOf(record, level) !== null)
/** Whether it may leave. A clock that was set back makes it wait longer, never shorter. */
const isOpen = (record: ReportRecord, now: number, level: ReportNotice = ReportNotice.COUNT) => {
  const seen = seenOf(record, level)
  return record.choice !== false && (isAware(record, level) || (seen !== null && now - seen >= grace))
}
/** After a no nothing is left of what was agreed to, or a yes to an older notice would bring all of it back. */
const refuse = ({ notice: _, seen: __, traffic: ___, ...record }: ReportRecord): ReportRecord => ({
  ...record,
  choice: false
})

const isWord = Schema.is(Attribute)
const isEmpty = ({ count, time }: Pick<Batch, "count" | "time">) => count.length + time.length === 0

/** With what waits, or without the key when nothing does. */
const keepIn = ({ pending: _, ...record }: ReportRecord, { batch, crash, traffic = [] }: Pending): ReportRecord =>
  crash.length + batch.length + traffic.length === 0
    ? record
    : { ...record, pending: { crash, batch, ...(traffic.length > 0 && { traffic }) } }
const crashOf = (record: ReportRecord, day: string) => (record.day === day ? record.crash : [])

export const ReportUsecaseFrom = ({ enabled, linger, target, version }: ReportSetting) =>
  Layer.effect(
    ReportUsecase,
    Effect.gen(function* () {
      const repository = yield* ReportRepository
      const silent = Option.isNone(target) ? ReportState.ABSENT : enabled ? undefined : ReportState.OPERATOR
      if (silent !== undefined || Option.isNone(target)) {
        // What an earlier run left would otherwise wait for one that may tell.
        const record = yield* repository.recall
        if (record.pending) yield* Effect.ignore(repository.save(keepIn(record, PendingNothing)))
        const none: Report = { state: silent ?? ReportState.ABSENT, notice: false }
        const answer = () => Effect.succeed(none)
        return ReportUsecase.of({
          recall: answer,
          show: answer,
          choose: answer,
          panic: () => Effect.void,
          page: () => Effect.void,
          note: () => {},
          count: () => {},
          time: () => {},
          traffic: { request: () => {}, file: () => {} }
        })
      }

      const { source: own } = target.value
      const [signal, bundle] = [yield* SignalRepository, yield* PageRepository]
      const zone = yield* DateTime.CurrentTimeZone
      const random = yield* Random.Random
      const known = yield* SynchronizedRef.make(yield* repository.recall)
      /** Open while nothing may leave. A request on its way ends when it opens. */
      const stop = yield* Latch.make(false)
      /** Somebody has something to tell before the next minute is over. */
      const wake = yield* Queue.sliding<void>(1)
      /** A defect is not on the disk yet. */
      const write = yield* Queue.sliding<void>(1)

      const first = yield* SynchronizedRef.get(known)
      let heard = isHeard(first)
      let timed = isHeard(first, ReportNotice.TIME)
      let metered = isHeard(first, ReportNotice.TRAFFIC)
      /** Grows with each no, so that what was noted before it never leaves, not even after a new yes. */
      let round = 0
      /** Sentry has taken something since the start, so the network is there and what waits can be risked. */
      let reached = false
      /** A no that the disk did not take. */
      let owed = false
      /** Defects that are not on the disk yet. Those that are, are in `known`. */
      const fresh = new Map<string, Crash>()
      let usage: ReadonlyArray<Usage> = []
      const sampler = MakeSampler(() => random.nextDoubleUnsafe())
      const tally = MakeTraffic()
      /** Totals that found nobody. They stay as they were told, for rounding them again would make them wrong. */
      let unsent: ReadonlyArray<Traffic> = []
      /** When traffic was last taken to be told. Setting the clock does not change it. */
      let taken = yield* Elapsed
      const reported = new WeakSet<object>()

      const count: ReportUsecaseInterface["count"] = (name, attribute) => {
        if (heard && isWord(attribute)) usage = JoinCount(usage, [{ name, attribute, count: 1 }])
      }
      const time: ReportUsecaseInterface["time"] = (name, attribute, millis) => {
        if (timed && isWord(attribute)) sampler.add(name, attribute, millis)
      }
      const traffic: TrafficMeter = {
        request: (kind) => {
          if (metered) tally.request(kind)
        },
        file: (direction, size) => {
          if (metered) tally.file(direction, size)
        }
      }

      const begin = (record: ReportRecord) =>
        Effect.suspend(() => {
          heard = true
          timed = isHeard(record, ReportNotice.TIME)
          metered = isHeard(record, ReportNotice.TRAFFIC)
          owed = false
          return stop.close
        })
      /** Forgets everything, and ends what is on its way. */
      const end = Effect.suspend(() => {
        heard = false
        timed = false
        metered = false
        round++
        fresh.clear()
        usage = []
        sampler.take()
        tally.clear()
        unsent = []
        return stop.open
      })

      /** An older app can only show the notice it has, so it is asked for no more than that. */
      const tell = (record: ReportRecord, level: number): Report =>
        record.choice === false
          ? { state: ReportState.OFF, notice: false }
          : { state: ReportState.ON, notice: !isAware(record, Math.min(level, ReportNoticeNow)) }
      const recall = (level: number) => Effect.map(SynchronizedRef.get(known), (record) => tell(record, level))

      const today = Effect.map(Clock.currentTimeMillis, (now) => DayOf(now, zone))
      /** What waits and is not too old. */
      const pendingOf = ({ pending = PendingNothing }: ReportRecord, now: number): Pending => ({
        crash: pending.crash.filter((one) => IsRecent(one, now)),
        batch: pending.batch.filter((one) => IsRecent(one, now)),
        traffic: (pending.traffic ?? []).filter((one) => IsRecent(one, now))
      })
      /** True when the change is on the disk. What is not cannot be counted on after a restart, so it does not happen. */
      const reserve = (from: number, change: (record: ReportRecord) => ReportRecord | undefined) =>
        SynchronizedRef.modifyEffect(known, (old) => {
          const next = round === from ? change(old) : undefined
          return next === undefined
            ? Effect.succeed([false, old] as const)
            : repository.save(next).pipe(
                Effect.as([true, next] as const),
                Effect.orElseSucceed(() => [false, old] as const)
              )
          // What is on the disk and what is known must not part when Find3r ends in between.
        }).pipe(Effect.uninterruptible)
      /** Changes what waits. */
      const alter = (from: number, change: (pending: Pending, now: number) => Pending) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          reserve(from, (old) => keepIn(old, change(pendingOf(old, now), now)))
        )
      /** None when a no came before, or while it was on its way. */
      const leave = (from: number, send: Effect.Effect<SignalOutcome>) =>
        Effect.suspend(() =>
          round === from
            ? Effect.raceFirst(Effect.asSome(send), Effect.as(stop.await, Option.none<SignalOutcome>()))
            : Effect.succeedNone
        ).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() => {
              if (Option.contains(outcome, SignalOutcome.DONE)) reached = true
            })
          )
        )

      const keep = (one: Crash) => {
        if (fresh.size < ReportLimit.CRASH) fresh.set(CrashMark(one), one)
        Queue.offerUnsafe(write, undefined)
        Queue.offerUnsafe(wake, undefined)
      }
      /** The record with every defect in it that is not on the disk yet. */
      const withFresh = Effect.fnUntraced(function* (old: ReportRecord) {
        const now = yield* Clock.currentTimeMillis
        const pending = pendingOf(old, now)
        const crash = [...pending.crash]
        const before = crashOf(old, DayOf(now, zone))
        for (const [mark, one] of fresh) {
          const isKnown = before.includes(mark) || crash.some((kept) => CrashMark(kept.crash) === mark)
          if (isKnown || before.length >= ReportLimit.CRASH || crash.length >= ReportLimit.CRASH) continue
          crash.push({ id: yield* signal.id, epoch: now, version, tried: null, crash: one })
        }
        return crash.length === pending.crash.length ? old : keepIn(old, { ...pending, crash })
      })
      /** Puts them there, before anybody tells of them. */
      const settle = SynchronizedRef.updateEffect(known, (old) =>
        Effect.gen(function* () {
          if (!heard || fresh.size === 0) return old
          const mark = Array.from(fresh.keys())
          const next = yield* withFresh(old)
          if (next !== old) yield* repository.save(next)
          for (const one of mark) fresh.delete(one)
          return next
        }).pipe(Effect.orElseSucceed(() => old))
      )

      /**
       * Counted before it leaves, so that a Find3r that fails at each start cannot use up what all others share. Each
       * leaves once a day until somebody answers, always as the same one. False when it is of no use to go on.
       */
      const tellOf = Effect.fnUntraced(function* (from: number, id: string) {
        if (!(yield* signal.isOpen(SignalKind.CRASH))) return false
        const [day, now] = [yield* today, yield* Clock.currentTimeMillis]
        const before = yield* SynchronizedRef.get(known)
        /** The defect, when it may leave today. */
        const dueIn = (record: ReportRecord) => {
          const found = pendingOf(record, now).crash.find((one) => one.id === id)
          const spent = crashOf(record, day)
          return found === undefined ||
            found.tried === day ||
            spent.length >= ReportLimit.CRASH ||
            spent.includes(CrashMark(found.crash))
            ? undefined
            : found
        }
        const kept = dueIn(before)
        if (kept === undefined) return true
        const mark = CrashMark(kept.crash)
        const change = (tried: string | null, crash: (before: ReadonlyArray<string>) => ReadonlyArray<string>) =>
          reserve(from, (old) => {
            // A panic and the round may both have found it due.
            if (tried !== null && dueIn(old) === undefined) return undefined
            const pending = pendingOf(old, now)
            return keepIn(
              { ...old, day, crash: crash(crashOf(old, day)) },
              { ...pending, crash: pending.crash.map((one) => (one.id === id ? { ...one, tried } : one)) }
            )
          })
        if (!(yield* change(day, (all) => [...all, mark]))) return false

        const outcome = Option.getOrUndefined(yield* leave(from, signal.crash(kept)))
        if (outcome === SignalOutcome.DONE || outcome === SignalOutcome.REFUSED) {
          yield* alter(from, (pending) => ({ ...pending, crash: pending.crash.filter((one) => one.id !== id) }))
        }
        // It cannot have arrived, so the day is not spent.
        if (outcome === SignalOutcome.OFFLINE) yield* change(null, (all) => all.filter((one) => one !== mark))
        return outcome === SignalOutcome.DONE || outcome === SignalOutcome.REFUSED
      })

      /** Whether what could not be sent for certain is worth another time. A count that arrives twice is wrong for ever. */
      const isBack = (outcome: Option.Option<SignalOutcome>) =>
        Option.contains(outcome, SignalOutcome.OFFLINE) || Option.contains(outcome, SignalOutcome.LIMITED)

      const flushUsage = Effect.fnUntraced(function* (from: number) {
        const now = yield* Clock.currentTimeMillis
        const record = yield* SynchronizedRef.get(known)
        const batch = {
          epoch: now,
          version,
          count: usage,
          time: isOpen(record, now, ReportNotice.TIME) ? sampler.take() : []
        }
        usage = []
        if (isEmpty(batch)) return
        const outcome = yield* leave(from, signal.usage(batch))
        if (round !== from || !isBack(outcome)) return
        usage = JoinCount(batch.count, usage)
        sampler.back(batch.time)
      })

      /** What earlier runs left. Each is off the disk before it leaves, since nobody could tell a second one from a new one. */
      const flushBatch = Effect.fnUntraced(function* (from: number, until = Number.POSITIVE_INFINITY) {
        while (reached && round === from && (yield* signal.isOpen(SignalKind.USAGE))) {
          const now = yield* Clock.currentTimeMillis
          if (now > until) return
          const record = yield* SynchronizedRef.get(known)
          const next = pendingOf(record, now).batch.find(
            (one) => one.time.length === 0 || isOpen(record, now, ReportNotice.TIME)
          )
          if (next === undefined) return
          const isOff = yield* alter(from, (pending) => ({
            ...pending,
            batch: pending.batch.filter((one) => one !== next)
          }))
          if (!isOff) return
          const outcome = yield* leave(from, signal.usage(next))
          if (isBack(outcome)) {
            yield* alter(from, (pending) => ({ ...pending, batch: [next, ...pending.batch].slice(-ReportLimit.BATCH) }))
          }
          if (!Option.contains(outcome, SignalOutcome.DONE)) return
        }
      })

      /** Once an hour, so that a total covers more and a busy copy costs little. */
      const flushTraffic = Effect.fnUntraced(function* (from: number) {
        const now = yield* Clock.currentTimeMillis
        if (!isOpen(yield* SynchronizedRef.get(known), now, ReportNotice.TRAFFIC)) return
        const elapsed = yield* Elapsed
        if (elapsed - taken >= pace) {
          taken = elapsed
          unsent = JoinTraffic(unsent, tally.take())
        }
        if (unsent.length === 0) return
        const batch: TrafficBatch = { epoch: now, version, count: unsent }
        unsent = []
        const outcome = yield* leave(from, signal.usage(batch))
        if (round === from && isBack(outcome)) unsent = JoinTraffic(batch.count, unsent)
      })

      /** As `flushBatch`, for the traffic of earlier runs. */
      const flushKeptTraffic = Effect.fnUntraced(function* (from: number, until = Number.POSITIVE_INFINITY) {
        while (reached && round === from && (yield* signal.isOpen(SignalKind.USAGE))) {
          const now = yield* Clock.currentTimeMillis
          const record = yield* SynchronizedRef.get(known)
          if (now > until || !isOpen(record, now, ReportNotice.TRAFFIC)) return
          const [next] = pendingOf(record, now).traffic ?? []
          if (next === undefined) return
          const change = (to: (all: ReadonlyArray<TrafficBatch>) => ReadonlyArray<TrafficBatch>) =>
            alter(from, (pending) => ({ ...pending, traffic: to(pending.traffic ?? []) }))
          if (!(yield* change((all) => all.filter((one) => one !== next)))) return
          const outcome = yield* leave(from, signal.usage(next))
          if (isBack(outcome)) yield* change((all) => [next, ...all].slice(-ReportLimit.BATCH))
          if (!Option.contains(outcome, SignalOutcome.DONE)) return
        }
      })

      /** Counts the day once, when it may be told. */
      const countDay = (from: number) =>
        Effect.gen(function* () {
          const day = yield* today
          const isNewDay = yield* reserve(from, (old) => (old.used === day ? undefined : { ...old, used: day }))
          if (isNewDay && round === from) count(UsageName.DAY, {})
          // A day that the disk has counted is not counted again, so closing may not come in between.
        }).pipe(Effect.uninterruptible)

      /** False when it is of no use to go on. */
      const flushCrash = Effect.fnUntraced(function* (from: number) {
        const now = yield* Clock.currentTimeMillis
        for (const { id } of pendingOf(yield* SynchronizedRef.get(known), now).crash) {
          if (round !== from || !(yield* tellOf(from, id))) return false
        }
        return true
      })

      const flush = Effect.gen(function* () {
        const from = round
        yield* settle
        if (!heard || !isOpen(yield* SynchronizedRef.get(known), yield* Clock.currentTimeMillis)) return
        yield* countDay(from)
        if (yield* signal.isOpen(SignalKind.USAGE)) {
          yield* flushUsage(from)
          yield* flushTraffic(from)
          yield* flushBatch(from)
          yield* flushKeptTraffic(from)
        }
        yield* flushCrash(from)
      })

      /**
       * What may still leave once the window has closed, all of it from the disk. Defects first: one that arrives twice
       * does no harm, so they show whether anybody is there. Ends at once when the next Find3r wants the directory, which
       * stays held meanwhile, so that nothing of this one can leave after a no to that one.
       */
      const sayGoodbye = Effect.gen(function* () {
        const [from, now] = [round, yield* Clock.currentTimeMillis]
        const record = yield* SynchronizedRef.get(known)
        const { batch, crash, traffic: moved = [] } = pendingOf(record, now)
        const isDue = crash.length > 0 || (reached && batch.length + moved.length > 0)
        if (!linger || !heard || !isOpen(record, now) || !isDue) return
        const until = now + stay - least
        yield* flushCrash(from).pipe(
          Effect.flatMap((isDone) =>
            isDone ? Effect.andThen(flushBatch(from, until), flushKeptTraffic(from, until)) : Effect.void
          ),
          Effect.raceFirst(repository.wanted),
          Effect.timeoutOption(stay),
          // Whoever ends Find3r has interrupted the fiber that this runs in.
          Effect.interruptible,
          Effect.forkDetach({ startImmediately: true }),
          Effect.flatMap(Fiber.await)
        )
      })

      if (heard) {
        yield* begin(first)
        count(UsageName.START, {})
        yield* Queue.offer(wake, undefined)
      }

      // Before the fibers, so that it runs after they have ended. The disk first, which asks nobody else.
      yield* Effect.addFinalizer(() => sayGoodbye)
      yield* Effect.addFinalizer(() =>
        SynchronizedRef.updateEffect(known, (old) =>
          Effect.gen(function* () {
            if (owed) yield* repository.save(old)
            if (!heard) return old
            const now = yield* Clock.currentTimeMillis
            const day = DayOf(now, zone)
            const isNewDay = isOpen(old, now) && old.used !== day
            if (isNewDay) count(UsageName.DAY, {})
            const batch = { epoch: now, version, count: usage, time: sampler.take() }
            const moved = { epoch: now, version, count: JoinTraffic(unsent, tally.take()) }
            if (isEmpty(batch) && moved.count.length === 0 && fresh.size === 0) return old
            const next = yield* withFresh(isNewDay ? { ...old, used: day } : old)
            const pending = pendingOf(next, now)
            const last = keepIn(next, {
              ...pending,
              batch: JoinBatch(pending.batch, batch, zone),
              traffic: JoinTrafficBatch(pending.traffic ?? [], moved, zone)
            })
            yield* repository.save(last)
            return last
          }).pipe(Effect.orElseSucceed(() => old))
        )
      )
      yield* Queue.take(write).pipe(
        Effect.andThen(settle),
        Effect.forever,
        Effect.forkScoped({ startImmediately: true })
      )
      yield* Queue.take(wake).pipe(
        Effect.andThen(Effect.sleep(ReportLimit.DELAY)),
        Effect.timeoutOption(rest),
        Effect.andThen(flush),
        Effect.forever,
        Effect.forkScoped({ startImmediately: true })
      )

      return ReportUsecase.of({
        recall: (reader) => recall(NoticeOf(reader)),
        show: Effect.fn("ReportUsecase.show")(function* (reader) {
          const level = NoticeOf(reader)
          yield* SynchronizedRef.updateEffect(known, (old) => {
            const isNew = old.choice === null && old.shown === null
            const isTold = Object.values(ReportNotice).every((one) => one > level || seenOf(old, one) !== null)
            if (old.choice === false || isAware(old, level) || (!isNew && isTold)) return Effect.succeed(old)
            return Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis
              // What an earlier notice named keeps the hour that began with it.
              const { seen, traffic: moved } = isNew ? {} : old
              const next: ReportRecord = {
                ...old,
                shown: old.shown ?? now,
                ...(level >= ReportNotice.TIME && { seen: seen ?? now }),
                ...(level >= ReportNotice.TRAFFIC && { traffic: moved ?? now })
              }
              yield* repository.save(next)
              yield* begin(next)
              return next
            }).pipe(
              // Then it was not shown, as far as anybody will know later.
              Effect.catch(({ detail }) =>
                Effect.as(Effect.logWarning(`That the notice about reports was shown cannot be kept: ${detail}`), old)
              )
            )
          })
          return yield* recall(level)
        }),
        choose: Effect.fn("ReportUsecase.choose")(function* ({ enabled: choice, ...reader }) {
          const level = Math.min(NoticeOf(reader), ReportNoticeNow)
          // Before anything that can fail or take time.
          if (!choice) yield* end
          const saved = yield* SynchronizedRef.modifyEffect(known, (old) =>
            Effect.gen(function* () {
              // One write takes the yes and all that waits.
              // A tab that is older than its server agrees to its own words, and takes back nothing that was agreed to.
              const agreed = old.choice === true ? (old.notice ?? ReportNotice.COUNT) : ReportNotice.COUNT
              const next = choice
                ? { ...old, choice, notice: Math.max(level, agreed) }
                : refuse(keepIn(old, PendingNothing))
              const exit = yield* Effect.exit(repository.save(next))
              if (choice) {
                if (Exit.isFailure(exit)) return [exit, old] as const
                yield* begin(next)
                yield* Queue.offer(wake, undefined)
                return [exit, next] as const
              }
              // Again, for another window may have shown the notice or said yes meanwhile.
              yield* end
              // The yes from before would come back with the next start. Without a file, the notice does.
              if (Exit.isFailure(exit)) yield* Effect.ignore(repository.forget)
              owed = Exit.isFailure(exit)
              return [exit, next] as const
            })
          )
          yield* saved
          return yield* recall(level)
        }, Effect.uninterruptible),
        panic: Effect.fn("ReportUsecase.panic")(function* (fault) {
          const from = round
          if (!heard) return
          const found = PanicToCrash(fault, own)
          const mark = CrashMark(found)
          keep(found)
          // The helper ends with its window, so it is on the disk first. A window that dies at each start is told of now.
          yield* settle
          const now = yield* Clock.currentTimeMillis
          const record = yield* SynchronizedRef.get(known)
          const kept = pendingOf(record, now).crash.find((one) => CrashMark(one.crash) === mark)
          if (kept && isOpen(record, now)) yield* tellOf(from, kept.id)
        }),
        page: Effect.fn("ReportUsecase.page")(function* (fault) {
          const from = round
          const record = yield* SynchronizedRef.get(known)
          const waiting = fresh.size + pendingOf(record, yield* Clock.currentTimeMillis).crash.length
          // Whoever is signed in can call this as often as they like, so nothing is looked up that would not be told.
          if (!heard || waiting >= ReportLimit.CRASH) return
          if (crashOf(record, yield* today).length >= ReportLimit.CRASH) return
          const found = PageToCrash(fault, yield* bundle.find(fault), own)
          if (found && round === from) keep(found)
        }),
        count,
        time,
        traffic,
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
            keep(ToCrash(one, source, own))
          }
          if (defect.length > 0) return
          for (const reason of cause.reasons) {
            if (reason._tag !== "Fail" || !isFailure(reason.error)) continue
            count(UsageName.FAILURE, { type: reason.error._tag, reason: reason.error.reason })
          }
        }
      })
    })
  )

/**
 * Effect hands every failed call, and every defect in `Watched` work, to this, and `Count` each count. Provide it to the usecases and to the
 * server, because work that a call starts belongs to the call.
 */
export const ReporterLayer = Layer.unwrap(
  Effect.map(ReportUsecase, ({ count, note, time, traffic }) =>
    Layer.mergeAll(
      Layer.succeed(CurrentCounter, count),
      Layer.succeed(CurrentTimer, time),
      Layer.succeed(CurrentTrafficMeter, traffic),
      Layer.succeed(
        ErrorReporter.CurrentErrorReporters,
        new Set([
          {
            [ErrorReporter.TypeId]: ErrorReporter.TypeId,
            // Not `ErrorReporter.make`, which first turns each failure into a text.
            report: ({ cause, fiber }) => note(cause, Context.get(fiber.context, CurrentFaultSource))
          } satisfies ErrorReporter.ErrorReporter
        ])
      )
    )
  )
)

/** Tells how long the start took. `uptime` is how long the program runs, in milliseconds. Build it once calls are taken. */
export const ReadyFrom = (uptime: () => number) =>
  Layer.effectDiscard(Effect.suspend(() => Time(TimeName.READY, {}, uptime())))
