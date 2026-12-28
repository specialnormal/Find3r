import { expect, it } from "@effect/vitest"
import { DateTime, Schema } from "effect"

import { ProviderReason, RemoteReason, StateReason } from "@/shared/config/error.config"
import { JobKind, JobState } from "@/shared/config/job.config"
import { Provider } from "@/shared/config/remote.config"
import { ReportLimit } from "@/shared/config/report.config"

import {
  Attribute,
  TimeName,
  TrafficDirection,
  TrafficName,
  TrafficRequest,
  UsageName,
  type Batch
} from "../entity/report.entity"
import {
  DayOf,
  IsRecent,
  JoinBatch,
  JoinCount,
  JoinTime,
  JoinTraffic,
  JoinTrafficBatch,
  MakeSampler,
  MakeTraffic,
  RoundByte,
  RoundTime
} from "./pending.usecase"

it("rounds a time to two digits of whole milliseconds", () => {
  for (const [from, to] of [
    [Number.NaN, 0],
    [-5, 0],
    [0.9, 0],
    [9, 9],
    [99.9, 99],
    [104, 100],
    [105, 110],
    [994, 990],
    [995, 1_000],
    [12_499, 12_000],
    [12_500, 13_000],
    [86_400_000, 86_000_000],
    [Number.POSITIVE_INFINITY, 86_000_000]
  ] as const)
    expect([from, RoundTime(from)]).toEqual([from, to])
})

it("has a word for everything that is told", () => {
  const isWord = Schema.is(Attribute)
  for (const list of [
    ProviderReason,
    RemoteReason,
    StateReason,
    JobKind,
    JobState,
    Provider,
    TrafficDirection,
    TrafficRequest
  ])
    for (const word of Object.values(list)) expect([word, isWord({ word })]).toEqual([word, true])
  for (const word of ["", "my salary.xlsx", "a/b", "https://nas.test", "a_b", "a".repeat(41)])
    expect(isWord({ word })).toBe(false)
})

it("takes nothing from long ago or from far ahead", () => {
  const [now, day] = [1e12, 86_400_000]
  for (const [epoch, is] of [
    [now, true],
    [now - 5 * day, true],
    [now - 5 * day - 1, false],
    [now + 5 * day, true],
    [now + 5 * day + 1, false]
  ] as const)
    expect(IsRecent({ epoch }, now)).toBe(is)
})

const count = (state: string, number = 1) => ({ name: UsageName.JOB, count: number, attribute: { state } })
const time = (name: TimeName, value = 1) => ({ name, value, attribute: {} })

it("adds up equal counts, whatever their attributes are ordered by, and holds only so many", () => {
  const left = { name: UsageName.JOB, count: 1, attribute: { a: "x", b: "y" } }
  const right = { name: UsageName.JOB, count: 2, attribute: { b: "y", a: "x" } }
  expect(JoinCount([left], [right, count("failed")])).toEqual([{ ...right, count: 3 }, count("failed")])
  const many = Array.from({ length: ReportLimit.COUNT + 5 }, (_, index) => count(`s${index}`))
  expect(JoinCount(many, [count("s0")])).toHaveLength(ReportLimit.COUNT)
  expect(JoinCount(many, [count("s0")])[0]?.count).toBe(2)
})

it("joins the runs of one day and version, and keeps the last few otherwise", () => {
  const zone = DateTime.zoneMakeNamedUnsafe("Asia/Bangkok")
  const hour = 3_600_000
  const at = (epoch: number, version = "1.0.0"): Batch => ({
    epoch,
    version,
    count: [count("failed")],
    time: [time(TimeName.READY), time(TimeName.JOB)]
  })
  expect(JoinBatch([at(0)], { ...at(1), count: [], time: [] }, zone)).toEqual([at(0)])
  expect(JoinBatch([at(0)], at(16 * hour), zone)).toEqual([
    { ...at(0), count: [count("failed", 2)], time: [time(TimeName.READY), time(TimeName.JOB), time(TimeName.JOB)] }
  ])
  // Midnight in Bangkok, and an update.
  expect(JoinBatch([at(0)], at(17 * hour), zone)).toHaveLength(2)
  expect(JoinBatch([at(0)], at(1, "1.0.1"), zone)).toHaveLength(2)
  const old = [1, 2, 3, 4, 5].map((day) => at(day * 24 * hour))
  expect(JoinBatch(old, at(6 * 24 * hour), zone).map(({ epoch }) => DayOf(epoch, zone))).toEqual(
    ["03", "04", "05", "06", "07"].map((day) => `1970-01-${day}`)
  )
})

it("draws by lot among more times than are told, and lets no name push out another", () => {
  let next = 0
  const sampler = MakeSampler(() => next)
  sampler.add(TimeName.JOB, {}, 7)
  for (let index = 0; index < 40; index++) sampler.add(TimeName.LIST, {}, index)
  next = 0.99
  sampler.add(TimeName.LIST, {}, 98)
  next = 0
  sampler.add(TimeName.LIST, {}, 99)
  const all = sampler.take()
  expect(all).toHaveLength(41)
  expect(all[0]?.value).toBe(99)
  expect(all.some(({ value }) => value === 98)).toBe(false)
  expect(all.at(-1)).toEqual(time(TimeName.JOB, 7))
  expect(sampler.take()).toEqual([])
  sampler.add(TimeName.LIST, {}, 1)
  sampler.back(all)
  expect(sampler.take()).toHaveLength(41)
  expect(JoinTime(all, all)).toHaveLength(42)
})

it("rounds a total of bytes to two digits, and never finer than a thousand", () => {
  for (const [from, to] of [
    [Number.NaN, 0],
    [-5, 0],
    [70, 0],
    [499, 0],
    [500, 1_000],
    [99_499, 99_000],
    [99_500, 100_000],
    [104_999, 100_000],
    [105_000, 110_000],
    [12_345_678, 12_000_000],
    [9e15, 9e15],
    [Number.POSITIVE_INFINITY, 9e15]
  ] as const)
    expect([from, RoundByte(from)]).toEqual([from, to])
})

const { DOWNLOAD, UPLOAD } = TrafficDirection
const byte = (count: number, direction: TrafficDirection = UPLOAD) => ({
  name: TrafficName.BYTE,
  count,
  attribute: { direction }
})
const file = (count: number, direction: TrafficDirection = UPLOAD) => ({
  name: TrafficName.FILE,
  count,
  attribute: { direction }
})

it("tells bytes only of ten transfers and more, and keeps the others until there are", () => {
  const traffic = MakeTraffic()
  for (let index = 0; index < 9; index++) traffic.file(UPLOAD, 1_234_567)
  // An empty file hides nothing, and the other direction is another total.
  traffic.file(UPLOAD, 0)
  traffic.file(DOWNLOAD, 5_000)
  expect(traffic.take()).toEqual([file(10), file(1, DOWNLOAD)])
  expect(traffic.take()).toEqual([])
  traffic.file(UPLOAD, 1)
  expect(traffic.take()).toEqual([file(1), byte(11_000_000)])
  // The next total begins anew, so that none can be taken from another.
  traffic.file(UPLOAD, 9_999)
  expect(traffic.take()).toEqual([file(1)])
})

it("keeps a total that is too small to be told", () => {
  const traffic = MakeTraffic()
  for (let index = 0; index < 10; index++) traffic.file(UPLOAD, 7)
  expect(traffic.take()).toEqual([file(10)])
  traffic.file(UPLOAD, 900)
  expect(traffic.take()).toEqual([file(1), byte(1_000)])
})

it("adds up requests, and forgets everything when told to", () => {
  const traffic = MakeTraffic()
  for (const kind of [TrafficRequest.HEAD, TrafficRequest.LIST, TrafficRequest.HEAD]) traffic.request(kind)
  expect(traffic.take().map(({ attribute, count, name }) => [name, attribute, count])).toEqual([
    [TrafficName.REQUEST, { operation: "list" }, 1],
    [TrafficName.REQUEST, { operation: "head" }, 2]
  ])
  traffic.request(TrafficRequest.LIST)
  for (let index = 0; index < 10; index++) traffic.file(UPLOAD, 1_000)
  traffic.clear()
  expect(traffic.take()).toEqual([])
})

it("joins traffic by day and version, up to what every core can hold", () => {
  expect(JoinTraffic([byte(9e15)], [byte(1_000), byte(2_000, DOWNLOAD)])).toEqual([byte(9e15), byte(2_000, DOWNLOAD)])
  // Two digits are promised, whatever was added to them.
  expect(JoinTraffic([byte(120_000), file(120)], [byte(6_000), file(6)])).toEqual([byte(130_000), file(126)])
  const zone = DateTime.zoneMakeNamedUnsafe("UTC")
  const at = (epoch: number, version = "1.0.0") => ({ epoch, version, count: [file(1)] })
  const day = 86_400_000
  expect(JoinTrafficBatch([at(0)], { ...at(1), count: [] }, zone)).toEqual([at(0)])
  expect(JoinTrafficBatch([at(0)], at(1), zone)).toEqual([{ ...at(0), count: [file(2)] }])
  expect(JoinTrafficBatch([at(0)], at(1, "1.0.1"), zone)).toHaveLength(2)
  expect(
    JoinTrafficBatch(
      [0, 1, 2, 3, 4].map((ago) => at(ago * day)),
      at(5 * day),
      zone
    ).map(({ epoch }) => epoch)
  ).toEqual([1, 2, 3, 4, 5].map((ago) => ago * day))
})
