import { Clock, Data, Effect, Exit, Schedule, Schema, Stream } from "effect"
import { Digest } from "effect/crypto"

import { ProviderReason } from "@/shared/config/error.config"
import { JournalStep } from "@/shared/config/job.config"
import { RetryConfig } from "@/shared/config/retry.config"
import { TransferLimit } from "@/shared/config/transfer.config"
import type {
  ObjectChanged,
  ObjectConflict,
  ObjectNotFound,
  ProviderError,
  RemoteInvalid,
  RemoteNotFound,
  StateError
} from "@/shared/dto/error.dto"

import type { Connection } from "../entity/connection.entity"
import { DiskReason, type DiskError, type DiskFile } from "../entity/disk.entity"
import { JournalEntry } from "../entity/job.entity"
import type { ByteRange, ObjectAddress, ObjectHeader, Version } from "../entity/object.entity"
import { ObjectRepository } from "../repository/object.repository"
import { PathRepository } from "../repository/path.repository"
import { ByteBudget } from "./budget.usecase"
import type { ItemState } from "./journal.usecase"

/** One step of one item failed for a reason worth reading. The job goes on with its other items. */
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  detail: Schema.String,
  /** The provider did not answer properly even after several tries. */
  outage: Schema.Boolean
}) {}

export type StepCause =
  | ProviderError
  | ObjectNotFound
  | ObjectChanged
  | ObjectConflict
  | RemoteNotFound
  | RemoteInvalid
  | StateError
  | DiskError

const transient: ReadonlySet<string> = new Set([
  ProviderReason.TIMEOUT,
  ProviderReason.UNREACHABLE,
  ProviderReason.THROTTLED,
  ProviderReason.INTERNAL,
  ProviderReason.BYTE_COUNT
])

interface Problem {
  readonly _tag: string
  readonly reason?: string
}

/**
 * Worth another try. For a write it also means that the outcome is unknown: even an internal error may come after
 * the provider did the work.
 */
export const IsTransient = ({ _tag, reason = "" }: Problem): boolean =>
  _tag === "ProviderError" && transient.has(reason)

/**
 * Repeats a write that S3 does not repeat itself, within the same bounded attempt budget. Reads and idempotent parts
 * are repeated by the S3 transport alone.
 */
export const RetryWrite = <A, E extends Problem, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.retry(effect, {
    while: IsTransient,
    schedule: Schedule.exponential(RetryConfig.BACKOFF_MILLIS).pipe(Schedule.upTo({ times: RetryConfig.ATTEMPTS - 1 }))
  })

/**
 * Whether the error of a write proves that it did not happen. Everything else leaves a doubt: a transient error may
 * come after the work was done, and so may a success that cannot be read. A write is `unreachable` only when it never
 * left this machine.
 */
export const IsRefusal = (error: Problem): boolean =>
  error._tag !== "ProviderError" ||
  error.reason === ProviderReason.UNREACHABLE ||
  !(IsTransient(error) || error.reason === ProviderReason.PROTOCOL)

/** Whether the provider never answered. It may still do the work, however late. */
export const IsSilent = ({ _tag, reason }: Problem): boolean =>
  _tag === "ProviderError" && reason === ProviderReason.TIMEOUT

/**
 * Goes right before a request that writes or deletes, where everything around it is uninterruptible. It ends here when
 * whoever asked for the request has gone meanwhile, for instance while a slow disk took the Intent.
 */
export const StillWanted = Effect.interruptible(Effect.void)

/**
 * Runs the one request that would put an item in place, or delete its source. An Intent is on record before it leaves,
 * and is taken back when the request certainly did nothing. So `attempted` always means that our copy may be there.
 * Whatever fails before the request says nothing about a copy and must stay outside.
 *
 * The Intent also reserves the object, and what becomes of the request is on record before anybody else gets its turn.
 * Nothing is sent once nobody waits, and then the Intent is taken back.
 */
export const OnRecord = <A, E extends Problem, R, E2>(
  item: ItemState,
  write: (line: JournalEntry) => Effect.Effect<void, E2>,
  request: Effect.Effect<A, E, R>,
  {
    isLeft = () => false,
    isRefusal = IsRefusal,
    stays = false,
    step = JournalStep.TRANSFER
  }: {
    readonly step?: JournalStep
    readonly isRefusal?: (error: E) => boolean
    /** Whether nobody waits for this request any more, so that no Done will follow. */
    readonly isLeft?: () => boolean
    /** Sends it also for a caller that has gone. Only for one whose fiber sees it through to its end. */
    readonly stays?: boolean
  } = {}
): Effect.Effect<A, E | E2, R> =>
  Effect.gen(function* () {
    const { attempted, entry } = item
    const place = step === JournalStep.DELETE ? entry.source : entry.target
    const target = place?._tag === "Remote" ? place.ref : undefined
    if (!target && attempted) return yield* request
    const { item: number } = entry
    yield* write(JournalEntry.cases.Intent.make({ item: number, step, epoch: yield* Clock.currentTimeMillis }))
    const answered = target ? write(JournalEntry.cases.Answered.make({ item: number, target })) : Effect.void
    // An earlier request may have worked after all, and nothing that happens to this one can disprove it.
    const undone =
      !attempted && step === JournalStep.TRANSFER
        ? write(JournalEntry.cases.Refused.make({ item: number, ...(target ? { target } : {}) }))
        : answered
    if (!stays) yield* Effect.onInterrupt(StillWanted, () => Effect.ignore(undone))
    return yield* request.pipe(
      Effect.tapError((error) => {
        if (isRefusal(error)) return undone
        if (!target || !IsSilent(error)) return answered
        return Effect.flatMap(Clock.currentTimeMillis, (epoch) =>
          write(JournalEntry.cases.Unanswered.make({ item: number, target, epoch }))
        )
      }),
      Effect.tap(() => (isLeft() ? answered : Effect.void))
    )
  })

const named = [
  "contentType",
  "contentEncoding",
  "contentDisposition",
  "contentLanguage",
  "cacheControl"
] as const satisfies ReadonlyArray<keyof ObjectHeader>

/** Whether an object has all the metadata it should. What a provider adds by itself does no harm. */
export const Carries = (wanted: ObjectHeader, found: ObjectHeader): boolean => {
  const metadata = new Map(Object.entries(found.metadata).map(([name, value]) => [name.toLowerCase(), value]))
  return (
    named.every((name) => wanted[name] === undefined || wanted[name] === found[name]) &&
    Object.entries(wanted.metadata).every(([name, value]) => metadata.get(name.toLowerCase()) === value)
  )
}

/** Whether two objects have the same metadata. Where no type was chosen, the provider adds its own. */
export const IsSameHeader = (wanted: ObjectHeader, found: ObjectHeader): boolean => {
  const { contentType: _, ...plain } = found
  return Carries(wanted, found) && Carries(wanted.contentType === undefined ? plain : found, wanted)
}

/** The pause before try number `attempt + 1`. */
export const Pause = (attempt: number) => Effect.sleep(RetryConfig.BACKOFF_MILLIS * 2 ** attempt)

export const ToStepFailed = (error: StepCause | StepFailed): StepFailed => {
  switch (error._tag) {
    case "StepFailed":
      return error
    case "ObjectNotFound":
      return new StepFailed({ detail: "The source no longer exists.", outage: false })
    case "ObjectChanged":
      return new StepFailed({ detail: "The source changed after you confirmed.", outage: false })
    case "ObjectConflict":
      return new StepFailed({ detail: "Something else took the destination.", outage: false })
    case "RemoteNotFound":
      return new StepFailed({ detail: "The remote was removed.", outage: true })
    case "DiskError":
      return new StepFailed({
        detail:
          error.reason === DiskReason.CHANGED
            ? "The file changed after you confirmed."
            : `This computer: ${error.detail}`,
        outage: false
      })
    default:
      return new StepFailed({ detail: error.detail, outage: IsTransient(error) })
  }
}

/** Bytes at rest: one version of an object, or a file as it was planned. */
export type End = Data.TaggedEnum<{
  Remote: { readonly connection: Connection; readonly address: ObjectAddress; readonly version: Version }
  Disk: { readonly file: DiskFile }
}>
export const End = Data.taggedEnum<End>()

/** The byte ranges of `size` bytes cut into parts. An empty object has none. */
export const Cut = (size: number, partSize: number): ReadonlyArray<ByteRange> =>
  Array.from({ length: Math.ceil(size / partSize) }, (_, index) => ({
    start: index * partSize,
    end: Math.min((index + 1) * partSize, size) - 1
  }))

/** Parts of at least `minimum` bytes, in whole mebibytes, and never more than S3 allows. */
export const PartSize = (size: number, minimum: number): number => {
  const mebibyte = 1024 * 1024
  return Math.max(minimum, Math.ceil(size / TransferLimit.PART_COUNT / mebibyte) * mebibyte)
}

export const RangeSize = ({ end, start }: ByteRange) => end - start + 1

/**
 * Joins a stream into one buffer of exactly `size` bytes. `wrong` is raised for more or fewer.
 * When `into` can hold `size` bytes, multi-chunk streams assemble directly into `into.subarray(0, size)`.
 */
export const Gather = Effect.fnUntraced(function* <E, E2>(
  body: Stream.Stream<Uint8Array, E>,
  size: number,
  wrong: () => E2,
  into?: Uint8Array
) {
  let single: Uint8Array | undefined
  let byte: Uint8Array | undefined
  let offset = 0
  yield* Stream.runForEach(body, (chunk) => {
    if (chunk.length === 0) return Effect.void
    if (offset + chunk.length > size) return Effect.fail(wrong())
    if (offset === 0 && chunk.length === size) {
      single = chunk
      offset = size
      return Effect.void
    }
    if (byte === undefined) {
      byte = into !== undefined && into.length >= size ? into.subarray(0, size) : new Uint8Array(size)
      if (single !== undefined) {
        byte.set(single, 0)
        single = undefined
      }
    }
    byte.set(chunk, offset)
    offset += chunk.length
    return Effect.void
  })
  if (offset !== size) return yield* Effect.fail(wrong())
  return single ?? byte ?? new Uint8Array(0)
})

export interface PartPool {
  readonly use: <A, E, R>(size: number, work: (buffer: Uint8Array) => Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

/**
 * Reuses fixed-size part buffers within one transfer scope, capping peak memory across parallel parts.
 * Buffers return to the pool only when `work` succeeds, so a timed-out or canceled request whose transport
 * may still read the slice never overlaps with a later part.
 */
export const MakePartPool = (partSize: number, capacity: number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const free: Uint8Array[] = []
      let closed = false
      const pool: PartPool = {
        use: (size, work) => {
          if (size <= 0 || size > partSize || capacity <= 0) {
            return Effect.suspend(() => work(new Uint8Array(size)))
          }
          return Effect.acquireUseRelease(
            Effect.sync(() => free.pop() ?? new Uint8Array(partSize)),
            work,
            (buffer, exit) =>
              Effect.sync(() => {
                if (!closed && Exit.isSuccess(exit) && free.length < capacity) free.push(buffer)
              })
          )
        }
      }
      return {
        pool,
        close: () => {
          closed = true
          free.length = 0
        }
      }
    }),
    ({ close }) => Effect.sync(close)
  ).pipe(Effect.map(({ pool }) => pool))

export const MakeReader = Effect.gen(function* () {
  const object = yield* ObjectRepository
  const path = yield* PathRepository
  const budget = yield* ByteBudget
  const digest = yield* Digest.Digest

  const wrong = () => new StepFailed({ detail: "The source sent the wrong number of bytes.", outage: false })

  /** Buffers one range. The caller already holds its bytes in the budget. */
  const take = (end: End, range: ByteRange, into?: Uint8Array): Effect.Effect<Uint8Array, StepFailed> =>
    End.$match(end, {
      Remote: ({ address, connection, version }) =>
        Effect.scoped(
          Effect.flatMap(object.read(connection, { ...address, version, range }), ({ body }) =>
            Gather(body, RangeSize(range), wrong, into)
          )
        ),
      Disk: ({ file }) => Gather(path.read(file, range, into), RangeSize(range), wrong, into)
    }).pipe(Effect.mapError(ToStepFailed))

  const digestOf = (byte: Uint8Array) => digest.digestHex(Digest.sha256, byte)

  return {
    take,
    digestOf,
    /**
     * Whether two ends hold the same bytes. An ETag cannot answer that across remotes. `known` has digests of
     * the left end taken while it was copied, by start of range.
     */
    same: Effect.fnUntraced(function* (
      left: End,
      right: End,
      size: number,
      partSize: number,
      known?: ReadonlyMap<number, string>
    ) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const pool = yield* MakePartPool(partSize, 1)
          const hash = (end: End, range: ByteRange) =>
            budget.within(
              RangeSize(range),
              pool.use(RangeSize(range), (buffer) => Effect.flatMap(take(end, range, buffer), digestOf))
            )
          for (const range of Cut(size, partSize)) {
            // One buffer at a time: the budget must never be asked for a second one while the first is held.
            const first = known?.get(range.start) ?? (yield* hash(left, range))
            if (first !== (yield* hash(right, range))) return false
          }
          return true
        })
      )
    })
  }
})
export type Reader = Effect.Success<typeof MakeReader>
