import { Effect, Layer, Option } from "effect"

import { Place, PlaceError } from "./place.adapter"

/**
 * Directories by path, each with its files. `fixed` ones cannot be moved, as when they lie on another disk. In `held` ones
 * another process runs.
 */
export const PlaceMemoryFrom = (
  disk: Map<string, Map<string, string>>,
  fixed: ReadonlyArray<string> = [],
  held: ReadonlyArray<string> = []
) => {
  const holder = new Set(held)
  const put = (directory: string, name: string, content: string) =>
    Effect.sync(() => void disk.set(directory, new Map([...(disk.get(directory) ?? []), [name, content]])))
  return Layer.succeed(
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
        Effect.suspend(() => (disk.get(directory)?.has(name) ? Effect.void : put(directory, name, content))),
      put,
      read: (directory, name) => Effect.sync(() => Option.fromUndefinedOr(disk.get(directory)?.get(name))),
      hold: (directory) =>
        Effect.acquireRelease(
          Effect.suspend(() => {
            if (holder.has(directory)) return Effect.fail(new PlaceError({ code: "LOCKED" }))
            holder.add(directory)
            return Effect.void
          }),
          () => Effect.sync(() => holder.delete(directory))
        ),
      list: (directory, folder) =>
        Effect.sync(() =>
          Array.from(disk.get(directory)?.keys() ?? [])
            .filter((name) => name.startsWith(`${folder}/`))
            .map((name) => name.slice(folder.length + 1))
        )
    })
  )
}
