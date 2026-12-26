import { Redacted, Schema } from "effect"
import { describe, expect, it } from "vitest"

import { Desk } from "./desk.dto"
import { FinderRpc, HelperRpc, NativeRpc, PageRpc, WebRpc } from "./finder.dto"
import { PathRequest } from "./job.dto"
import { Arrangement } from "./listing.dto"
import { ObjectQuery, Selection } from "./object.dto"
import { PreviewRequest } from "./preview.dto"
import { Endpoint, Remote, RemoteDraft } from "./remote.dto"
import { PageFault, WindowFault } from "./report.dto"
import { UploadPart, UploadRequest } from "./upload.dto"

const id = "0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"
const setting = {
  id,
  name: "NAS",
  provider: "minio",
  endpoint: "http://nas.local:9000",
  region: "us-east-1",
  addressing: "path",
  bucket: []
}

describe("remote", () => {
  it("keeps a credential redacted after decoding", () => {
    const draft = Schema.decodeUnknownSync(RemoteDraft)({
      setting,
      credential: { accessKeyId: "AKIA-visible", secretAccessKey: "very-secret" }
    })
    expect(JSON.stringify(draft)).not.toContain("very-secret")
    expect(draft.credential && Redacted.value(draft.credential.secretAccessKey)).toBe("very-secret")
  })

  it("never names the rejected secret in a decoding error", () => {
    const secretAccessKey = "x".repeat(2_000)
    const read = () =>
      Schema.decodeUnknownSync(RemoteDraft)({ setting, credential: { accessKeyId: "a", secretAccessKey } })
    expect(read).toThrow()
    try {
      read()
    } catch (error) {
      expect(String(error)).not.toContain("xxxx")
    }
  })

  it("has no response field that could carry a secret", () => {
    const ready = { state: "ready", id, setting, hasSecret: true, warning: [], credential: { secretAccessKey: "s" } }
    expect(Schema.decodeUnknownSync(Remote)(ready)).not.toHaveProperty("credential")
  })

  it("accepts only plain http origins", () => {
    const accepts = Schema.is(Endpoint)
    expect(["https://s3.amazonaws.com", "http://[::1]:9000"].every(accepts)).toBe(true)
    expect(["ftp://a", "nas", "https://user:pass@a", "https://a?b", "https://a#b"].some(accepts)).toBe(false)
  })
})

it("bounds an explicit selection", () => {
  const accepts = (count: number) =>
    Schema.is(Selection)({ _tag: "Pick", key: Array.from({ length: count }, (_, index) => `k${index}`) })
  expect([accepts(0), accepts(1), accepts(1_000), accepts(1_001)]).toEqual([false, true, true, false])
})

it("accepts absolute local paths only", () => {
  const accepts = (directory: string) =>
    Schema.is(PathRequest)({
      _tag: "DownloadPath",
      source: { remoteId: id, bucket: "photo", selection: { _tag: "Pick", key: ["a"] } },
      directory
    })
  for (const path of ["/Users/me/Downloads", "C:\\Users\\me\\Downloads", "\\\\nas\\photo"])
    expect(accepts(path)).toBe(true)
  for (const path of ["Downloads", "/a\0b", "C:Downloads", "\\\\?\\C:\\a"]) expect(accepts(path)).toBe(false)
})

it("reads part numbers from the route and refuses impossible uploads", () => {
  const read = Schema.decodeUnknownOption(UploadPart)
  expect(["1", "10000", "0", "10001", "1.5"].map((part) => read({ id, part })._tag)).toEqual([
    "Some",
    "Some",
    "None",
    "None",
    "None"
  ])
  const location = { remoteId: id, bucket: "photo", prefix: "" }
  const upload = { uploadId: id, location, folder: [], name: "a", size: 0, contentType: "", conflict: "ask" }
  expect(Schema.is(UploadRequest)(upload)).toBe(true)
  expect(Schema.is(UploadRequest)({ ...upload, size: 6 * 1024 ** 4 })).toBe(false)
  expect(Schema.is(UploadRequest)({ ...upload, folder: [".."] })).toBe(false)
})

it("reads an arrangement from before groups as one without them", () => {
  const read = Schema.decodeUnknownSync(Arrangement)
  const old = { field: "name", order: "ascending", filter: "" }
  expect(read(old)).toEqual({ ...old, group: "none" })
  expect(read({ ...old, group: "kind" }).group).toBe("kind")
  expect(() => read({ ...old, group: "folder" })).toThrow()
})

it("asks for the whole object unless a bound is named", () => {
  const ref = { remoteId: id, bucket: "photo", key: "a.txt" }
  expect(Schema.decodeSync(PreviewRequest)(ref)).toEqual({ ...ref, bound: "none" })
  const query = { remote: id, bucket: "photo", key: "a.txt", mode: "inline" }
  expect(Schema.decodeUnknownSync(ObjectQuery)(query)).toEqual({ ...query, bound: "none" })
  expect(Schema.decodeUnknownSync(ObjectQuery)({ ...query, bound: "gallery" }).bound).toBe("gallery")
  expect(() => Schema.decodeUnknownSync(ObjectQuery)({ ...query, bound: "" })).toThrow()
})

it("keeps a remote's bucket list as a place", () => {
  const look = {
    view: "gallery",
    field: "name",
    order: "ascending",
    group: "none",
    iconSize: "medium",
    itemInfo: false,
    detail: true
  }
  const accepts = (place: unknown) => Schema.is(Desk)({ place, look })
  expect(accepts(null)).toBe(true)
  expect(accepts({ _tag: "Remote", remoteId: id })).toBe(true)
  expect(accepts({ _tag: "Folder", location: { remoteId: id, bucket: "photo", prefix: "a/" } })).toBe(true)
  expect(accepts({ _tag: "Folder", location: { remoteId: id, bucket: "photo", prefix: "a" } })).toBe(false)
})

it("keeps path calls out of the web group", () => {
  expect([...NativeRpc.requests.keys()].filter((tag) => WebRpc.requests.has(tag))).toEqual([])
  expect(HelperRpc.requests.size).toBe(FinderRpc.requests.size + NativeRpc.requests.size)
  expect([...WebRpc.requests.keys()]).toEqual([...FinderRpc.requests.keys(), ...PageRpc.requests.keys()])
})

it("lets only names and numbers of the page through", () => {
  const spot = { line: 1, column: 700_000 }
  const fault = { build: "0123456789abcdef", type: "TypeError", place: [spot] }
  const accepts = Schema.is(PageFault)
  expect(accepts(fault)).toBe(true)
  expect(accepts({ ...fault, type: "salary.xlsx" })).toBe(false)
  expect(accepts({ ...fault, build: "salary/2026.xlsx" })).toBe(false)
  for (const place of [[], Array(31).fill(spot), [{ line: 0, column: 1 }], [{ line: 1.5, column: 1 }]]) {
    expect(accepts({ ...fault, place })).toBe(false)
  }
  expect(Schema.is(WindowFault)({ place: { path: "a".repeat(257), line: 1, column: 1 } })).toBe(false)
})
