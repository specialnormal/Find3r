import { readFileSync } from "node:fs"
import { join } from "node:path"

import { expect, it } from "@effect/vitest"

import {
  EdgeAnswerProblem,
  EdgeArchive,
  EdgeFile,
  EdgeFileProblem,
  EdgeHost,
  EdgeNoticeProblem,
  EdgeReportProblem,
  ServiceProblem
} from "./edge"

const wholeOf = (host: EdgeHost) => {
  const { LICENSE, MORE, NOTICE, SERVICE, WINDOW } = EdgeFile[host]
  return [WINDOW, SERVICE, LICENSE, NOTICE, ...MORE]
}
const byte = (text: string) => new TextEncoder().encode(text)

it("names one archive for each system", () => {
  expect(Object.values(EdgeHost).map((host) => EdgeArchive[host]("1.2.3-edge.4"))).toEqual([
    "Find3r-Edge-1.2.3-edge.4-macos-arm64.zip",
    "find3r-edge-1.2.3-edge.4-linux-x64.tar.gz",
    "Find3r-Edge-1.2.3-edge.4-windows-x64.zip"
  ])
})

it("wants every file of a package and no other", () => {
  for (const host of Object.values(EdgeHost)) {
    const whole = wholeOf(host)
    expect(EdgeFileProblem(host, whole)).toEqual([])
    expect(
      EdgeFileProblem(
        host,
        whole.map((one) => one.replaceAll("/", "\\"))
      )
    ).toEqual([])
    expect(EdgeFileProblem(host, whole.slice(1))).toEqual([`Missing: ${EdgeFile[host].WINDOW}.`])
  }
  const linux = wholeOf(EdgeHost.LINUX)
  expect(EdgeFileProblem(EdgeHost.LINUX, [...linux, "find3r-edge/find3r-backend"])).toEqual([
    "Unexpected: find3r-edge/find3r-backend."
  ])
})

it("ships the Mac service beside the window, outside Resources", () => {
  const file = [
    "MacOS/Find3r",
    "MacOS/find3r-service",
    "Info.plist",
    "_CodeSignature/CodeResources",
    "Resources/Find3r.icns",
    "Resources/LICENSE",
    "Resources/THIRD-PARTY-NOTICES.txt"
  ].map((name) => `Find3r-Edge.app/Contents/${name}`)
  expect(EdgeFileProblem(EdgeHost.MAC, file)).toEqual([])
})

it("refuses a service with a JavaScript runtime in it", () => {
  expect(ServiceProblem(EdgeHost.LINUX, byte("f3_http_start"))).toEqual([])
  expect(ServiceProblem(EdgeHost.LINUX, byte("..JavaScriptCore.."))[0]).toContain("JavaScriptCore")
  expect(ServiceProblem(EdgeHost.MAC, new Uint8Array(30_000_001))[0]).toContain("30000001 bytes")
})

it("wants the service to run on a Windows without Visual Studio's runtime", () => {
  const body = byte("VCRUNTIME140.dll")
  expect(ServiceProblem(EdgeHost.WINDOWS, body)[0]).toContain("vcruntime140")
  expect(ServiceProblem(EdgeHost.LINUX, body)).toEqual([])
})

it("lets a release alone know whom to report to", () => {
  const dsn = "https://abc@o1.ingest.de.sentry.io/7"
  expect([EdgeReportProblem(byte(`..${dsn}..`), dsn), EdgeReportProblem(byte("https://a.test"), "")]).toEqual([[], []])
  expect(EdgeReportProblem(byte("nothing"), dsn)[0]).toContain("does not know")
  expect(EdgeReportProblem(byte(`..${dsn}..`), undefined)[0]).toContain(dsn)
})

it("wants the notices of what is inside, and of nothing else", () => {
  const whole = "C LIBRARIES\r\nRUST CRATES\nRUST STANDARD LIBRARY\nBLOOD RUNTIME"
  expect(EdgeNoticeProblem(whole)).toEqual([])
  expect(EdgeNoticeProblem(whole.replace("C LIBRARIES", ""))).toEqual(["No notices for: C LIBRARIES."])
  expect(EdgeNoticeProblem(`${whole}\nBUN RUNTIME`)).toEqual(["Notices for what is not there: BUN RUNTIME."])
})

it("uses the main version in the service and the Edge archive label", () => {
  const read = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8")
  const { version } = JSON.parse(read("package.json"))
  expect(read("edge/service/src/entity/app_entity.blood")).toContain(`pub const APP_VERSION: str = "${version}"`)
  const label = /^  FIND3R_EDGE_VERSION: "(.+)-edge\.[1-9]\d*"\r?$/m.exec(read(".github/workflows/edge.yml"))
  expect(label?.[1]).toBe(version)
})

it("wants an answer from this version first", () => {
  const answer = (version: string) =>
    `{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","value":{"version":"${version}"}}}\n`
  expect(EdgeAnswerProblem(answer("1.2.3"), "1.2.3")).toEqual([])
  expect(EdgeAnswerProblem(answer("1.2.2"), "1.2.3")[0]).toContain("version 1.2.3")
  expect(EdgeAnswerProblem("", "1.2.3")[0]).toContain("nothing")
  expect(EdgeAnswerProblem(`hello\n${answer("1.2.3")}`, "1.2.3")[0]).toContain("hello")
})
