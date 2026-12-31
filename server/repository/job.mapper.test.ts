import { Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"

import { ItemOutcome, JobKind, JobNotice, JobPhase, JobState, JournalStep } from "@/shared/config/job.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { ConflictChoice, ConflictPolicy, TransferLimit } from "@/shared/config/transfer.config"
import { JobId } from "@/shared/dto/job.dto"
import { BucketName, EntryName, FolderPrefix, ObjectKey } from "@/shared/dto/key.dto"
import { Count } from "@/shared/dto/number.dto"
import { QuestionId } from "@/shared/dto/question.dto"
import { RemoteId } from "@/shared/dto/remote.dto"

import { JournalEntry, ToLine, type JournalLine } from "../entity/job.entity"
import { DecodeJournal, EncodeLine, FileJob, FirstLine, JobFile, WholeLine } from "./job.mapper"

const encodeRefEntry = Schema.encodeSync(Schema.fromJsonString(JournalEntry))
const parseRef = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const decodeRefEntry = Schema.decodeUnknownOption(JournalEntry)
const decodeRefPlace = Schema.decodeUnknownOption(Schema.Struct({ seq: Count }))
const highUnits = /[\u007f-\uffff]/g

const encodeRef = (line: ReadonlyArray<JournalLine>): string =>
  line
    .map(
      ({ seq, ...item }) =>
        `{"seq":${seq},${encodeRefEntry(item)
          .slice(1)
          .replace(highUnits, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`
    )
    .join("")

const decodeRefLine = (text: string): Option.Option<JournalLine> =>
  Option.gen(function* () {
    const value = yield* parseRef(text)
    const [entry, { seq }] = [yield* decodeRefEntry(value), yield* decodeRefPlace(value)]
    return { ...entry, seq }
  })

const decodeRef = (text: string): { entry: JournalLine[]; torn: boolean; damaged: boolean } => {
  const whole = WholeLine(text)
  const lines = whole === "" ? [] : whole.slice(0, -1).split("\n")
  const entry: JournalLine[] = []
  const end = (damaged: boolean) => ({ entry, torn: whole.length < text.length, damaged })
  for (const value of lines) {
    const decoded = /^[\x20-\x7e]+$/.test(value) ? decodeRefLine(value) : Option.none()
    if (Option.isNone(decoded)) return end(true)
    entry.push(decoded.value)
  }
  return end(false)
}

const remoteId = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const otherRemoteId = RemoteId.make("11111111-2222-4333-8444-555555555555")
const jobId = JobId.make("1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const uploadId = JobId.make("2b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const questionId = QuestionId.make("11111111-1111-4111-8111-111111111111")
const bucket = BucketName.make("photos-bucket")
const key = ObjectKey.make("folder/sub/file-000000.txt")
const destKey = ObjectKey.make("dest/folder/sub/file-000000.txt")
const prefix = FolderPrefix.make("dest/")
const ref = { remoteId, bucket, key }
const location = { remoteId, bucket, prefix }
const source = { remoteId, bucket, selection: { _tag: "Pick" as const, key: [key] } }
const manifestSource = {
  remoteId,
  bucket,
  selection: { _tag: "Manifest" as const, manifestId: questionId, except: [destKey] }
}
const version = { etag: "etag", size: 42, modifiedEpoch: 1234 }
const unicode = 'ก\né😀\u007f\u0080"\\\u0001'
const nfd = "e\u0301"
const nfc = "\u00e9"

const richEntries = (): JournalEntry[] => {
  const headers: JournalEntry[] = [
    {
      _tag: "Header",
      version: 1,
      jobId,
      kind: JobKind.COPY,
      request: { _tag: "Copy", source, target: location },
      label: unicode,
      root: { count: 2, name: ["folder", nfd, nfc] },
      target: "dest/folder",
      notice: [JobNotice.RACE, JobNotice.METADATA_LOSS, JobNotice.VERSION_KEPT],
      address: [
        {
          remoteId,
          provider: Provider.AWS,
          endpoint: "https://s3.test",
          region: "us-east-1",
          addressing: Addressing.VIRTUAL_HOST
        },
        {
          remoteId: otherRemoteId,
          provider: Provider.CUSTOM,
          endpoint: "http://nas.local:9000",
          region: "garage",
          addressing: Addressing.PATH
        },
        {
          remoteId,
          provider: Provider.GARAGE,
          endpoint: "https://s3.test",
          region: "garage",
          addressing: Addressing.PATH
        },
        {
          remoteId,
          endpoint: "http://s3.test",
          region: "r",
          addressing: Addressing.PATH
        },
        {
          remoteId,
          provider: Provider.MINIO,
          endpoint: "https://s3.test",
          region: "us-east-1",
          addressing: Addressing.PATH
        },
        {
          remoteId,
          provider: Provider.WASABI,
          endpoint: "https://s3.test",
          region: "us-east-1",
          addressing: Addressing.PATH
        },
        {
          remoteId,
          provider: Provider.BACKBLAZE_B2,
          endpoint: "https://s3.test",
          region: "us-west-004",
          addressing: Addressing.PATH
        },
        {
          remoteId,
          provider: Provider.CLOUDFLARE_R2,
          endpoint: "https://s3.test",
          region: "auto",
          addressing: Addressing.PATH
        }
      ],
      epoch: 1_767_225_600_000
    },
    {
      _tag: "Header",
      version: 1,
      jobId,
      kind: JobKind.MOVE,
      request: { _tag: "Move", source: manifestSource, target: location },
      label: "",
      target: null,
      notice: [JobNotice.NAME_COLLISION, JobNotice.NAME_FITTED, JobNotice.UNADDRESSABLE],
      epoch: -1
    },
    {
      _tag: "Header",
      version: 1,
      jobId,
      kind: JobKind.RENAME,
      request: { _tag: "Rename", source: ref, name: EntryName.make(unicode) },
      label: "rename",
      root: { count: 0, name: [] },
      target: "renamed",
      notice: [],
      epoch: 0
    },
    {
      _tag: "Header",
      version: 1,
      jobId,
      kind: JobKind.DELETE,
      request: { _tag: "Delete", source },
      label: "delete",
      target: null,
      notice: [],
      epoch: 0
    },
    {
      _tag: "Header",
      version: 1,
      jobId,
      kind: JobKind.UPLOAD,
      request: {
        _tag: "Upload",
        upload: {
          uploadId,
          location,
          folder: [EntryName.make("folder"), EntryName.make(nfd)],
          name: EntryName.make("file.txt"),
          size: TransferLimit.OBJECT,
          contentType: "text/plain",
          conflict: ConflictPolicy.REPLACE,
          replace: questionId,
          modifiedEpoch: 1_767_225_600_000
        }
      },
      label: "upload",
      target: "dest/file.txt",
      notice: [],
      epoch: 1
    },
    {
      _tag: "Header",
      version: 1,
      jobId,
      kind: JobKind.UPLOAD,
      request: {
        _tag: "Upload",
        upload: {
          uploadId,
          location,
          folder: [],
          name: EntryName.make("empty.bin"),
          size: 0,
          contentType: "",
          conflict: ConflictPolicy.ASK
        }
      },
      label: "upload",
      target: null,
      notice: [],
      epoch: 2
    },
    {
      _tag: "Header",
      version: 1,
      jobId,
      kind: JobKind.UPLOAD_PATH,
      request: {
        _tag: "UploadPath",
        path: ["/tmp/a", "C:\\Users\\a\\b", "\\\\host\\share\\file"],
        target: location
      },
      label: "upload path",
      target: "dest/path",
      notice: [],
      epoch: 3
    },
    {
      _tag: "Header",
      version: 1,
      jobId,
      kind: JobKind.DOWNLOAD_PATH,
      request: { _tag: "DownloadPath", source, directory: "/tmp/download" },
      label: "download path",
      target: null,
      notice: [],
      epoch: 4
    },
    {
      _tag: "Header",
      version: 1,
      jobId,
      kind: JobKind.UPLOAD,
      request: { _tag: "Folder", ref },
      label: "folder",
      target: "dest/folder/",
      notice: [],
      epoch: 5
    }
  ]
  const items: JournalEntry[] = [
    {
      _tag: "Item",
      item: 0,
      source: { _tag: "Remote", ref },
      target: { _tag: "Remote", ref: { remoteId, bucket, key: destKey } },
      size: 1_024,
      etag: '"abc"',
      modifiedEpoch: 1_767_225_600_000,
      marker: false,
      existing: null
    },
    {
      _tag: "Item",
      item: 1,
      source: { _tag: "Disk", directory: "/tmp/ก", name: unicode },
      target: { _tag: "Disk", directory: "C:\\Users\\a", name: "b" },
      size: 0,
      etag: null,
      modifiedEpoch: -5,
      marker: true,
      existing: version
    },
    {
      _tag: "Item",
      item: 2,
      source: null,
      target: { _tag: "Remote", ref: { remoteId: otherRemoteId, bucket, key: ObjectKey.make("a%20b/c") } },
      size: 99,
      etag: unicode,
      modifiedEpoch: 0,
      marker: false,
      existing: { etag: null, size: 1, modifiedEpoch: 2 }
    },
    {
      _tag: "Item",
      item: 3,
      source: null,
      target: { _tag: "Disk", directory: "/tmp/😀", name: "x" },
      size: 1,
      etag: null,
      modifiedEpoch: 0,
      marker: false,
      existing: { etag: unicode, size: 1, modifiedEpoch: 1 }
    }
  ]
  const rest: JournalEntry[] = [
    { _tag: "Sealed", count: 3, size: 1_123 },
    { _tag: "Started", conflict: ConflictPolicy.ASK, epoch: 0 },
    { _tag: "Started", conflict: ConflictPolicy.KEEP_BOTH, epoch: 1 },
    { _tag: "Started", conflict: ConflictPolicy.REPLACE, epoch: 2 },
    { _tag: "Started", conflict: ConflictPolicy.SKIP, epoch: -2 },
    { _tag: "Phase", phase: JobPhase.TRANSFER },
    { _tag: "Phase", phase: JobPhase.DELETE },
    { _tag: "Choice", item: 0, choice: ConflictChoice.KEEP_BOTH, everyItem: true },
    { _tag: "Choice", item: 1, choice: ConflictChoice.REPLACE, everyItem: false },
    { _tag: "Choice", item: 2, choice: ConflictChoice.SKIP, everyItem: false },
    { _tag: "Intent", item: 0, step: JournalStep.TRANSFER },
    { _tag: "Intent", item: 1, step: JournalStep.DELETE, epoch: 99 },
    { _tag: "Refused", item: 0 },
    { _tag: "Refused", item: 1, target: ref },
    { _tag: "Unanswered", item: 0, target: ref, epoch: 4 },
    { _tag: "Answered", item: 0, target: ref },
    { _tag: "Multipart", item: 0, uploadId: "up \u0e01", target: ref, partSize: 5 },
    { _tag: "Part", item: 0, number: 2, etag: "e", size: 5 },
    { _tag: "Part", item: 0, number: 3, etag: unicode, size: 5, digest: "digest" },
    {
      _tag: "Done",
      item: 0,
      step: JournalStep.TRANSFER,
      outcome: ItemOutcome.DONE,
      version,
      detail: unicode
    },
    {
      _tag: "Done",
      item: 1,
      step: JournalStep.DELETE,
      outcome: ItemOutcome.SOURCE_KEPT,
      version: null,
      detail: ""
    },
    {
      _tag: "Done",
      item: 2,
      step: JournalStep.TRANSFER,
      outcome: ItemOutcome.SKIPPED,
      version: null,
      detail: "skip"
    },
    {
      _tag: "Done",
      item: 3,
      step: JournalStep.TRANSFER,
      outcome: ItemOutcome.FAILED,
      version: null,
      detail: "fail"
    },
    { _tag: "State", state: JobState.PLANNED, detail: null, epoch: 0 },
    { _tag: "State", state: JobState.QUEUED, detail: "", epoch: 1 },
    { _tag: "State", state: JobState.RUNNING, detail: unicode, epoch: 2 },
    { _tag: "State", state: JobState.WAITING, detail: null, epoch: 3 },
    { _tag: "State", state: JobState.SUCCEEDED, detail: null, epoch: 4 },
    { _tag: "State", state: JobState.FAILED, detail: null, epoch: 5 },
    { _tag: "State", state: JobState.CANCELED, detail: null, epoch: 6 },
    { _tag: "State", state: JobState.INTERRUPTED, detail: null, epoch: 7 },
    { _tag: "Dismissed" }
  ]
  return [...headers, ...items, ...rest]
}

const richLines = (): ReadonlyArray<JournalLine> => ToLine(richEntries())

describe("job.mapper codec", () => {
  it("keeps file naming helpers", () => {
    expect(JobFile(jobId)).toBe(`job/${jobId}.ndjson`)
    expect(FileJob(`${jobId}.ndjson`)).toEqual(Option.some(jobId))
    expect(Option.isNone(FileJob("note.txt"))).toBe(true)
    expect(Option.isNone(FileJob("bad.ndjson"))).toBe(true)
    expect(WholeLine("a\nb\nc")).toBe("a\nb\n")
    expect(WholeLine("abc")).toBe("")
    expect(FirstLine("a\nb\nc\n", 2)).toBe("a\nb\n")
    expect(FirstLine("a\nb\n", 3)).toBeUndefined()
  })

  it("encodes every entry exactly like the Schema codec, with plain ASCII lines", () => {
    const lines = richLines()
    const expected = encodeRef(lines)
    const actual = EncodeLine(lines)
    expect(actual).toBe(expected)
    expect(/^[\x20-\x7e\n]*$/.test(actual)).toBe(true)
    expect(actual.split("\n").filter((line) => line.length > 0)).toHaveLength(lines.length)
    expect(actual).toContain("\\u0e01")
    expect(actual).toContain("\\ud83d\\ude00")
    expect(actual).toContain("\\u007f")
  })

  it("normalizes key order and drops unknown fields like Schema encoding", () => {
    const line = richLines().find((entry) => entry._tag === "Item")
    if (line === undefined || line._tag !== "Item") throw new Error("expected item")
    const reordered: JournalLine = {
      existing: line.existing,
      marker: line.marker,
      modifiedEpoch: line.modifiedEpoch,
      etag: line.etag,
      size: line.size,
      target: line.target,
      source: line.source,
      item: line.item,
      _tag: "Item",
      seq: line.seq
    }
    const noisy = { ...reordered, extra: "ignored" }
    expect(EncodeLine([reordered])).toBe(encodeRef([reordered]))
    expect(EncodeLine([noisy])).toBe(encodeRef([reordered]))
  })

  it("round-trips every entry variant and preserves values, NFC/NFD and optional keys", async () => {
    const lines = richLines()
    const text = EncodeLine(lines)
    const journal = await Effect.runPromise(DecodeJournal(text))
    expect(journal).toEqual({ entry: lines, torn: false, damaged: false })
    expect(journal.entry.find((one) => one._tag === "Header" && one.kind === JobKind.COPY)).toMatchObject({
      label: unicode,
      root: { count: 2, name: ["folder", nfd, nfc] }
    })
  })

  it("refuses optional keys explicitly set to undefined like Schema encoding", () => {
    const intent: JournalLine = { _tag: "Intent", item: 0, step: JournalStep.TRANSFER, seq: 0 }
    Object.defineProperty(intent, "epoch", { value: undefined, enumerable: true })
    expect(() => EncodeLine([intent])).toThrow()
    expect(() => encodeRef([intent])).toThrow()
  })

  it("decodes exactly like the reference codec for a rich mixed journal", async () => {
    const lines = richLines()
    const text = EncodeLine(lines)
    expect(await Effect.runPromise(DecodeJournal(text))).toEqual(decodeRef(text))
  })

  it("rejects damaged lines deterministically and stops before them", async () => {
    const lines = richLines()
    const firstEntry = lines[0]
    const firstItem = lines.find((entry) => entry._tag === "Item")
    if (firstEntry === undefined || firstItem === undefined) throw new Error("fixture missing")
    const first = EncodeLine([firstEntry]).split("\n")[0] ?? ""
    const second = EncodeLine([{ ...firstItem, seq: 1 }]).split("\n")[0] ?? ""
    const sealedLine: JournalLine = { _tag: "Sealed", count: 1, size: 1, seq: 2 }
    const third = EncodeLine([sealedLine]).split("\n")[0] ?? ""
    const damaged = [
      `${first}\n\n${third}\n`,
      `${first}\n{not json\n${third}\n`,
      `${first}\n${second.slice(0, 9)}\n${third}\n`,
      `${first}\n${second.replace('"_tag":"Item"', '"_tag":"Unknown"')}\n${third}\n`,
      `${first}\n${second.replace('"seq":1,', "")}\n${third}\n`,
      `${first}\n${second.replace('"seq":1', '"seq":"1"')}\n${third}\n`,
      `${first}\n${second.replace('"seq":1', '"seq":-1')}\n${third}\n`,
      `${first}\n${second.replace('"seq":1', '"seq":1.5')}\n${third}\n`,
      `${first}\n${second.replace('"seq":1', '"seq":9007199254740992')}\n${third}\n`,
      `${first}\n${second.replace("folder/sub/file-000000.txt", "folder%2fsub%2ffile")}\n${third}\n`,
      `${first}\n${second.replace("folder/sub/file-000000.txt", "folder a")}\n${third}\n`,
      `${first}\n${second.replace("folder/sub/file-000000.txt", "a".repeat(1_025))}\n${third}\n`,
      `${first}\n${second.replace("photos-bucket", "-bad")}\n${third}\n`,
      `${first}\n${second.replace(remoteId, "not-a-uuid")}\n${third}\n`,
      `${first}\n${second.replace('"item":0', '"item":-1')}\n${third}\n`,
      `${first}\n${second.replace('"marker":false', '"marker":null')}\n${third}\n`,
      `${first}\n\t${second}\n${third}\n`,
      `${first}\n${second.replace("folder", "โฟลเดอร์")}\n${third}\n`,
      `${first}\n${second.replace("folder", "fol\u007fder")}\n${third}\n`,
      `${first}\n${second} trailing\n${third}\n`,
      `${first}\n${second}${second}\n${third}\n`
    ]
    for (const value of damaged) {
      const actual = await Effect.runPromise(DecodeJournal(value))
      const expected = decodeRef(value)
      expect(actual).toEqual(expected)
      expect(actual.damaged).toBe(true)
      expect(actual.entry).toHaveLength(1)
    }
  })

  it("strips extra fields and accepts non-canonical key order via the Schema fallback", async () => {
    const lines = richLines()
    const headerEntry = lines[0]
    const itemEntry = lines.find((entry) => entry._tag === "Item")
    if (headerEntry === undefined || itemEntry === undefined) throw new Error("fixture missing")
    const header = EncodeLine([headerEntry]).split("\n")[0] ?? ""
    const item = EncodeLine([itemEntry]).split("\n")[0] ?? ""
    const withExtra = `${item.slice(0, -1)},"extra":{"a":1}}\n`
    const reorderedNested = `${item.replace(
      '{"_tag":"Remote","ref":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photos-bucket","key":"folder/sub/file-000000.txt"}}',
      '{"ref":{"key":"folder/sub/file-000000.txt","bucket":"photos-bucket","remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"},"_tag":"Remote"}'
    )}\n`
    const text = `${header}\n${withExtra}${reorderedNested}`
    const actual = await Effect.runPromise(DecodeJournal(text))
    expect(actual).toEqual(decodeRef(text))
    expect(actual.entry).toHaveLength(3)
    expect(actual.entry[1]).not.toHaveProperty("extra")
  })

  it("leaves a torn last line out at every byte with escaped unicode", async () => {
    const lines: JournalLine[] = [
      { _tag: "State", state: JobState.RUNNING, detail: "ก\né😀\u007f\u0080", epoch: 1, seq: 0 },
      { _tag: "Phase", phase: JobPhase.DELETE, seq: 1 },
      { _tag: "Dismissed", seq: 2 }
    ]
    const text = EncodeLine(lines)
    expect(text).toBe(encodeRef(lines))
    for (let end = 0; end <= text.length; end++) {
      const cut = text.slice(0, end)
      const whole = WholeLine(cut)
      const expectedCount = whole === "" ? 0 : whole.slice(0, -1).split("\n").length
      const actual = await Effect.runPromise(DecodeJournal(cut))
      expect(actual.entry).toHaveLength(expectedCount)
      expect(actual.damaged).toBe(false)
      expect(actual.torn).toBe(whole.length < cut.length)
    }
  })

  it("matches the reference codec over random malformed line mutations", async () => {
    let seed = 0x12345678
    const random = () => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
      return seed
    }
    const corpus = EncodeLine(richLines())
      .split("\n")
      .filter((line) => line.length > 0)
    const fragments = [
      "",
      " ",
      "null",
      "1",
      "1e400",
      "-0",
      "1.5",
      "true",
      "[]",
      "{}",
      '"x"',
      "\u0000",
      "\ufffd",
      "\u007f",
      "\\u0e01",
      '"extra":1'
    ]
    const pick = (items: ReadonlyArray<string>) => items[random() % items.length] ?? ""
    for (let round = 0; round < 250; round++) {
      const line = pick(corpus)
      const kind = random() % 8
      let changed = line
      if (kind === 0) {
        const cut = 1 + (random() % Math.max(1, line.length - 1))
        changed = line.slice(0, cut)
      } else if (kind === 1) {
        const at = random() % Math.max(1, line.length)
        changed = `${line.slice(0, at)}${pick(fragments)}${line.slice(at)}`
      } else if (kind === 2) {
        changed = line.replace(/"seq":\d+/, `"seq":${pick(["1", "-1", "1.5", "9007199254740992", '"1"', "null"])}`)
      } else if (kind === 3) {
        const at = random() % line.length
        changed = `${line.slice(0, at)}${line.slice(at + 1)}`
      } else if (kind === 4) {
        changed = line.replace(/"_tag":"[^"]+"/, `"_tag":"${pick(["Bogus", "Item", "Header", "Dismissed", ""])}"`)
      } else if (kind === 5) {
        changed = line.replace(/:\s*(null|true|false|\d+|"[^"]*")/, () =>
          pick([":null", ":true", ":false", ":-1", ':"x"', ":{ }", ":[]"])
        )
      } else if (kind === 6) {
        changed = `${line}\n${line}`
      } else {
        changed = `${line.slice(0, Math.floor(line.length / 2))}`
      }
      const text = changed.includes("\n") ? changed : `${changed}\n`
      const actual = await Effect.runPromise(DecodeJournal(text))
      const expected = decodeRef(text)
      expect(actual).toEqual(expected)
    }
  })

  it("matches the reference decoder for invalid shapes across every tag", async () => {
    const lines = richLines()
    const encoded = EncodeLine(lines)
      .split("\n")
      .filter((line) => line.length > 0)
    const invalid = [
      '{"seq":0,"_tag":"Dismissed","extra":1}',
      '{"seq":0,"_tag":"Dismissed"}',
      '{"seq":0,"_tag":"Item","item":0,"source":null,"target":null,"size":0,"etag":null,"modifiedEpoch":0,"marker":false,"existing":null}',
      '{"seq":0,"_tag":"Item","item":0,"source":{"_tag":"Remote","ref":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photos-bucket","key":"a%2fB"}},"target":null,"size":0,"etag":null,"modifiedEpoch":0,"marker":false,"existing":null}',
      '{"seq":0,"_tag":"Sealed","count":1,"size":2}',
      '{"seq":0,"_tag":"Sealed","count":-1,"size":2}',
      '{"seq":0,"_tag":"Sealed","count":1.5,"size":2}',
      '{"seq":0,"_tag":"Sealed","count":1,"size":2,"extra":1}',
      '{"seq":0,"_tag":"Started","conflict":"ask","epoch":0}',
      '{"seq":0,"_tag":"Started","conflict":"bogus","epoch":0}',
      '{"seq":0,"_tag":"Phase","phase":"transfer"}',
      '{"seq":0,"_tag":"Phase","phase":"bogus"}',
      '{"seq":0,"_tag":"Choice","item":0,"choice":"skip","everyItem":false}',
      '{"seq":0,"_tag":"Choice","item":0,"choice":"ask","everyItem":false}',
      '{"seq":0,"_tag":"Intent","item":0,"step":"transfer"}',
      '{"seq":0,"_tag":"Intent","item":0,"step":"transfer","epoch":null}',
      '{"seq":0,"_tag":"Refused","item":0,"target":null}',
      '{"seq":0,"_tag":"Unanswered","item":0,"target":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photos-bucket","key":"a"},"epoch":0}',
      '{"seq":0,"_tag":"Answered","item":0,"target":null}',
      '{"seq":0,"_tag":"Multipart","item":0,"uploadId":5,"target":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photos-bucket","key":"a"},"partSize":1}',
      '{"seq":0,"_tag":"Part","item":0,"number":1,"etag":"e","size":1,"digest":null}',
      '{"seq":0,"_tag":"Done","item":0,"step":"transfer","outcome":"bogus","version":null,"detail":""}',
      '{"seq":0,"_tag":"State","state":"bogus","detail":null,"epoch":0}',
      '{"seq":0,"_tag":"Header","version":2,"jobId":"1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","kind":"copy","request":{"_tag":"Delete","source":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photos-bucket","selection":{"_tag":"Pick","key":["a"]}}},"label":"","target":null,"notice":[],"epoch":0}',
      '{"seq":0,"_tag":"Header","version":1,"jobId":"1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","kind":"copy","request":{"_tag":"Delete","source":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photos-bucket","selection":{"_tag":"Pick","key":[]}}},"label":"","target":null,"notice":[],"epoch":0}',
      '{"seq":0,"_tag":"Header","version":1,"jobId":"1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","kind":"copy","request":{"_tag":"Delete","source":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photos-bucket","selection":{"_tag":"Pick","key":["a"]}}},"label":"","target":null,"notice":["bogus"],"epoch":0}',
      '{"seq":0,"_tag":"Header","version":1,"jobId":"1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","kind":"copy","request":{"_tag":"Delete","source":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photos-bucket","selection":{"_tag":"Pick","key":["a"]}}},"label":"","target":null,"notice":[],"address":[{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","provider":"bogus","endpoint":"https://s3.test","region":"r","addressing":"path"}],"epoch":0}',
      '{"seq":0,"_tag":"Header","version":1,"jobId":"1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","kind":"copy","request":{"_tag":"UploadPath","path":[],"target":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photos-bucket","prefix":""}},"label":"","target":null,"notice":[],"epoch":0}',
      '{"seq":0,"_tag":"Header","version":1,"jobId":"1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","kind":"copy","request":{"_tag":"UploadPath","path":["relative"],"target":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photos-bucket","prefix":""}},"label":"","target":null,"notice":[],"epoch":0}',
      '{"seq":0,"_tag":"Header","version":1,"jobId":"1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","kind":"copy","request":{"_tag":"Upload","upload":{"uploadId":"2b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","location":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photos-bucket","prefix":""},"folder":[],"name":"a/b","size":0,"contentType":"","conflict":"ask"}},"label":"","target":null,"notice":[],"epoch":0}',
      '{"seq":0,"_tag":"Header","version":1,"jobId":"1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","kind":"copy","request":{"_tag":"Upload","upload":{"uploadId":"2b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","location":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photos-bucket","prefix":""},"folder":[],"name":"a","size":5497558138881,"contentType":"","conflict":"ask"}},"label":"","target":null,"notice":[],"epoch":0}',
      '{"seq":0,"_tag":"Header","version":1,"jobId":"1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","kind":"copy","request":{"_tag":"Upload","upload":{"uploadId":"2b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","location":{"remoteId":"0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11","bucket":"photos-bucket","prefix":"bad"},"folder":[],"name":"a","size":0,"contentType":"","conflict":"ask"}},"label":"","target":null,"notice":[],"epoch":0}'
    ]
    for (const value of invalid) {
      const actual = await Effect.runPromise(DecodeJournal(`${value}\n`))
      const expected = decodeRef(`${value}\n`)
      expect(actual).toEqual(expected)
    }
    for (const line of encoded.slice(0, 20)) {
      expect(await Effect.runPromise(DecodeJournal(`${line}\n`))).toEqual(decodeRef(`${line}\n`))
    }
  })

  it("decodes a 100,000-line journal in one batch", async () => {
    const count = 100_000
    const lines: JournalLine[] = []
    for (let index = 0; index < count; index++) {
      lines.push({
        _tag: "Item",
        item: index,
        source: { _tag: "Remote", ref: { remoteId, bucket, key } },
        target: { _tag: "Remote", ref: { remoteId, bucket, key: destKey } },
        size: index,
        etag: `"${index.toString(16)}"`,
        modifiedEpoch: index,
        marker: false,
        existing: null,
        seq: index
      })
    }
    const text = EncodeLine(lines)
    const journal = await Effect.runPromise(DecodeJournal(text))
    expect(journal.entry).toHaveLength(count)
    expect(journal.damaged).toBe(false)
    expect(journal.torn).toBe(false)
    expect(journal.entry[0]).toEqual(lines[0])
    expect(journal.entry.at(-1)).toEqual(lines.at(-1))
  })

  it("survives oversized values, non-canonical keys and unicode boundaries", async () => {
    const lines = richLines()
    const encoded = EncodeLine(lines)
      .split("\n")
      .filter((line) => line.length > 0)
    const item = encoded[1] ?? ""
    const cases = [
      item.replace("folder/sub/file-000000.txt", "a".repeat(1_024)),
      item.replace("folder/sub/file-000000.txt", "a".repeat(1_025)),
      item.replace("folder/sub/file-000000.txt", "%E0%B8%81"),
      item.replace("folder/sub/file-000000.txt", "%e0%b8%81"),
      item.replace("folder/sub/file-000000.txt", "a%41"),
      item.replace("folder/sub/file-000000.txt", ""),
      item.replace('"marker":false', '"marker":"false"'),
      item.replace('"size":1024', '"size":1024.0'),
      item.replace('"size":1024', '"size":-0'),
      item.replace('"size":1024', '"size":9007199254740991'),
      item.replace('"size":1024', '"size":9007199254740992')
    ]
    for (const value of cases) {
      const actual = await Effect.runPromise(DecodeJournal(`${value}\n`))
      expect(actual).toEqual(decodeRef(`${value}\n`))
    }
  })

  it("matches reference decode on empty and newline-only text", async () => {
    for (const text of ["", "\n", "\n\n", "{", "{}", "{}\n", '{"seq":0}\n']) {
      expect(await Effect.runPromise(DecodeJournal(text))).toEqual(decodeRef(text))
    }
  })

  it("matches reference decode on invalid values across every entry field", async () => {
    const remote = remoteId
    const baseHeader = {
      seq: 0,
      _tag: "Header",
      version: 1,
      jobId,
      kind: "copy",
      request: {
        _tag: "Delete",
        source: { remoteId: remote, bucket, selection: { _tag: "Pick", key: ["a"] } }
      },
      label: "",
      target: null,
      notice: [],
      epoch: 0
    }
    const baseItem = {
      seq: 0,
      _tag: "Item",
      item: 0,
      source: null,
      target: null,
      size: 0,
      etag: null,
      modifiedEpoch: 0,
      marker: false,
      existing: null
    }
    const header = (overrides: Record<string, unknown>) => JSON.stringify({ ...baseHeader, ...overrides })
    const item = (overrides: Record<string, unknown>) => JSON.stringify({ ...baseItem, ...overrides })
    const refValue = { remoteId: remote, bucket, key: "a" }
    const locationValue = { remoteId: remote, bucket, prefix: "a/" }
    const selectionValue = { _tag: "Pick", key: ["a"] }
    const upload = {
      uploadId: jobId,
      location: locationValue,
      folder: [],
      name: "a",
      size: 0,
      contentType: "",
      conflict: "ask"
    }
    const longKey = "a".repeat(1_025)
    const lines = [
      header({ extra: 1 }),
      header({ seq: 1, version: 2 }),
      header({ jobId: "bad" }),
      header({ kind: "bad" }),
      header({ request: null }),
      header({ request: { _tag: "Copy", source: null, target: locationValue } }),
      header({ request: { _tag: "Rename", source: refValue, name: "a/b" } }),
      header({ request: { _tag: "Delete", source: { remoteId: remote, bucket, selection: null } } }),
      header({ request: { _tag: "Delete", source: { remoteId: remote, bucket, selection: { _tag: "Nope" } } } }),
      header({
        request: { _tag: "Delete", source: { remoteId: remote, bucket, selection: { _tag: "Pick", key: [] } } }
      }),
      header({
        request: { _tag: "Delete", source: { remoteId: remote, bucket, selection: { _tag: "Pick", key: "a" } } }
      }),
      header({
        request: { _tag: "Delete", source: { remoteId: remote, bucket, selection: { _tag: "Pick", key: [1] } } }
      }),
      header({
        request: {
          _tag: "Delete",
          source: { remoteId: remote, bucket, selection: { _tag: "Pick", key: ["a"], extra: 1 } }
        }
      }),
      header({
        request: {
          _tag: "Delete",
          source: {
            remoteId: remote,
            bucket,
            selection: { _tag: "Pick", key: Array.from({ length: 1_001 }, () => "a") }
          }
        }
      }),
      header({
        request: {
          _tag: "Delete",
          source: { remoteId: remote, bucket, selection: { _tag: "Manifest", manifestId: "bad", except: [] } }
        }
      }),
      header({
        request: {
          _tag: "Delete",
          source: { remoteId: remote, bucket, selection: { _tag: "Manifest", manifestId: questionId, except: "a" } }
        }
      }),
      header({
        request: {
          _tag: "Delete",
          source: {
            remoteId: remote,
            bucket,
            selection: { _tag: "Manifest", manifestId: questionId, except: [longKey] }
          }
        }
      }),
      header({
        request: {
          _tag: "Delete",
          source: {
            remoteId: remote,
            bucket,
            selection: { _tag: "Manifest", manifestId: questionId, except: Array.from({ length: 1_001 }, () => "a") }
          }
        }
      }),
      header({
        request: { _tag: "Delete", source: { remoteId: remote, bucket, selection: selectionValue, extra: 1 } }
      }),
      header({ request: { _tag: "UploadPath", path: "a", target: locationValue } }),
      header({ request: { _tag: "UploadPath", path: [], target: locationValue } }),
      header({
        request: { _tag: "UploadPath", path: Array.from({ length: 1_001 }, () => "/a"), target: locationValue }
      }),
      header({ request: { _tag: "UploadPath", path: ["relative"], target: locationValue } }),
      header({ request: { _tag: "UploadPath", path: [`/${"a".repeat(4_096)}`], target: locationValue } }),
      header({ request: { _tag: "UploadPath", path: [1], target: locationValue } }),
      header({ request: { _tag: "UploadPath", path: ["/a"], target: locationValue, extra: 1 } }),
      header({ request: { _tag: "DownloadPath", source: null, directory: "/a" } }),
      header({
        request: {
          _tag: "DownloadPath",
          source: { remoteId: remote, bucket, selection: selectionValue },
          directory: "relative"
        }
      }),
      header({ request: { _tag: "Upload", upload: null } }),
      header({ request: { _tag: "Upload", upload: { ...upload, extra: 1 } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, uploadId: "bad" } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, location: null } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, folder: "a" } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, folder: Array.from({ length: 65 }, () => "a") } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, folder: ["a/b"] } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, folder: [""] } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, folder: ["."] } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, folder: [".."] } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, folder: ["a\\0"] } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, folder: ["\\uD800"] } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, name: "a/b" } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, size: -1 } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, size: TransferLimit.OBJECT + 1 } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, contentType: "x".repeat(256) } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, contentType: 1 } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, conflict: "nope" } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, replace: "bad" } } }),
      header({ request: { _tag: "Upload", upload: { ...upload, modifiedEpoch: 1.5 } } }),
      header({ request: { _tag: "Folder", ref: null } }),
      header({ request: { _tag: "Folder", ref: refValue, extra: 1 } }),
      header({ label: 1 }),
      header({ root: [], target: null }),
      header({ root: { count: 1, name: [] }, target: null }),
      header({ root: { count: -1, name: [] } }),
      header({ root: { count: 1, name: "a" } }),
      header({ root: { count: 1, name: [1] } }),
      header({ root: { count: 1, name: [], extra: 1 } }),
      header({ target: 1 }),
      header({ notice: "a" }),
      header({ notice: ["nope"] }),
      header({ address: "a" }),
      header({ address: [null] }),
      header({
        address: [{ ...locationValue, endpoint: "ftp://x", region: "r", addressing: "path", provider: "aws" }]
      }),
      header({ address: [{ remoteId: remote, endpoint: 1, region: "r", addressing: "path" }] }),
      header({ address: [{ remoteId: remote, endpoint: "https://x", region: "", addressing: "path" }] }),
      header({ address: [{ remoteId: remote, endpoint: "https://x", region: "r".repeat(65), addressing: "path" }] }),
      header({ address: [{ remoteId: remote, endpoint: "https://x", region: "r", addressing: "nope" }] }),
      header({
        address: [{ remoteId: remote, endpoint: "https://x", region: "r", addressing: "path", provider: "nope" }]
      }),
      header({ address: [{ remoteId: remote, endpoint: "https://user:pass@x", region: "r", addressing: "path" }] }),
      header({ address: [{ remoteId: remote, endpoint: "https://x?a=1", region: "r", addressing: "path" }] }),
      header({
        address: [{ remoteId: remote, endpoint: `https://${"a".repeat(2_040)}`, region: "r", addressing: "path" }]
      }),
      header({ address: [{ remoteId: "bad", endpoint: "https://x", region: "r", addressing: "path" }] }),
      header({ address: [{ remoteId: remote, endpoint: "https://x", region: "r", addressing: "path", extra: 1 }] }),
      header({ epoch: 1.5 }),
      header({ seq: -1 }),
      header({ seq: "0" }),
      item({ extra: 1 }),
      item({ item: -1 }),
      item({ size: -1 }),
      item({ modifiedEpoch: 1.5 }),
      item({ marker: "false" }),
      item({ etag: 1 }),
      item({ source: 1 }),
      item({ source: { _tag: "Remote", ref: refValue, extra: 1 } }),
      item({ source: { ref: refValue, _tag: "Remote" } }),
      item({ source: { _tag: "Remote" } }),
      item({ source: { _tag: "Nope" } }),
      item({ source: { _tag: "Remote", ref: { bucket, remoteId: remote, key: "a" } } }),
      item({ source: { _tag: "Remote", ref: { remoteId: remote, key: "a" } } }),
      item({ source: { _tag: "Remote", ref: { remoteId: remote, bucket, key: "a", extra: 1 } } }),
      item({ source: { _tag: "Remote", ref: { remoteId: "bad", bucket, key: "a" } } }),
      item({ source: { _tag: "Remote", ref: { remoteId: remote, bucket: "x", key: "a" } } }),
      item({ source: { _tag: "Remote", ref: { remoteId: remote, bucket, key: 1 } } }),
      item({ source: { _tag: "Remote", ref: { remoteId: remote, bucket, key: longKey } } }),
      item({ source: { _tag: "Disk", directory: "/a", name: "a", extra: 1 } }),
      item({ source: { directory: "/a", _tag: "Disk", name: "a" } }),
      item({ source: { _tag: "Disk", directory: 1, name: "a" } }),
      item({ existing: 1 }),
      item({ existing: { etag: null, size: 0, modifiedEpoch: 0, extra: 1 } }),
      item({ existing: { size: 0, etag: null, modifiedEpoch: 0 } }),
      item({ existing: { etag: 1, size: 0, modifiedEpoch: 0 } }),
      item({ existing: { etag: null, size: -1, modifiedEpoch: 0 } }),
      item({ existing: { etag: null, size: 0, modifiedEpoch: 1.5 } }),
      JSON.stringify({ seq: 0, _tag: "Sealed", count: -1, size: 0 }),
      JSON.stringify({ seq: 0, _tag: "Sealed", count: 0, size: "0" }),
      JSON.stringify({ seq: 0, _tag: "Sealed", count: 0, size: 0, extra: 1 }),
      JSON.stringify({ seq: 0, _tag: "Started", conflict: "nope", epoch: 0 }),
      JSON.stringify({ seq: 0, _tag: "Started", conflict: "ask", epoch: 1.5 }),
      JSON.stringify({ seq: 0, _tag: "Phase", phase: "nope" }),
      JSON.stringify({ seq: 0, _tag: "Choice", item: -1, choice: "skip", everyItem: false }),
      JSON.stringify({ seq: 0, _tag: "Choice", item: 0, choice: "ask", everyItem: false }),
      JSON.stringify({ seq: 0, _tag: "Choice", item: 0, choice: "skip", everyItem: 1 }),
      JSON.stringify({ seq: 0, _tag: "Intent", item: -1, step: "transfer" }),
      JSON.stringify({ seq: 0, _tag: "Intent", item: 0, step: "nope" }),
      JSON.stringify({ seq: 0, _tag: "Intent", item: 0, step: "transfer", epoch: 1.5 }),
      JSON.stringify({ seq: 0, _tag: "Refused", item: -1 }),
      JSON.stringify({ seq: 0, _tag: "Refused", item: 0, target: null }),
      JSON.stringify({ seq: 0, _tag: "Refused", item: 0, target: refValue, extra: 1 }),
      JSON.stringify({ seq: 0, _tag: "Unanswered", item: 0, target: null, epoch: 0 }),
      JSON.stringify({ seq: 0, _tag: "Unanswered", item: 0, target: refValue, epoch: 1.5 }),
      JSON.stringify({ seq: 0, _tag: "Answered", item: 0, target: null }),
      JSON.stringify({ seq: 0, _tag: "Answered", item: -1, target: refValue }),
      JSON.stringify({ seq: 0, _tag: "Multipart", item: 0, uploadId: 1, target: refValue, partSize: 1 }),
      JSON.stringify({ seq: 0, _tag: "Multipart", item: 0, uploadId: "u", target: null, partSize: 1 }),
      JSON.stringify({ seq: 0, _tag: "Multipart", item: 0, uploadId: "u", target: refValue, partSize: -1 }),
      JSON.stringify({ seq: 0, _tag: "Part", item: 0, number: -1, etag: "e", size: 1 }),
      JSON.stringify({ seq: 0, _tag: "Part", item: 0, number: 1, etag: 1, size: 1 }),
      JSON.stringify({ seq: 0, _tag: "Part", item: 0, number: 1, etag: "e", size: -1 }),
      JSON.stringify({ seq: 0, _tag: "Part", item: 0, number: 1, etag: "e", size: 1, digest: 1 }),
      JSON.stringify({ seq: 0, _tag: "Done", item: 0, step: "nope", outcome: "done", version: null, detail: "" }),
      JSON.stringify({ seq: 0, _tag: "Done", item: 0, step: "transfer", outcome: "nope", version: null, detail: "" }),
      JSON.stringify({ seq: 0, _tag: "Done", item: 0, step: "transfer", outcome: "done", version: 1, detail: "" }),
      JSON.stringify({ seq: 0, _tag: "Done", item: 0, step: "transfer", outcome: "done", version: null, detail: 1 }),
      JSON.stringify({
        seq: 0,
        _tag: "Done",
        item: 0,
        step: "transfer",
        outcome: "done",
        version: null,
        detail: "",
        extra: 1
      }),
      JSON.stringify({ seq: 0, _tag: "State", state: "nope", detail: null, epoch: 0 }),
      JSON.stringify({ seq: 0, _tag: "State", state: "planned", detail: 1, epoch: 0 }),
      JSON.stringify({ seq: 0, _tag: "State", state: "planned", detail: null, epoch: 1.5 }),
      JSON.stringify({ seq: 0, _tag: "Dismissed", extra: 1 }),
      JSON.stringify({ seq: 0, _tag: "Dismissed", seq2: 1 }),
      JSON.stringify({ seq: 0, _tag: "Unknown" }),
      JSON.stringify({ _tag: "Dismissed" }),
      JSON.stringify({
        seq: 0,
        _tag: "Header",
        version: 1,
        jobId,
        kind: "copy",
        request: { _tag: "Rename", source: refValue, name: "" },
        label: "",
        target: null,
        notice: [],
        epoch: 0
      }),
      JSON.stringify({
        seq: 0,
        _tag: "Header",
        version: 1,
        jobId,
        kind: "copy",
        request: { _tag: "Rename", source: refValue, name: "." },
        label: "",
        target: null,
        notice: [],
        epoch: 0
      }),
      JSON.stringify({
        seq: 0,
        _tag: "Header",
        version: 1,
        jobId,
        kind: "copy",
        request: { _tag: "Rename", source: refValue, name: ".." },
        label: "",
        target: null,
        notice: [],
        epoch: 0
      }),
      JSON.stringify({
        seq: 0,
        _tag: "Header",
        version: 1,
        jobId,
        kind: "copy",
        request: { _tag: "Rename", source: refValue, name: "a\\0" },
        label: "",
        target: null,
        notice: [],
        epoch: 0
      }),
      JSON.stringify({
        seq: 0,
        _tag: "Header",
        version: 1,
        jobId,
        kind: "copy",
        request: { _tag: "Rename", source: refValue, name: "\\uD800" },
        label: "",
        target: null,
        notice: [],
        epoch: 0
      }),
      JSON.stringify({
        seq: 0,
        _tag: "Header",
        version: 1,
        jobId,
        kind: "copy",
        request: { _tag: "Rename", source: refValue, name: "a/b" },
        label: "",
        target: null,
        notice: [],
        epoch: 0
      })
    ]
    for (const line of lines) {
      const text = `${line}\n`
      const actual = await Effect.runPromise(DecodeJournal(text))
      const expected = decodeRef(text)
      expect(actual).toEqual(expected)
    }
  })

  it("refuses every optional key explicitly set to undefined like Schema encoding", () => {
    const lines = richLines()
    const header = lines.find((line) => line._tag === "Header" && line.kind === JobKind.COPY)
    const uploadHeader = lines.find(
      (line) => line._tag === "Header" && line.request._tag === "Upload" && line.request.upload.replace !== undefined
    )
    const addressHeader = lines.find(
      (line) => line._tag === "Header" && line.kind === JobKind.COPY && line.address !== undefined
    )
    const intent = lines.find((line) => line._tag === "Intent" && line.epoch !== undefined)
    const refused = lines.find((line) => line._tag === "Refused" && line.target !== undefined)
    const part = lines.find((line) => line._tag === "Part" && line.digest !== undefined)
    if (
      header === undefined ||
      uploadHeader === undefined ||
      addressHeader === undefined ||
      intent === undefined ||
      refused === undefined ||
      part === undefined
    ) {
      throw new Error("fixture missing")
    }
    const cases: JournalLine[] = []
    for (const key of ["root", "address"] as const) {
      const copy = { ...header }
      Object.defineProperty(copy, key, { value: undefined, enumerable: true, configurable: true, writable: true })
      cases.push(copy)
    }
    if (uploadHeader._tag === "Header" && uploadHeader.request._tag === "Upload") {
      const baseUpload = uploadHeader.request.upload
      const copy = { ...uploadHeader, request: { ...uploadHeader.request, upload: { ...baseUpload } } }
      Object.defineProperty(copy.request.upload, "replace", {
        value: undefined,
        enumerable: true,
        configurable: true,
        writable: true
      })
      cases.push(copy)
      const copy2 = { ...uploadHeader, request: { ...uploadHeader.request, upload: { ...baseUpload } } }
      Object.defineProperty(copy2.request.upload, "modifiedEpoch", {
        value: undefined,
        enumerable: true,
        configurable: true,
        writable: true
      })
      cases.push(copy2)
    }
    if (addressHeader._tag === "Header" && addressHeader.address !== undefined) {
      const first = addressHeader.address[0]
      if (first !== undefined) {
        const copied = { ...first }
        Object.defineProperty(copied, "provider", {
          value: undefined,
          enumerable: true,
          configurable: true,
          writable: true
        })
        cases.push({ ...addressHeader, address: [copied] })
      }
    }
    const intentCopy = { ...intent }
    Object.defineProperty(intentCopy, "epoch", {
      value: undefined,
      enumerable: true,
      configurable: true,
      writable: true
    })
    cases.push(intentCopy)
    const refusedCopy = { ...refused }
    Object.defineProperty(refusedCopy, "target", {
      value: undefined,
      enumerable: true,
      configurable: true,
      writable: true
    })
    cases.push(refusedCopy)
    const partCopy = { ...part }
    Object.defineProperty(partCopy, "digest", {
      value: undefined,
      enumerable: true,
      configurable: true,
      writable: true
    })
    cases.push(partCopy)
    for (const line of cases) {
      expect(() => EncodeLine([line])).toThrow()
      expect(() => encodeRef([line])).toThrow()
    }
  })

  it("falls back to Schema encoding for non-Item entries with extra fields or reordered keys", () => {
    const lines = richLines()
    const found = lines.find((line) => line._tag === "Header" && line.kind === JobKind.MOVE)
    if (found === undefined || found._tag !== "Header") throw new Error("fixture missing")
    const header = found
    const noisy = { ...header, extra: "x" }
    expect(EncodeLine([noisy])).toBe(encodeRef([header]))
    const reordered: JournalLine = {
      target: header.target,
      label: header.label,
      request: header.request,
      kind: header.kind,
      jobId: header.jobId,
      version: header.version,
      _tag: "Header",
      notice: header.notice,
      epoch: header.epoch,
      seq: header.seq
    }
    expect(EncodeLine([reordered])).toBe(encodeRef([header]))
  })
})
