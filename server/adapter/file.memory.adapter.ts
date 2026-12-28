import { Clock, Context, Duration, Effect, Layer, Option } from "effect"

import { File, FileError, FileReason } from "./file.adapter"

export interface FileMemoryInterface {
  /** Every file by name, for assertions such as "no secret on disk". */
  readonly content: Effect.Effect<Readonly<Record<string, string>>>
  /** Puts text in place as an editor or a crash would, bypassing failures. */
  readonly plant: (name: string, content: string) => Effect.Effect<void>
  /** Fails every write, create, append and remove after this many succeed. */
  readonly failAfter: (count: number) => Effect.Effect<void>
  /** Refuses to read this file from now on. */
  readonly block: (name: string) => Effect.Effect<void>
  readonly heal: Effect.Effect<void>
  /** Each write takes so long from now on, and counts once it is over. */
  readonly delay: (time: Duration.Input) => Effect.Effect<void>
}

export class FileMemory extends Context.Service<FileMemory, FileMemoryInterface>()("find3r/FileMemory") {}

const isInside = (name: string) => name !== "" && !name.split("/").some((part) => part === "" || /^\.{1,2}$/.test(part))
const holder = new WeakSet<Map<string, string>>()
/** Those whose holder is not about to end. */
const live = new WeakSet<Map<string, string>>()
const look = Effect.sleep("25 millis")

/** Two layers built from one map are two processes on one data directory, so a restart can be tested. */
export const FileMemoryFrom = (store: Map<string, string>) =>
  Layer.effectContext(
    Effect.sync(() => {
      let budget = Number.POSITIVE_INFINITY
      let slow = Duration.zero
      /** Whether `live` names this one. */
      let own = false
      const blocked = new Set<string>()
      const leave = Effect.sync(() => {
        if (own) live.delete(store)
        own = false
      })
      const failure = (reason: FileError["reason"], name: string) =>
        new FileError({ reason, name, detail: `${reason} ${name}` })
      const inside = <A>(name: string, work: () => A | FileError) =>
        Effect.suspend(() => {
          const result = isInside(name) ? work() : failure(FileReason.NAME, name)
          return result instanceof FileError ? Effect.fail(result) : Effect.succeed(result)
        })
      const change = (name: string, work: () => void | FileError) =>
        inside(name, () => (budget-- > 0 ? work() : failure(FileReason.WRITE, name)))

      const file = File.of({
        lock: Effect.acquireRelease(
          Effect.gen(function* () {
            if (live.has(store)) return yield* failure(FileReason.LOCKED, "")
            live.add(store)
            for (let left = 360; holder.has(store); left--) {
              if (left === 0) {
                live.delete(store)
                return yield* failure(FileReason.LOCKED, "")
              }
              yield* look
            }
            holder.add(store)
            own = true
          }),
          () =>
            Effect.sync(() => {
              holder.delete(store)
            }).pipe(Effect.andThen(leave))
        ),
        leave,
        wanted: Effect.andThen(leave, Effect.asVoid(Effect.repeat(look, { until: () => live.has(store) }))),
        read: (name) =>
          inside(name, () =>
            blocked.has(name) ? failure(FileReason.READ, name) : Option.fromUndefinedOr(store.get(name))
          ),
        // It keeps no times. A file that changed just now is the case in which most care is needed.
        modified: (name) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            inside(name, () => (store.has(name) ? Option.some(now) : Option.none<number>()))
          ),
        write: (name, content) =>
          Effect.andThen(
            Effect.suspend(() => (Duration.isZero(slow) ? Effect.void : Effect.sleep(slow))),
            change(name, () => void store.set(name, content))
          ),
        create: (name, content) =>
          change(name, () => (store.has(name) ? failure(FileReason.EXISTS, name) : void store.set(name, content))),
        append: (name, content) => change(name, () => void store.set(name, (store.get(name) ?? "") + content)),
        list: (folder) =>
          inside(folder, () =>
            Array.from(store.keys())
              .filter((name) => name.startsWith(`${folder}/`))
              .map((name) => name.slice(folder.length + 1))
              .filter((name) => !name.includes("/"))
              .sort()
          ),
        remove: (name) => change(name, () => void store.delete(name))
      })
      const memory = FileMemory.of({
        content: Effect.sync(() => Object.fromEntries(store)),
        plant: (name, content) => Effect.sync(() => void store.set(name, content)),
        failAfter: (count) =>
          Effect.sync(() => {
            budget = count
          }),
        block: (name) => Effect.sync(() => void blocked.add(name)),
        delay: (time) =>
          Effect.sync(() => {
            slow = Duration.fromInputUnsafe(time)
          }),
        heal: Effect.sync(() => {
          budget = Number.POSITIVE_INFINITY
        })
      })
      return Context.empty().pipe(Context.add(File, file), Context.add(FileMemory, memory))
    })
  )

/** As the helper has it: the directory is held until everything above has ended. */
export const FileHeldFrom = (store: Map<string, string>) =>
  Layer.effectDiscard(Effect.flatMap(File, (file) => file.lock)).pipe(Layer.provideMerge(FileMemoryFrom(store)))

export const FileMemoryLayer = Layer.suspend(() => FileMemoryFrom(new Map()))
