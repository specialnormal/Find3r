import { DateTime, Duration } from "effect"

import { ReportLimit } from "@/shared/config/report.config"

import {
  TimeName,
  TimeSample,
  TrafficDirection,
  TrafficName,
  TrafficRequest,
  type Attribute,
  type Batch,
  type Timing,
  type Traffic,
  type TrafficBatch,
  type TrafficMeter,
  type Usage
} from "../entity/report.entity"

/** Two digits of whole milliseconds, half up, and a day at most. Edge does the same, so it takes nothing but integers. */
export const RoundTime = (millis: number): number => {
  const whole = Math.min(Math.max(Math.trunc(millis) || 0, 0), ReportLimit.TIME)
  let step = 1
  while (whole >= step * 100) step *= 10
  return Math.floor((whole + Math.floor(step / 2)) / step) * step
}

const age = Duration.toMillis(ReportLimit.AGE)
/** Also false for what a clock that ran far ahead has noted, or it would wait for ever. */
export const IsRecent = ({ epoch }: { readonly epoch: number }, now: number) => Math.abs(now - epoch) <= age

export const DayOf = (epoch: number, zone: DateTime.TimeZone) =>
  DateTime.formatIsoDate(DateTime.makeZonedUnsafe(epoch, { timeZone: zone }))

const keyOf = ({ attribute, name }: Pick<Usage | Traffic, "attribute" | "name">) =>
  JSON.stringify([name, Object.entries(attribute).sort(([left], [right]) => (left < right ? -1 : 1))])

/** One entry for each thing that was counted. What comes after `ReportLimit.COUNT` different ones is lost. */
export const JoinCount = (...list: ReadonlyArray<ReadonlyArray<Usage>>): ReadonlyArray<Usage> => {
  const all = new Map<string, Usage>()
  for (const one of list.flat()) {
    const key = keyOf(one)
    const old = all.get(key)
    if (old || all.size < ReportLimit.COUNT) all.set(key, { ...one, count: one.count + (old?.count ?? 0) })
  }
  return Array.from(all.values())
}

/** The first ones up to what may be told of each name. */
export const JoinTime = (...list: ReadonlyArray<ReadonlyArray<Timing>>): ReadonlyArray<Timing> => {
  const taken = new Map<TimeName, number>()
  return list.flat().filter(({ name }) => {
    const count = (taken.get(name) ?? 0) + 1
    taken.set(name, count)
    return count <= TimeSample[name]
  })
}

/** Adds what a run leaves behind. The runs of one day and version are one batch, or short runs would push out a long one. */
export const JoinBatch = (kept: ReadonlyArray<Batch>, next: Batch, zone: DateTime.TimeZone): ReadonlyArray<Batch> => {
  if (next.count.length + next.time.length === 0) return kept
  const last = kept.at(-1)
  return last && last.version === next.version && DayOf(last.epoch, zone) === DayOf(next.epoch, zone)
    ? [
        ...kept.slice(0, -1),
        { ...last, count: JoinCount(last.count, next.count), time: JoinTime(last.time, next.time) }
      ]
    : [...kept, next].slice(-ReportLimit.BATCH)
}

/** Two digits of a total of bytes, half up, and never finer than `ReportLimit.GRAIN`. A small one becomes nothing. */
export const RoundByte = (size: number): number => {
  const whole = Math.min(Math.max(Math.trunc(size) || 0, 0), ReportLimit.TOTAL)
  let step: number = ReportLimit.GRAIN
  while (whole >= step * 100) step *= 10
  return Math.floor((whole + step / 2) / step) * step
}

const addTotal = (left: number, right: number) => Math.min(left + right, ReportLimit.TOTAL)

/** Two digits of bytes are promised, so what was rounded before is rounded again. */
export const JoinTraffic = (...list: ReadonlyArray<ReadonlyArray<Traffic>>): ReadonlyArray<Traffic> => {
  const all = new Map<string, Traffic>()
  for (const one of list.flat()) {
    const key = keyOf(one)
    const total = addTotal(one.count, all.get(key)?.count ?? 0)
    all.set(key, { ...one, count: one.name === TrafficName.BYTE ? RoundByte(total) : total })
  }
  return Array.from(all.values())
}

/** As `JoinBatch`. */
export const JoinTrafficBatch = (
  kept: ReadonlyArray<TrafficBatch>,
  next: TrafficBatch,
  zone: DateTime.TimeZone
): ReadonlyArray<TrafficBatch> => {
  if (next.count.length === 0) return kept
  const last = kept.at(-1)
  return last && last.version === next.version && DayOf(last.epoch, zone) === DayOf(next.epoch, zone)
    ? [...kept.slice(0, -1), { ...last, count: JoinTraffic(last.count, next.count) }]
    : [...kept, next].slice(-ReportLimit.BATCH)
}

export interface TrafficTally extends TrafficMeter {
  /**
   * What may be told, which then is held no more. Bytes of few transfers stay, for a total of one file is its size.
   */
  readonly take: () => ReadonlyArray<Traffic>
  readonly clear: () => void
}

/** Costs the same however much is moved. */
export const MakeTraffic = (): TrafficTally => {
  const asked = new Map<TrafficRequest, number>()
  const moved = new Map<TrafficDirection, number>()
  /** `cover` is the number of transfers that brought any bytes. */
  const byte = new Map<TrafficDirection, { readonly size: number; readonly cover: number }>()
  return {
    request: (kind) => void asked.set(kind, addTotal(asked.get(kind) ?? 0, 1)),
    file: (direction, size) => {
      moved.set(direction, addTotal(moved.get(direction) ?? 0, 1))
      const old = byte.get(direction) ?? { size: 0, cover: 0 }
      if (size > 0) byte.set(direction, { size: addTotal(old.size, size), cover: old.cover + 1 })
    },
    take: () => {
      const all: Traffic[] = []
      for (const direction of Object.values(TrafficDirection)) {
        const count = moved.get(direction)
        if (count) all.push({ name: TrafficName.FILE, count, attribute: { direction } })
        const { cover, size } = byte.get(direction) ?? { size: 0, cover: 0 }
        const told = cover < ReportLimit.COVER ? 0 : RoundByte(size)
        if (told === 0) continue
        all.push({ name: TrafficName.BYTE, count: told, attribute: { direction } })
        byte.delete(direction)
      }
      for (const operation of Object.values(TrafficRequest)) {
        const count = asked.get(operation)
        if (count) all.push({ name: TrafficName.REQUEST, count, attribute: { operation } })
      }
      moved.clear()
      asked.clear()
      return all
    },
    clear: () => {
      for (const one of [asked, moved, byte]) one.clear()
    }
  }
}

export interface Sampler {
  readonly add: (name: TimeName, attribute: Attribute, millis: number) => void
  /** Everything held, which then is held no more. */
  readonly take: () => ReadonlyArray<Timing>
  /** Gives back what `take` gave. */
  readonly back: (timing: ReadonlyArray<Timing>) => void
}

/** Holds a few times of each name. Each that came has the same chance to be among them. `draw` gives 0 to 1. */
export const MakeSampler = (draw: () => number): Sampler => {
  const held = new Map<TimeName, { seen: number; timing: Timing[] }>()
  const of = (name: TimeName) => {
    const found = held.get(name) ?? { seen: 0, timing: [] }
    held.set(name, found)
    return found
  }
  return {
    add: (name, attribute, millis) => {
      const pool = of(name)
      const one = { name, attribute, value: RoundTime(millis) }
      const at = pool.timing.length < TimeSample[name] ? pool.timing.length : Math.floor(draw() * (pool.seen + 1))
      pool.seen++
      if (at < TimeSample[name]) pool.timing[at] = one
    },
    take: () => {
      const all = Object.values(TimeName).flatMap((name) => held.get(name)?.timing ?? [])
      held.clear()
      return all
    },
    back: (timing) => {
      for (const one of timing) {
        const pool = of(one.name)
        pool.seen++
        if (pool.timing.length < TimeSample[one.name]) pool.timing.push(one)
      }
    }
  }
}
