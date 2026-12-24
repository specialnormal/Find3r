import fs from "node:fs/promises"
import { dirname, join } from "node:path"

import { Effect, Layer } from "effect"

import { CodeOf, SyncFolder, WhileShared } from "./durable.bun.adapter"
import { File, FileReason, type FileError } from "./file.adapter"
import { FileBunFrom } from "./file.bun.adapter"
import { Place, PlaceError } from "./place.adapter"

const step = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (error) => new PlaceError({ code: CodeOf(error) }) })

/** Without the lock: nobody but Find3r uses these files, and each of them changes as a whole. */
const within = <A>(directory: string, work: (file: File["Service"]) => Effect.Effect<A, FileError>) =>
  Effect.flatMap(File, work).pipe(
    Effect.mapError(({ detail }) => new PlaceError({ code: detail })),
    Effect.provide(FileBunFrom(directory))
  )

export const PlaceBunLayer = Layer.succeed(
  Place,
  Place.of({
    holds: (directory, name) =>
      Effect.promise(() =>
        fs.lstat(join(directory, name)).then(
          () => true,
          () => false
        )
      ),
    move: (from, to) =>
      Effect.uninterruptible(
        step(async () => {
          await fs.mkdir(dirname(to), { recursive: true, mode: 0o700 })
          await WhileShared(() => fs.rename(from, to))
          // It has moved. Should a power cut undo that, the old place is whole and the next start moves it again.
          for (const path of [to, from]) await SyncFolder(dirname(path)).catch(() => undefined)
        })
      ),
    leave: (directory, name, content) =>
      within(directory, (file) =>
        Effect.catchIf(
          file.create(name, content),
          ({ reason }) => reason === FileReason.EXISTS,
          () => Effect.void
        )
      ),
    put: (directory, name, content) => within(directory, (file) => file.write(name, content)),
    read: (directory, name) => within(directory, (file) => file.read(name)),
    list: (directory, folder) => within(directory, (file) => file.list(folder))
  })
)
