import { expect, it } from "@effect/vitest"

import { Feature, FeatureGap, Platform } from "@/shared/config/feature.config"
import { LookDefault } from "@/shared/config/look.config"

import {
  Command,
  FileProblem,
  Gesture,
  PlayedBy,
  ReportProblem,
  ScenarioProblem,
  type Observation,
  type Report,
  type Scenario
} from "./parity"

const press = (command: Command) => Gesture.cases.Press.make({ command })
const sceneOf = (feature: Feature, command: Command, see: Observation): Scenario => ({
  name: `plays ${feature}`,
  feature,
  start: { desk: { place: null, look: LookDefault }, job: [] },
  act: [
    { do: [], see: { selection: ["a.txt"] } },
    { do: [press(Command.SELECT_ALL), press(command)], see }
  ]
})
const copy = sceneOf(Feature.COPY, Command.PASTE, { dialog: null })
const openApp = sceneOf(Feature.OPEN_APP, Command.OPEN_APP, { dialog: null })
const guard = sceneOf(Feature.IMAGE_GUARD, Command.LOOK, {
  dialog: "look",
  preview: { name: "a.png", kind: "none", text: null }
})

type Result = Report["result"][number]
const saw = (scenario: Scenario, change: Partial<Result> = {}): Result => ({
  scenario: scenario.name,
  seen: scenario.act.map(({ see }) => see),
  missing: null,
  error: null,
  ...change
})
const check = (platform: Platform, scenario: Scenario, ...result: ReadonlyArray<Result>) =>
  ReportProblem([scenario], { platform, run: "1", result }, { platform, run: "1" })

it("accepts what looks as it should, and more than was asked for", () => {
  expect(check(Platform.WEB, copy, saw(copy))).toEqual([])
  const more = copy.act.map(({ see }) => ({ ...see, rename: null }))
  expect(check(Platform.MAC, copy, saw(copy, { seen: more }))).toEqual([])
})

it("fails for a difference, a part that was left out, a crash, and a scenario that nobody played", () => {
  const [first = {}] = saw(copy).seen
  expect(check(Platform.WEB, copy, saw(copy, { seen: [first, { dialog: "plan" }] }))[0]).toMatch(
    /Act 2, dialog: expected null, but saw "plan"/
  )
  expect(check(Platform.WEB, copy, saw(copy, { seen: [first, {}] }))).toHaveLength(1)
  expect(check(Platform.WEB, copy, saw(copy, { seen: [first] }))[0]).toMatch(/1 looks instead of 2/)
  expect(check(Platform.WEB, copy, saw(copy, { error: "timeout" }))[0]).toMatch(/broke off: timeout/)
  expect(check(Platform.WEB, copy)[0]).toMatch(/not played/)
  expect(check(Platform.WEB, copy, saw(copy), saw(copy))[0]).toMatch(/more than once/)
  expect(check(Platform.WEB, copy, saw(copy), saw(guard))[0]).toMatch(/nobody knows/)
})

it("refuses the report of another app or another run", () => {
  const report = { platform: Platform.WEB, run: "1", result: [saw(copy)] }
  expect(ReportProblem([copy], report, { platform: Platform.MAC, run: "1" })).toHaveLength(1)
  expect(ReportProblem([copy], report, { platform: Platform.WEB, run: "2" })).toHaveLength(1)
})

it("reads the file of a player, and fails when there is none or it is broken", () => {
  const expected = { platform: Platform.WEB, run: "1" }
  expect(FileProblem([copy], JSON.stringify({ ...expected, result: [saw(copy)] }), expected)).toEqual([])
  expect(FileProblem([copy], undefined, expected)[0]).toMatch(/no report/)
  expect(FileProblem([copy], '{"platform":"web"}', expected)[0]).toMatch(/cannot be read/)
  expect(FileProblem([copy], "half a fi", expected)[0]).toMatch(/cannot be read/)
})

it("allows a declared gap only for its own command", () => {
  const [first = {}] = saw(openApp).seen
  const lacking = saw(openApp, { seen: [first], missing: { act: 1, gesture: 1 } })
  expect(check(Platform.WEB, openApp, lacking)).toEqual([])
  // The Mac declares no such gap.
  expect(check(Platform.MAC, openApp, lacking)[0]).toMatch(/nobody can do/)
  expect(check(Platform.WEB, openApp, { ...lacking, missing: { act: 1, gesture: 0 } })[0]).toMatch(/select-all/)
  expect(check(Platform.WEB, openApp, { ...lacking, missing: { act: 1, gesture: 9 } })[0]).toMatch(/does not have/)
  expect(check(Platform.WEB, openApp, { ...lacking, seen: [{ selection: [] }] })[0]).toMatch(/Act 1, selection/)
  expect(check(Platform.WEB, openApp, { ...lacking, error: "crash" })[0]).toMatch(/broke off/)
  expect(check(Platform.WEB, openApp, saw(openApp))[0]).toMatch(/It passes, although/)
})

it("allows a declared gap only for its own part of the screen", () => {
  const [first = {}] = saw(guard).seen
  const icon = { name: "a.png", kind: "image", text: null } as const
  const drawn: Observation = { dialog: "look", preview: icon }
  expect(check(Platform.WEB, guard, saw(guard, { seen: [first, drawn] }))).toEqual([])
  expect(check(Platform.MAC, guard, saw(guard, { seen: [first, drawn] }))[0]).toMatch(/preview/)
  expect(check(Platform.WEB, guard, saw(guard, { seen: [first, { ...drawn, dialog: null }] }))[0]).toMatch(/dialog/)
  expect(check(Platform.WEB, guard, saw(guard))[0]).toMatch(/It passes, although/)
})

it("wants the declared thing in the place of a gap, about the right file, and nothing less", () => {
  const [first = {}] = saw(guard).seen
  const wrong = (preview: Observation["preview"]) =>
    check(Platform.WEB, guard, saw(guard, { seen: [first, { dialog: "look", preview: preview ?? null }] }))[0]
  expect(wrong({ name: "log.txt", kind: "image", text: null })).toMatch(/preview: expected .*a\.png.*log\.txt/)
  expect(wrong({ name: "log.txt", kind: "text", text: "We went north." })).toMatch(/preview/)
  expect(wrong({ name: "a.png", kind: "none", text: null })).toMatch(/preview/)
  expect(wrong(null)).toMatch(/preview/)
  // A player that did not look at all proves nothing.
  expect(check(Platform.WEB, guard, saw(guard, { seen: [first, { dialog: "look" }] }))[0]).toMatch(/preview/)
})

it("refuses a gap that says of nothing what is there instead", () => {
  const none = { name: "a.png", kind: "image", text: null } as const
  const same = { ...guard, act: [{ do: [press(Command.LOOK)], see: { preview: none } }] } as const
  expect(ScenarioProblem([same])).toContain('"plays image-guard" never comes to "preview", which web is said to lack.')
})

it("finds features without a scenario, names used twice, idle acts and gaps that a scenario never comes to", () => {
  const problem = ScenarioProblem([copy, { ...copy, act: [{ do: [], see: {} }] }, { ...openApp, act: copy.act }])
  expect(problem).toContain('Two scenarios are called "plays copy".')
  expect(problem).toContain('"plays copy" looks at nothing in act 1.')
  expect(problem).toContain('No scenario plays "gallery-preview".')
  expect(problem).toContain('"plays open-app" never comes to "open-app", which web is said to lack.')
  expect(problem.filter((one) => one.includes("copy"))).toHaveLength(2)
})

it("plays one app when it is named, and otherwise the web app and the desktop app of this computer", () => {
  expect(PlayedBy([], "darwin")).toEqual([Platform.WEB, Platform.MAC])
  expect(PlayedBy([], "win32")).toEqual([Platform.WEB, Platform.WINDOWS])
  expect(PlayedBy([], "linux")).toEqual([Platform.WEB, Platform.LINUX])
  for (const system of ["darwin", "win32", "linux"]) {
    expect(PlayedBy(["web"], system)).toEqual([Platform.WEB])
    expect(PlayedBy(["mac"], system)).toEqual([Platform.MAC])
    expect(PlayedBy(["windows"], system)).toEqual([Platform.WINDOWS])
    expect(PlayedBy(["linux"], system)).toEqual([Platform.LINUX])
    // A misspelt name must not pass for a check that found nothing.
    for (const wrong of [["ios"], ["Web"], [""], ["web", "mac"]])
      expect(PlayedBy(wrong, system), wrong.join()).toBeUndefined()
  }
})

it("lets the Windows and the Linux app lack what the Mac app lacks, and nothing else", () => {
  expect(FeatureGap[Platform.WINDOWS]).toEqual(FeatureGap[Platform.MAC])
  const { "look-audio": audio, "look-pdf": pdf, "look-video": video, ...rest } = FeatureGap[Platform.LINUX]
  expect(rest).toEqual(FeatureGap[Platform.MAC])
  // Nothing on every Linux reads these, and Find3r brings nothing along.
  expect([audio, pdf, video].map(({ instead, miss }) => [miss, instead.kind])).toEqual([
    ["preview", "none"],
    ["preview", "none"],
    ["preview", "none"]
  ])
  const [first = {}] = saw(guard).seen
  const drawn: Observation = { dialog: "look", preview: { name: "a.png", kind: "none", text: null } }
  expect(check(Platform.WINDOWS, guard, saw(guard, { seen: [first, drawn] }))).toEqual([])
  const lacking = saw(openApp, { seen: [first], missing: { act: 1, gesture: 1 } })
  expect(check(Platform.WINDOWS, openApp, lacking)[0]).toMatch(/nobody can do/)
})
