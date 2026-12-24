import { expect, it } from "@effect/vitest"
import { DateTime, Effect, Fiber, Layer, Option } from "effect"
import { TestClock } from "effect/testing"

import { DataPath } from "@/shared/config/app.config"
import { Archive, ArchiveName, ReleaseUrl, UpdateState } from "@/shared/config/update.config"

import { FileMemory, FileMemoryLayer } from "../adapter/file.memory.adapter"
import { LinkMemoryFrom, MakeLinkMemory } from "../adapter/link.memory.adapter"
import { ReleaseLayer } from "../repository/release.repository"
import { UpdateLayer, UpdateRepository } from "../repository/update.repository"
import { IsNewer, UpdateUsecase, UpdateUsecaseFrom, type UpdateSetting } from "./update.usecase"

const world = (option: Partial<UpdateSetting> = {}, before: Layer.Layer<never, never, FileMemory> = Layer.empty) => {
  const link = MakeLinkMemory()
  const publish = (version: string, hasPackage = true) => {
    link.answer.set(ReleaseUrl.LATEST, { status: 302, location: `${ReleaseUrl.TAG}${version}` })
    link.answer.set(`${ReleaseUrl.FILE}${version}/${ArchiveName[Archive.MAC](version)}`, {
      status: hasPackage ? 302 : 404,
      location: null
    })
  }
  const setting = { enabled: true, archive: Option.some(Archive.MAC), version: "0.5.0", ...option }
  const layer = UpdateUsecaseFrom(setting).pipe(
    Layer.provide(Layer.mergeAll(UpdateLayer, ReleaseLayer.pipe(Layer.provide(LinkMemoryFrom(link))))),
    Layer.provide(before),
    Layer.provideMerge(FileMemoryLayer),
    Layer.provide(DateTime.layerCurrentZoneNamed("UTC"))
  )
  return { link, publish, layer }
}

it("orders versions by their numbers", () => {
  expect(IsNewer("0.10.0", "0.9.9")).toBe(true)
  expect(IsNewer("1.0.0", "0.99.99")).toBe(true)
  expect(IsNewer("0.5.0", "0.5.0")).toBe(false)
  expect(IsNewer("0.4.9", "0.5.0")).toBe(false)
  // An Edge build of a version comes before that version.
  expect(IsNewer("0.5.0", "0.5.0-edge.1")).toBe(true)
  expect(IsNewer("0.5.0-edge.1", "0.5.0")).toBe(false)
})

it.effect("asks nobody before the user agrees, and then once a day", () => {
  const { layer, link, publish } = world()
  return Effect.gen(function* () {
    const usecase = yield* UpdateUsecase
    publish("0.6.0")
    const nothing = { enabled: true, automatic: null, state: null, latest: null, checked: null }
    expect(yield* usecase.recall(undefined)).toEqual(nothing)
    expect(yield* usecase.check({ due: true })).toEqual(nothing)
    yield* usecase.choose({ automatic: false })
    expect(yield* usecase.check({ due: true })).toEqual({ ...nothing, automatic: false })
    expect(link.asked).toEqual([])

    yield* usecase.choose({ automatic: true })
    const found = yield* usecase.check({ due: true })
    expect(found).toMatchObject({ automatic: true, state: UpdateState.AVAILABLE, latest: "0.6.0" })
    expect(found.checked).toMatchObject({ epoch: 0 })
    expect(link.asked).toHaveLength(2)
    yield* TestClock.adjust("23 hours")
    expect(yield* usecase.check({ due: true })).toEqual(found)
    expect(link.asked).toHaveLength(2)
    yield* TestClock.adjust("1 hour")
    yield* usecase.check({ due: true })
    expect(link.asked).toHaveLength(4)
  }).pipe(Effect.provide(layer))
})

it.effect("counts a look that failed, keeps what was known, and tells only who asked", () => {
  const { layer, link, publish } = world()
  return Effect.gen(function* () {
    const usecase = yield* UpdateUsecase
    publish("0.6.0")
    yield* usecase.choose({ automatic: true })
    yield* usecase.check({ due: false })
    link.answer.clear()
    yield* TestClock.adjust("1 day")
    expect(yield* usecase.check({ due: true })).toMatchObject({ state: UpdateState.AVAILABLE, latest: "0.6.0" })
    const count = link.asked.length
    yield* usecase.check({ due: true })
    expect(link.asked).toHaveLength(count)
    expect(yield* usecase.check({ due: false })).toMatchObject({ state: UpdateState.UNKNOWN })
    expect(yield* usecase.recall(undefined)).toMatchObject({ state: UpdateState.AVAILABLE })
  }).pipe(Effect.provide(layer))
})

it.effect("offers only what this computer can use", () => {
  const { layer, link, publish } = world()
  return Effect.gen(function* () {
    const usecase = yield* UpdateUsecase
    for (const version of ["0.5.0", "0.4.0"]) {
      publish(version)
      expect(yield* usecase.check({ due: false })).toMatchObject({ state: UpdateState.NEWEST, latest: null })
    }
    // Nothing newer, so its package is of no interest.
    expect(link.asked).toEqual([ReleaseUrl.LATEST, ReleaseUrl.LATEST])
    publish("0.6.0", false)
    expect(yield* usecase.check({ due: false })).toMatchObject({ state: UpdateState.NEWEST, latest: null })
    publish("0.6.0")
    expect(yield* usecase.check({ due: false })).toMatchObject({ state: UpdateState.AVAILABLE, latest: "0.6.0" })
  }).pipe(Effect.provide(layer))
})

it.effect("tells a server that was built by hand of any newer version", () => {
  const { layer, link, publish } = world({ archive: Option.none() })
  return Effect.gen(function* () {
    publish("0.6.0", false)
    const usecase = yield* UpdateUsecase
    expect(yield* usecase.check({ due: false })).toMatchObject({ state: UpdateState.AVAILABLE, latest: "0.6.0" })
    expect(link.asked).toEqual([ReleaseUrl.LATEST])
  }).pipe(Effect.provide(layer))
})

it.effect("no longer offers what has been installed since", () => {
  const found = { epoch: 5, version: "0.6.0", ready: true }
  const written = Layer.effectDiscard(
    Effect.flatMap(FileMemory, ({ plant }) =>
      plant(DataPath.UPDATE, JSON.stringify({ automatic: true, asked: 5, found }))
    )
  )
  const { layer } = world({ version: "0.6.0" }, written)
  return Effect.gen(function* () {
    const told = yield* (yield* UpdateUsecase).recall(undefined)
    expect(told).toMatchObject({ automatic: true, state: UpdateState.NEWEST, latest: null })
  }).pipe(Effect.provide(layer))
})

it.effect("asks once when several windows want to know", () => {
  const { layer, link, publish } = world()
  return Effect.gen(function* () {
    const usecase = yield* UpdateUsecase
    publish("0.5.0")
    yield* usecase.choose({ automatic: true })
    const all = yield* Effect.forkChild(
      Effect.all([usecase.check({ due: true }), usecase.check({ due: true })], { concurrency: "unbounded" })
    )
    yield* Fiber.join(all)
    expect(link.asked).toHaveLength(1)
  }).pipe(Effect.provide(layer))
})

it.effect("counts a look that was cut off", () => {
  const { layer, link, publish } = world()
  return Effect.gen(function* () {
    const usecase = yield* UpdateUsecase
    publish("0.6.0")
    yield* usecase.choose({ automatic: true })
    link.silent.add(ReleaseUrl.LATEST)
    const look = yield* Effect.forkChild(usecase.check({ due: true }), { startImmediately: true })
    yield* TestClock.adjust("1 millis")
    expect(link.asked).toHaveLength(1)
    yield* Fiber.interrupt(look)
    yield* usecase.check({ due: true })
    expect(link.asked).toHaveLength(1)
  }).pipe(Effect.provide(layer))
})

it.effect("asks nobody once a no is kept, even when a daily look was about to", () => {
  const link = MakeLinkMemory()
  // The disk is slow, so the look waits behind the answer that is being written.
  const slow = Layer.succeed(UpdateRepository, {
    recall: Effect.succeed({ automatic: true, asked: null, found: null }),
    save: () => Effect.sleep("1 second")
  })
  const layer = UpdateUsecaseFrom({ enabled: true, archive: Option.none() }).pipe(
    Layer.provide(Layer.mergeAll(slow, ReleaseLayer.pipe(Layer.provide(LinkMemoryFrom(link))))),
    Layer.provide(DateTime.layerCurrentZoneNamed("UTC"))
  )
  return Effect.gen(function* () {
    const usecase = yield* UpdateUsecase
    const no = yield* Effect.forkChild(usecase.choose({ automatic: false }), { startImmediately: true })
    const look = yield* Effect.forkChild(usecase.check({ due: true }), { startImmediately: true })
    yield* TestClock.adjust("1 minute")
    expect(yield* Fiber.join(no)).toMatchObject({ automatic: false })
    expect(yield* Fiber.join(look)).toMatchObject({ automatic: false })
    expect(link.asked).toEqual([])
  }).pipe(Effect.provide(layer))
})

it.effect("tells what it found even when that cannot be kept, but never a choice that was not kept", () => {
  const { layer, publish } = world()
  return Effect.gen(function* () {
    const usecase = yield* UpdateUsecase
    publish("0.6.0")
    yield* (yield* FileMemory).failAfter(0)
    expect(yield* usecase.check({ due: false })).toMatchObject({ state: UpdateState.AVAILABLE, latest: "0.6.0" })
    expect(yield* Effect.flip(usecase.choose({ automatic: true }))).toMatchObject({ _tag: "StateError" })
    expect(yield* usecase.recall(undefined)).toMatchObject({ automatic: null })
  }).pipe(Effect.provide(layer))
})

it.effect("asks nobody and offers nothing when the operator turned it off", () => {
  const { layer, link, publish } = world({ enabled: false })
  return Effect.gen(function* () {
    publish("0.6.0")
    const usecase = yield* UpdateUsecase
    const off = { enabled: false, automatic: null, state: null, latest: null, checked: null }
    expect(yield* usecase.recall(undefined)).toEqual(off)
    expect(yield* usecase.check({ due: false })).toEqual(off)
    expect(yield* usecase.choose({ automatic: true })).toEqual(off)
    expect(link.asked).toEqual([])
  }).pipe(Effect.provide(layer))
})
