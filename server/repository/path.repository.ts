import { Context, Effect, Layer, Stream } from "effect"

import { Disk } from "../adapter/disk.adapter"
import { DiskError, DiskReason, type DiskAccess } from "../entity/disk.entity"

/** Local files as usecases see them: for `PathPlan`, `PreviewFetch` and the jobs they create. */
export class PathRepository extends Context.Service<PathRepository, DiskAccess>()("find3r/PathRepository") {}

export const PathLayer = Layer.effect(
  PathRepository,
  Effect.map(Disk, (disk) => PathRepository.of(disk))
)

const absent = (path: string) =>
  new DiskError({ reason: DiskReason.DENIED, path, detail: "This server has no access to local files." })

/** For the web server, whose operator must never reach the server's own disk through a job. */
export const PathAbsentLayer = Layer.succeed(PathRepository, {
  walk: (path) => Stream.fail(absent(path)),
  child: (path) => Effect.fail(absent(path)),
  read: ({ path }) => Stream.fail(absent(path)),
  exist: (directory) => Effect.fail(absent(directory)),
  fit: (name) => name,
  collide: () => [],
  save: ({ directory }) => Effect.fail(absent(directory)),
  saveRange: ({ directory }) => Effect.fail(absent(directory)),
  makeFolder: (directory) => Effect.fail(absent(directory)),
  digest: ({ path }) => Effect.fail(absent(path)),
  move: ({ path }) => Effect.fail(absent(path)),
  remove: ({ path }) => Effect.fail(absent(path)),
  free: (path) => Effect.fail(absent(path)),
  temporary: Effect.fail(absent(""))
})
