import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option } from "effect"

import { AppWarning, KeySourceName } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"

import { VaultMemoryRepositoryFrom, type VaultMemoryOption } from "../repository/vault.memory.repository"
import { VaultRepository } from "../repository/vault.repository"
import { VaultUsecase, VaultUsecaseLayer } from "./vault.usecase"

const { DATA_FILE, ENV, ENV_FILE, KEYCHAIN } = KeySourceName
const key = (fill: number) => new Uint8Array(32).fill(fill)
const recorded = (source: KeySourceName, fill: number) =>
  ({ version: 1, source, fingerprint: `print-${fill}`, warning: [] }) as const

/** Starts Find3r on this directory, then reports the outcome and what the directory holds afterwards. */
const start = (option: VaultMemoryOption) =>
  Effect.gen(function* () {
    const [usecase, repository] = [yield* VaultUsecase, yield* VaultRepository]
    const outcome = yield* usecase.unlock.pipe(
      Effect.match({ onFailure: ({ reason }) => reason, onSuccess: (state) => state })
    )
    const record = Option.getOrUndefined(yield* repository.record)
    const file = yield* Effect.option(repository.readKey(DATA_FILE))
    return { outcome, source: record?.source, print: record?.fingerprint, file: Option.isSome(Option.flatten(file)) }
  }).pipe(Effect.provide(Layer.provideMerge(VaultUsecaseLayer, VaultMemoryRepositoryFrom(option))))

const every = [ENV_FILE, ENV, DATA_FILE]

it.effect("prefers the key file, then the variable, and creates nothing", () =>
  Effect.gen(function* () {
    const both = yield* start({ supported: every, key: { [ENV_FILE]: key(3), [ENV]: key(4) } })
    expect(both).toEqual({
      outcome: { source: ENV_FILE, warning: [] },
      source: ENV_FILE,
      print: "print-3",
      file: false
    })
    const one = yield* start({ supported: [ENV, DATA_FILE], key: { [ENV]: key(4) } })
    expect(one).toMatchObject({ outcome: { source: ENV }, print: "print-4", file: false })
  })
)

it.effect("generates a key only for an empty directory, and warns that it lies beside the data", () =>
  Effect.gen(function* () {
    const fresh = yield* start({})
    expect(fresh).toEqual({
      outcome: { source: DATA_FILE, warning: [AppWarning.KEY_BESIDE_DATA] },
      source: DATA_FILE,
      print: "print-1",
      file: true
    })
    const orphan = yield* start({ hasCiphertext: true })
    expect(orphan).toEqual({ outcome: StateReason.KEY_MISSING, source: undefined, print: undefined, file: false })
    const present = yield* start({ hasCiphertext: true, key: { [DATA_FILE]: key(5) } })
    expect(present).toMatchObject({ outcome: StateReason.KEY_MISSING, source: undefined })
  })
)

it.effect("adopts the key of a first start that stopped before it was recorded", () =>
  Effect.gen(function* () {
    expect(yield* start({ key: { [DATA_FILE]: key(6) } })).toMatchObject({ source: DATA_FILE, print: "print-6" })
  })
)

it.effect("refuses a configured key that is missing or invalid, whatever else would work", () =>
  Effect.gen(function* () {
    const refused = [
      yield* start({ supported: every, key: { [ENV_FILE]: null, [ENV]: key(4) } }),
      yield* start({ supported: every, key: { [ENV_FILE]: key(3), [ENV]: null } }),
      yield* start({ supported: [ENV, DATA_FILE], key: { [ENV]: null, [DATA_FILE]: key(5) } }),
      yield* start({ supported: [ENV_FILE, DATA_FILE] }),
      yield* start({ supported: [ENV_FILE, DATA_FILE], unavailable: [ENV_FILE] })
    ]
    expect(refused.map(({ outcome }) => outcome)).toEqual([
      StateReason.KEY_INVALID,
      StateReason.KEY_INVALID,
      StateReason.KEY_INVALID,
      StateReason.KEY_MISSING,
      StateReason.KEY_UNAVAILABLE
    ])
    expect(refused.every(({ source }) => source === undefined)).toBe(true)
  })
)

it.effect("never replaces a damaged key file", () =>
  Effect.gen(function* () {
    expect(yield* start({ key: { [DATA_FILE]: null } })).toMatchObject({
      outcome: StateReason.KEY_INVALID,
      source: undefined
    })
  })
)

it.effect("tries the recorded source only, and never switches", () =>
  Effect.gen(function* () {
    const record = recorded(DATA_FILE, 5)
    const good = yield* start({ record, hasCiphertext: true, key: { [DATA_FILE]: key(5) } })
    expect(good.outcome).toEqual({ source: DATA_FILE, warning: [] })
    const failed = [
      yield* start({ record }),
      yield* start({ record, key: { [DATA_FILE]: key(6) } }),
      yield* start({ record, key: { [DATA_FILE]: null } }),
      yield* start({ record: recorded(ENV, 5), key: { [DATA_FILE]: key(5) } }),
      yield* start({ record: recorded(KEYCHAIN, 5), supported: [KEYCHAIN, DATA_FILE], unavailable: [KEYCHAIN] }),
      yield* start({ record: recorded(ENV_FILE, 5), supported: every, key: { [ENV]: key(5) } })
    ]
    expect(failed.map(({ outcome }) => outcome)).toEqual([
      StateReason.KEY_MISSING,
      StateReason.KEY_WRONG,
      StateReason.KEY_INVALID,
      StateReason.KEY_MISSING,
      StateReason.KEY_UNAVAILABLE,
      StateReason.KEY_MISSING
    ])
    expect(failed.map(({ file }) => file)).toEqual([false, true, false, true, false, false])
  })
)

it.effect("refuses an invalid configured key even when the recorded source works", () =>
  Effect.gen(function* () {
    const record = recorded(DATA_FILE, 5)
    const stored = { [DATA_FILE]: key(5) }
    expect(yield* start({ record, supported: every, key: { ...stored, [ENV]: null } })).toMatchObject({
      outcome: StateReason.KEY_INVALID
    })
    expect(yield* start({ record, supported: every, key: { ...stored, [ENV]: key(9) } })).toMatchObject({
      outcome: { source: DATA_FILE }
    })
  })
)

it.effect("moves the key of an older version out of the password store, once", () =>
  Effect.gen(function* () {
    const former = recorded(KEYCHAIN, 5)
    const supported = [KEYCHAIN, DATA_FILE]
    const moved = yield* start({ former, supported, hasCiphertext: true, key: { [KEYCHAIN]: key(5) } })
    expect(moved).toEqual({
      outcome: { source: DATA_FILE, warning: [AppWarning.KEY_BESIDE_DATA] },
      source: DATA_FILE,
      print: "print-5",
      file: true
    })
    const refused = [
      yield* start({ former, supported, hasCiphertext: true, unavailable: [KEYCHAIN] }),
      yield* start({ former, supported, hasCiphertext: true }),
      yield* start({ former, supported, hasCiphertext: true, key: { [KEYCHAIN]: key(6) } })
    ]
    expect(refused.map(({ outcome }) => outcome)).toEqual([
      StateReason.KEY_UNAVAILABLE,
      StateReason.KEY_MISSING,
      StateReason.KEY_WRONG
    ])
    expect(refused.every(({ file, source }) => !file && source === undefined)).toBe(true)
    // Another key in the data directory is somebody's, so it is not replaced.
    const taken = { [KEYCHAIN]: key(5), [DATA_FILE]: key(6) }
    expect(yield* start({ former, supported, hasCiphertext: true, key: taken })).toMatchObject({
      outcome: StateReason.WRITE,
      source: undefined
    })
  })
)

it.effect("does not ask again when a start stopped after the key was moved", () =>
  Effect.gen(function* () {
    const former = recorded(KEYCHAIN, 5)
    const option = { former, supported: [KEYCHAIN, DATA_FILE], hasCiphertext: true, unavailable: [KEYCHAIN] }
    expect(yield* start({ ...option, key: { [DATA_FILE]: key(5) } })).toMatchObject({
      source: DATA_FILE,
      print: "print-5"
    })
    expect(yield* start({ ...option, key: { [DATA_FILE]: key(6) } })).toMatchObject({
      outcome: StateReason.KEY_UNAVAILABLE,
      source: undefined
    })
    // The operator's mistake shows before the move, not at the start after it.
    const named = { ...option, supported: [ENV, ...option.supported], key: { [DATA_FILE]: key(5), [ENV]: null } }
    expect(yield* start(named)).toMatchObject({ outcome: StateReason.KEY_INVALID, source: undefined })
  })
)

it.effect("does not ask the password store when no remote needs its key", () =>
  Effect.gen(function* () {
    const former = recorded(KEYCHAIN, 5)
    const supported = [KEYCHAIN, DATA_FILE]
    expect(yield* start({ former, supported, unavailable: [KEYCHAIN] })).toMatchObject({
      outcome: { source: DATA_FILE },
      source: DATA_FILE,
      print: "print-1",
      file: true
    })
  })
)

it.effect("takes over an older version's record with any other key as it is", () =>
  Effect.gen(function* () {
    const warning = [AppWarning.KEYCHAIN_UNAVAILABLE, AppWarning.KEY_BESIDE_DATA]
    const former = { ...recorded(DATA_FILE, 5), warning }
    expect(yield* start({ former, hasCiphertext: true, key: { [DATA_FILE]: key(5) } })).toMatchObject({
      outcome: { source: DATA_FILE, warning },
      print: "print-5"
    })
    expect(yield* start({ former: recorded(ENV, 5), supported: every, key: { [ENV]: key(5) } })).toMatchObject({
      outcome: { source: ENV },
      file: false
    })
  })
)

it.effect("answers later calls with the first result", () =>
  Effect.gen(function* () {
    const usecase = yield* VaultUsecase
    const [first, second] = yield* Effect.all([usecase.unlock, usecase.unlock], { concurrency: 2 })
    expect(second).toBe(first)
  }).pipe(Effect.provide(Layer.provide(VaultUsecaseLayer, VaultMemoryRepositoryFrom({}))))
)
