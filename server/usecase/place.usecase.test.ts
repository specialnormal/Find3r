import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { DataPath } from "@/shared/config/app.config"

import { PlaceMemoryFrom } from "../adapter/place.memory.adapter"
import { PlaceLayer } from "../repository/place.repository"
import { PlaceUsecase, PlaceUsecaseLayer } from "./place.usecase"

const { DESK, IGNORE, LOCK, REMOTE, STORE, VAULT } = DataPath
const [current, former] = ["/new", "/old"]

type Disk = Map<string, Map<string, string>>
const start = (
  disk: Disk,
  option: {
    readonly fixed?: ReadonlyArray<string>
    readonly held?: ReadonlyArray<string>
    readonly refuse?: boolean
  } = {}
) =>
  Effect.gen(function* () {
    const upgraded: string[] = []
    const directory = yield* (yield* PlaceUsecase)
      .settle(current, former, (path) =>
        Effect.suspend(() => {
          upgraded.push(path)
          if (option.refuse) return Effect.fail("refused" as const)
          disk.get(path)?.set(STORE, "")
          return Effect.void
        })
      )
      .pipe(Effect.catch((error) => Effect.succeed(error)))
    return { directory, upgraded }
  }).pipe(
    Effect.provide(
      PlaceUsecaseLayer.pipe(Layer.provide(PlaceLayer), Layer.provide(PlaceMemoryFrom(disk, option.fixed, option.held)))
    )
  )
const old = () =>
  new Map(
    [
      [LOCK, ""],
      [VAULT, "{}"],
      [DESK, "desk"]
    ].map(([name = "", text = ""]) => [name, text])
  )
const nameIn = (disk: Disk, directory: string) => Array.from(disk.get(directory)?.keys() ?? []).sort()

it.effect("starts in the new place, and hides it from Git", () =>
  Effect.gen(function* () {
    const disk: Disk = new Map()
    expect(yield* start(disk)).toEqual({ directory: current, upgraded: [] })
    expect(nameIn(disk, current)).toEqual([IGNORE])
    expect(nameIn(disk, former)).toEqual([])
  })
)

it.effect("brings an older version's data along once, and stops that version from starting empty", () =>
  Effect.gen(function* () {
    const disk: Disk = new Map([[former, old()]])
    expect(yield* start(disk)).toEqual({ directory: current, upgraded: [former] })
    expect(disk.get(current)?.get(DESK)).toBe("desk")
    expect(nameIn(disk, former)).toEqual([VAULT])
    expect(JSON.parse(disk.get(former)?.get(VAULT) ?? "")).toMatchObject({ version: 2 })
    expect(yield* start(disk)).toEqual({ directory: current, upgraded: [] })
    // The older version made its lock there before it stopped.
    disk.get(former)?.set(LOCK, "")
    expect(yield* start(disk)).toEqual({ directory: current, upgraded: [] })
  })
)

it.effect("leaves the mark at the next start when the last one stopped right after the move", () =>
  Effect.gen(function* () {
    const disk: Disk = new Map([[current, new Map([...old(), [STORE, ""]])]])
    yield* start(disk)
    expect(nameIn(disk, former)).toEqual([VAULT])
    // Somebody whose data was never anywhere else gets no such folder.
    const fresh: Disk = new Map([[current, new Map([[STORE, ""]])]])
    yield* start(fresh)
    expect(nameIn(fresh, former)).toEqual([])
  })
)

it.effect("stops an older version that started empty before the mark was there, but never takes remotes from it", () =>
  Effect.gen(function* () {
    const moved = () => new Map([...old(), [STORE, ""]])
    const empty: Disk = new Map([
      [current, moved()],
      [former, old()]
    ])
    expect(yield* start(empty)).toEqual({ directory: current, upgraded: [] })
    expect(JSON.parse(empty.get(former)?.get(VAULT) ?? "")).toMatchObject({ version: 2 })
    const used: Disk = new Map([
      [current, moved()],
      [former, new Map([...old(), [`${REMOTE}/a.json`, "{}"]])]
    ])
    expect(yield* start(used)).toEqual({ directory: current, upgraded: [] })
    expect(used.get(former)?.get(VAULT)).toBe("{}")

    // It still runs and may save a remote at any moment. The next start tries again.
    const busy: Disk = new Map([
      [current, moved()],
      [former, old()]
    ])
    expect(yield* start(busy, { held: [former] })).toEqual({ directory: current, upgraded: [] })
    expect(busy.get(former)?.get(VAULT)).toBe("{}")
  })
)

it.effect("changes no place when the upgrade is refused", () =>
  Effect.gen(function* () {
    const disk: Disk = new Map([[former, old()]])
    expect((yield* start(disk, { refuse: true })).directory).toBe("refused")
    expect(Array.from(disk.keys())).toEqual([former])
  })
)

it.effect("stays where the data is when that cannot be moved, and tries again", () =>
  Effect.gen(function* () {
    const disk: Disk = new Map([[former, old()]])
    expect((yield* start(disk, { fixed: [former] })).directory).toBe(former)
    expect(nameIn(disk, former)).toContain(STORE)
    expect((yield* start(disk)).directory).toBe(current)
  })
)
