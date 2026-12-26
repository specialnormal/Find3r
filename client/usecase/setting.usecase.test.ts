import { expect, it } from "@effect/vitest"

import { ReportState } from "@/shared/config/report.config"
import { UpdateState } from "@/shared/config/update.config"
import type { Update } from "@/shared/dto/update.dto"

import { CacheText, MayReport, Offer, OfferOf, ReportText, StartSetting, UpdateText } from "./setting.usecase"

const update: Update = { enabled: true, automatic: null, state: null, latest: null, checked: null }
const available: Update = { ...update, state: UpdateState.AVAILABLE, latest: "0.6.0" }

it("asks for consent once there is a remote, and never again after an answer", () => {
  const offer = (known: Update | null, hasRemote = true) => OfferOf({ ...StartSetting, update: known }, hasRemote)
  expect(offer(null)).toBeNull()
  expect(offer(update, false)).toBeNull()
  expect(offer(update)).toBe(Offer.ASK)
  expect(offer({ ...update, automatic: false })).toBeNull()
  expect(offer({ ...update, automatic: true })).toBeNull()
  // One that was found by hand waits until the question is answered.
  expect([offer(available), offer(available, false)]).toEqual([Offer.ASK, Offer.AVAILABLE])
  expect(offer({ ...available, automatic: true }, false)).toBe(Offer.AVAILABLE)
  expect(offer({ ...update, enabled: false })).toBeNull()
})

it("tells of reports at once, and of nothing else until that is answered", () => {
  const report = { state: ReportState.ON, notice: true }
  expect(OfferOf({ ...StartSetting, report }, false)).toBe(Offer.REPORT)
  expect(OfferOf({ ...StartSetting, report, update }, true)).toBe(Offer.REPORT)
  expect(OfferOf({ ...StartSetting, report: { ...report, notice: false }, update }, true)).toBe(Offer.ASK)
})

it("leaves a choice about reports only where there is one", () => {
  const told = (state: ReportState) => {
    const setting = { ...StartSetting, report: { state, notice: false } }
    return [MayReport(setting), ReportText(setting)]
  }
  expect([MayReport(StartSetting), ReportText(StartSetting)]).toEqual([true, null])
  expect([told(ReportState.ON), told(ReportState.OFF)]).toEqual([
    [true, null],
    [true, null]
  ])
  expect(told(ReportState.OPERATOR)).toEqual([false, expect.stringMatching(/turned off for this server/)])
  expect(told(ReportState.ABSENT)).toEqual([false, expect.stringMatching(/sends no reports/)])
  expect(ReportText({ ...StartSetting, reportProblem: "No answer." })).toBe("No answer.")
})

it("says what is known about newer versions", () => {
  const say = (known: Update | null) => UpdateText({ ...StartSetting, update: known })
  expect([say(null), say(update)]).toEqual([null, null])
  expect(say(available)).toBe("Find3r 0.6.0 is available.")
  expect(say({ ...update, state: UpdateState.NEWEST })).toMatch(/newest version for this server/)
  expect(say({ ...update, state: UpdateState.UNKNOWN })).toMatch(/could not ask github.com/)
  expect(say({ ...update, enabled: false })).toMatch(/turned off for this server/)
  expect(UpdateText({ ...StartSetting, update: available, updateProblem: "No answer." })).toBe("No answer.")
})

it("calls the cache cleared only when it is", () => {
  expect(CacheText(StartSetting)).toBeNull()
  expect(CacheText({ ...StartSetting, cache: { size: 48_000_000 } })).toBe("48 MB used")
  expect(CacheText({ ...StartSetting, cache: { size: 0 }, cleared: true })).toBe("Cleared.")
  expect(CacheText({ ...StartSetting, cache: { size: null }, cleared: true })).toMatch(/not in use/)
  expect(CacheText({ ...StartSetting, cache: { size: 0 }, cleared: true, cacheProblem: "No answer." })).toBe(
    "No answer."
  )
})
