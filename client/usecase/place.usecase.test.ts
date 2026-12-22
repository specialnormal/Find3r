import { expect, it } from "@effect/vitest"

import { FolderRow, SampleLocation } from "@/client/adapter/finder.memory.adapter"
import { HistoryLimit } from "@/client/config/finder.config"
import { FolderPrefix } from "@/shared/dto/key.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { Above, CanGo, CurrentPlace, EmptyHistory, Forget, Go, Inside, PlaceName, Trail, Visit } from "./place.usecase"

const at = (prefix: string) => ({ ...SampleLocation, prefix: FolderPrefix.make(prefix) })
const elsewhere = { ...SampleLocation, remoteId: RemoteId.make("1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11") }

it("goes back and forward, and forgets the way forward after a detour", () => {
  const walked = [at(""), at("trip/"), at("trip/day/")].reduce(Visit, EmptyHistory)
  expect(CurrentPlace(Go(walked, -1))).toEqual(at("trip/"))
  expect(CurrentPlace(Go(Go(walked, -1), 1))).toEqual(at("trip/day/"))
  const detour = Visit(Go(Go(walked, -1), -1), at("music/"))
  expect(detour.entry).toEqual([at(""), at("music/")])
  expect(CanGo(detour, 1)).toBe(false)
  expect(Go(detour, 1)).toBe(detour)
})

it("adds nothing for staying put and keeps a bounded past", () => {
  const once = Visit(EmptyHistory, at(""))
  expect(Visit(once, at(""))).toBe(once)
  const long = Array.from({ length: HistoryLimit + 5 }, (_, index) => at(`${index}/`)).reduce(Visit, EmptyHistory)
  expect(long.entry).toHaveLength(HistoryLimit)
  expect(CurrentPlace(long)).toEqual(at(`${HistoryLimit + 4}/`))
})

it("cannot go back into a removed remote", () => {
  const mixed = [at(""), elsewhere, at("trip/")].reduce(Visit, EmptyHistory)
  expect(Forget(mixed, elsewhere.remoteId)).toEqual({ entry: [at(""), at("trip/")], index: 1 })
  expect(CurrentPlace(Forget(Visit(EmptyHistory, elsewhere), elsewhere.remoteId))).toBeUndefined()
  expect(CurrentPlace(Forget(Go(mixed, -1), elsewhere.remoteId))).toEqual(at("trip/"))
})

it("climbs from a folder to its bucket and names each stop", () => {
  const deep = Inside(at("trip/"), FolderRow("trip/%E0%B8%81/"))
  expect(Trail(deep).map(PlaceName)).toEqual(["photo", "trip", "ก"])
  expect(Above(at(""))).toBeUndefined()
})
