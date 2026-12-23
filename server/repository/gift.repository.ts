import { Context, Effect, Layer, Option, Stream } from "effect"
import { SecureRandom } from "effect/crypto"

import { DataPath } from "@/shared/config/app.config"
import type { StateError } from "@/shared/dto/error.dto"

import { Disk } from "../adapter/disk.adapter"
import { File } from "../adapter/file.adapter"
import { DiskError, DiskReason, type DiskFile } from "../entity/disk.entity"
import type { Gift, GiftState } from "../entity/gift.entity"
import { DecodeGift, EncodeGift } from "./gift.mapper"
import { FileToState } from "./state.mapper"

/**
 * Files that other apps were given, each in `DATA_DIR/open/<id>/` with a note in `DATA_DIR/gift/<id>.json`. They are not
 * in the system's temporary folder, which would be emptied some time after a crash.
 *
 * A download arrives in `DATA_DIR/partial/<id>/`. It gets its own name in `open` only when it is whole and its note is
 * durable. So whatever is in `partial` was never given to anybody, and a file in `open` without its note is not ours.
 * No name has to be judged.
 */
export interface GiftRepositoryInterface {
  /**
   * Writes a file that nobody may change, and returns once its note is durable. When it fails or is interrupted,
   * nothing remains.
   */
  readonly create: <E, R>(
    name: string,
    size: number,
    body: Stream.Stream<Uint8Array, E, R>
  ) => Effect.Effect<Gift, DiskError | StateError | E, R>
  /** Every gift, those of earlier runs included. */
  readonly list: Effect.Effect<ReadonlyArray<string>, DiskError | StateError>
  /** Those of earlier runs only. */
  readonly earlier: Effect.Effect<ReadonlyArray<string>, DiskError | StateError>
  /** Deletes the downloads that an earlier run did not finish. */
  readonly clear: Effect.Effect<void, DiskError>
  readonly find: (id: string) => Effect.Effect<GiftState, DiskError>
  readonly digest: (file: DiskFile) => Effect.Effect<string, DiskError>
  /** Moves a file or folder to `DATA_DIR/kept/<name>`. False when that name is taken. */
  readonly keep: (file: DiskFile, name: string) => Effect.Effect<boolean, DiskError>
  /** Deletes a file that is still as described. */
  readonly remove: (file: DiskFile) => Effect.Effect<void, DiskError>
  /** Deletes the folder, which must be empty, and then the note. */
  readonly forget: (id: string) => Effect.Effect<void, DiskError | StateError>
}

export class GiftRepository extends Context.Service<GiftRepository, GiftRepositoryInterface>()(
  "find3r/GiftRepository"
) {}

const identifier = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const noteOf = (id: string) => `${DataPath.GIFT}/${id}.json`

/** `directory` is the absolute path of the data directory. */
export const GiftFrom = (directory: string) =>
  Layer.effect(
    GiftRepository,
    Effect.gen(function* () {
      const [disk, file, random] = [yield* Disk, yield* File, yield* SecureRandom.SecureRandom]
      const root = `${directory}/${DataPath.OPEN}`
      const pathOf = (id: string) => `${root}/${id}`
      const draftOf = (id: string) => `${directory}/${DataPath.PARTIAL}/${id}`
      /** Everything this run has begun. */
      const own = new Set<string>()

      /** What is directly in a folder. An absent one is empty. */
      const entryOf = (folder: string) =>
        Stream.runCollect(disk.walk(folder)).pipe(
          Effect.map((found) =>
            found.flatMap((one) => {
              const [, name, ...rest] = one.name.split("/")
              return name === undefined || rest.length > 0 ? [] : [{ ...one, name }]
            })
          ),
          Effect.catchIf(
            ({ reason }) => reason === DiskReason.NOT_FOUND,
            () => Effect.succeed([])
          )
        )
      const removeFolder = (path: string) => disk.remove({ path, name: "", folder: true, size: 0, modifiedEpoch: 0 })
      /** Deletes a folder of `partial`, where everything is ours. */
      const empty = Effect.fnUntraced(function* (path: string) {
        for (const one of yield* entryOf(path)) yield* disk.remove(one)
        yield* removeFolder(path)
      })
      const forget = Effect.fn("GiftRepository.forget")(function* (id: string) {
        yield* removeFolder(pathOf(id))
        yield* Effect.mapError(file.remove(noteOf(id)), FileToState)
      })

      const identify = (entry: ReadonlyArray<DiskFile>) =>
        entry.flatMap(({ folder, name }) => (folder && identifier.test(name) ? [name] : []))
      const list = Effect.gen(function* () {
        const note = yield* Effect.mapError(file.list(DataPath.GIFT), FileToState)
        const id = note.map((name) => name.replace(/\.json$/, "")).filter((one) => identifier.test(one))
        return Array.from(new Set([...identify(yield* entryOf(root)), ...id]))
      })

      return GiftRepository.of({
        create: Effect.fn("GiftRepository.create")(function* (name, size, body) {
          const id = yield* random.uuidV4()
          own.add(id)
          const [path, draft] = [pathOf(id), draftOf(id)]
          const write = Effect.gen(function* () {
            yield* disk.makeFolder(directory, `${DataPath.PARTIAL}/${id}`, { private: true })
            const written = yield* disk.save({ directory: draft, name: id, size, replace: null, private: true }, body)
            const digest = yield* disk.digest(written)
            const { modifiedEpoch } = written
            const text = yield* Effect.orDie(EncodeGift({ name, size, modifiedEpoch, digest }))
            yield* Effect.mapError(file.write(noteOf(id), text), FileToState)
            yield* disk.makeFolder(directory, `${DataPath.OPEN}/${id}`, { private: true })
            yield* disk.move(written, { directory: path, name, locked: true })
            // The next start tries again.
            yield* Effect.ignore(empty(draft))
            return { id, directory: path, written: { size, modifiedEpoch } }
          })
          // Nobody was told of it, so nobody can have changed it.
          const undo = Effect.gen(function* () {
            yield* empty(draft)
            for (const one of yield* entryOf(path)) yield* disk.remove(one)
            yield* forget(id)
          })
          return yield* Effect.onError(write, () => Effect.ignore(undo))
        }),
        list,
        earlier: Effect.map(list, (found) => found.filter((id) => !own.has(id))),
        clear: Effect.gen(function* () {
          const found = identify(yield* entryOf(`${directory}/${DataPath.PARTIAL}`))
          for (const id of found) if (!own.has(id)) yield* empty(draftOf(id))
        }),
        find: Effect.fn("GiftRepository.find")(function* (id) {
          const text = yield* Effect.orElseSucceed(file.read(noteOf(id)), () => Option.none())
          return { note: Option.flatMap(text, DecodeGift), file: yield* entryOf(pathOf(id)) }
        }),
        digest: disk.digest,
        keep: Effect.fn("GiftRepository.keep")(function* (one, name) {
          yield* disk.makeFolder(directory, DataPath.KEPT, { private: true })
          return yield* disk.move(one, { directory: `${directory}/${DataPath.KEPT}`, name }).pipe(
            Effect.as(true),
            Effect.catchIf(
              ({ reason }) => reason === DiskReason.EXISTS,
              () => Effect.succeed(false)
            )
          )
        }),
        remove: disk.remove,
        forget
      })
    })
  )

const absent = Effect.fail(
  new DiskError({ reason: DiskReason.DENIED, path: "", detail: "This server gives no files to other apps." })
)

/** For the web server, which has no apps to give anything to. */
export const GiftAbsentLayer = Layer.succeed(GiftRepository, {
  create: () => absent,
  list: Effect.succeed([]),
  earlier: Effect.succeed([]),
  clear: Effect.void,
  find: () => absent,
  digest: () => absent,
  keep: () => absent,
  remove: () => absent,
  forget: () => absent
})
