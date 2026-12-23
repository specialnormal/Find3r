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
 * Files that other apps were given, each in `DATA_DIR/open/<id>/` with a note beside it. They are not in the system's
 * temporary folder, which would be emptied some time after a crash.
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
const noteOf = (id: string) => `${DataPath.OPEN}/${id}.json`

/** `directory` is the absolute path of the data directory. */
export const GiftFrom = (directory: string) =>
  Layer.effect(
    GiftRepository,
    Effect.gen(function* () {
      const [disk, file, random] = [yield* Disk, yield* File, yield* SecureRandom.SecureRandom]
      const root = `${directory}/${DataPath.OPEN}`
      const pathOf = (id: string) => `${root}/${id}`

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
      const forget = Effect.fn("GiftRepository.forget")(function* (id: string) {
        const path = pathOf(id)
        yield* disk.remove({ path, name: id, folder: true, size: 0, modifiedEpoch: 0 })
        yield* Effect.mapError(file.remove(noteOf(id)), FileToState)
      })

      return GiftRepository.of({
        create: Effect.fn("GiftRepository.create")(function* (name, size, body) {
          const id = yield* random.uuidV4()
          const path = pathOf(id)
          const write = Effect.gen(function* () {
            yield* disk.makeFolder(directory, `${DataPath.OPEN}/${id}`, { private: true })
            const written = yield* disk.save(
              { directory: path, name, size, replace: null, private: true, locked: true },
              body
            )
            const digest = yield* disk.digest(written)
            const { modifiedEpoch } = written
            const text = yield* Effect.orDie(EncodeGift({ name, size, modifiedEpoch, digest }))
            yield* Effect.mapError(file.write(noteOf(id), text), FileToState)
            return { id, directory: path, written: { size, modifiedEpoch } }
          })
          // Nobody was told of it, so nobody can have changed it.
          const undo = Effect.gen(function* () {
            for (const one of yield* entryOf(path)) yield* disk.remove(one)
            yield* forget(id)
          })
          return yield* Effect.onError(write, () => Effect.ignore(undo))
        }),
        list: Effect.gen(function* () {
          const folder = (yield* entryOf(root)).filter((one) => one.folder).map(({ name }) => name)
          const note = yield* Effect.mapError(file.list(DataPath.OPEN), FileToState)
          const id = [...folder, ...note.map((name) => name.replace(/\.json$/, ""))]
          return Array.from(new Set(id.filter((one) => identifier.test(one))))
        }),
        find: Effect.fn("GiftRepository.find")(function* (id) {
          const text = yield* Effect.orElseSucceed(file.read(noteOf(id)), () => Option.none())
          return { note: Option.flatMap(text, DecodeGift), file: yield* entryOf(pathOf(id)) }
        }),
        digest: disk.digest,
        keep: Effect.fn("GiftRepository.keep")(function* (one, name) {
          yield* disk.makeFolder(directory, DataPath.KEPT, { private: true })
          return yield* disk.move(one, `${directory}/${DataPath.KEPT}`, name).pipe(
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
  find: () => absent,
  digest: () => absent,
  keep: () => absent,
  remove: () => absent,
  forget: () => absent
})
