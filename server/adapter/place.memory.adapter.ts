import { Effect, Layer } from "effect"

import { Place, PlaceError } from "./place.adapter"

/** Directories by path, each with its files. `fixed` ones cannot be moved, as when they lie on another disk. */
export const PlaceMemoryFrom = (disk: Map<string, Map<string, string>>, fixed: ReadonlyArray<string> = []) =>
  Layer.succeed(
    Place,
    Place.of({
      holds: (directory, name) => Effect.sync(() => disk.get(directory)?.has(name) ?? false),
      move: (from, to) =>
        Effect.suspend(() => {
          const [found, there] = [disk.get(from), disk.get(to)]
          if (!found) return new PlaceError({ code: "ENOENT" })
          if (fixed.includes(from)) return new PlaceError({ code: "EXDEV" })
          if (there && there.size > 0) return new PlaceError({ code: "ENOTEMPTY" })
          disk.delete(from)
          disk.set(to, found)
          return Effect.void
        }),
      leave: (directory, name, content) =>
        Effect.sync(() => {
          const file = disk.get(directory) ?? new Map<string, string>()
          if (!file.has(name)) file.set(name, content)
          disk.set(directory, file)
        })
    })
  )
