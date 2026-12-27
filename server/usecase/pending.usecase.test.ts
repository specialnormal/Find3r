import { expect, it } from "@effect/vitest"
import { DateTime, Schema } from "effect"

import { ProviderReason, RemoteReason, StateReason } from "@/shared/config/error.config"
import { JobKind, JobState } from "@/shared/config/job.config"
import { Provider } from "@/shared/config/remote.config"
import { ReportLimit } from "@/shared/config/report.config"

import { Attribute, TimeName, UsageName, type Batch } from "../entity/report.entity"
import { DayOf, IsRecent, JoinBatch, JoinCount, JoinTime, MakeSampler, RoundTime } from "./pending.usecase"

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
  for (const list of [ProviderReason, RemoteReason, StateReason, JobKind, JobState, Provider])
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
