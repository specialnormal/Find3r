import fs from "node:fs/promises"
import { dirname, join } from "node:path"

import { Effect, Layer } from "effect"

import { CodeOf, SyncFolder, WhileShared } from "./durable.bun.adapter"
import { File, FileReason } from "./file.adapter"
import { FileBunFrom } from "./file.bun.adapter"
import { Place, PlaceError } from "./place.adapter"

const step = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (error) => new PlaceError({ code: CodeOf(error) }) })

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
      Effect.flatMap(File, (file) => file.create(name, content)).pipe(
        Effect.catchIf(
          ({ reason }) => reason === FileReason.EXISTS,
          () => Effect.void
        ),
        Effect.mapError(({ detail }) => new PlaceError({ code: detail })),
        Effect.provide(FileBunFrom(directory))
      )
  })
)
