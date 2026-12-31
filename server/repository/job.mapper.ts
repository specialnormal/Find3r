import { Effect, Option, Schema } from "effect"

import { DataPath } from "@/shared/config/app.config"
import { HostName } from "@/shared/config/host.config"
import { ItemOutcome, JobKind, JobNotice, JobPhase, JobState, JournalStep } from "@/shared/config/job.config"
import { ListingLimit } from "@/shared/config/listing.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { ConflictChoice, ConflictPolicy, TransferLimit } from "@/shared/config/transfer.config"
import { JobId } from "@/shared/dto/job.dto"
import { type FolderPrefix, type ObjectKey, ParseObjectKey } from "@/shared/dto/key.dto"
import { Count } from "@/shared/dto/number.dto"
import type { Location, ObjectRef, Selection } from "@/shared/dto/object.dto"
import { IsRooted } from "@/shared/dto/path.dto"
import type { UploadRequest } from "@/shared/dto/upload.dto"

import { JournalEntry, type Journal, type JournalLine, type RemoteAddress } from "../entity/job.entity"

const encode = Schema.encodeSync(Schema.fromJsonString(JournalEntry))
const decodeEntry = Schema.decodeUnknownOption(JournalEntry)
const decodePlace = Schema.decodeUnknownOption(Schema.Struct({ seq: Count }))
const suffix = ".ndjson"
const decodeId = Schema.decodeUnknownOption(JobId)

type HeaderEntry = Extract<JournalEntry, { readonly _tag: "Header" }>
type Request = HeaderEntry["request"]
type Version = Extract<JournalEntry, { readonly _tag: "Item" }>["existing"]

const uuidPattern =
  /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|[fF]{8}-[fF]{4}-[fF]{4}-[fF]{4}-[fF]{12})$/
const bucketPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{1,254}$/
const plainLine = /^[\x20-\x7e]+$/
const highUnit = /[\u007f-\uffff]/
const highUnits = /[\u007f-\uffff]/g

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const isArray = (value: unknown): value is ReadonlyArray<unknown> => Array.isArray(value)
const isInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value)
const isCount = (value: unknown): value is number => isInt(value) && value >= 0
const isString = (value: unknown): value is string => typeof value === "string"
const isUuid = (value: unknown): value is string => typeof value === "string" && uuidPattern.test(value)
const isBucket = (value: unknown): value is string => typeof value === "string" && bucketPattern.test(value)
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean"

const enumOf = <T extends string>(values: Record<string, T>) => {
  const allowed: ReadonlySet<string> = new Set(Object.values(values))
  return (value: unknown): value is T => typeof value === "string" && allowed.has(value)
}
const isJobKind = enumOf(JobKind)
const isJobNotice = enumOf(JobNotice)
const isJobPhase = enumOf(JobPhase)
const isJobState = enumOf(JobState)
const isJournalStep = enumOf(JournalStep)
const isItemOutcome = enumOf(ItemOutcome)
const isConflictPolicy = enumOf(ConflictPolicy)
const isConflictChoice = enumOf(ConflictChoice)
const isProvider = enumOf(Provider)
const isAddressing = enumOf(Addressing)

const onlyAllowed = (value: Record<string, unknown>, allowed: ReadonlyArray<string>): boolean => {
  for (const key in value) if (!allowed.includes(key)) return false
  return true
}

const isEntryName = (value: unknown): value is string =>
  typeof value === "string" &&
  value !== "" &&
  value !== "." &&
  value !== ".." &&
  !value.includes("/") &&
  !value.includes("\0") &&
  value.isWellFormed()

const isLocalPath = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 4_096 &&
  (IsRooted(value, HostName.POSIX) || IsRooted(value, HostName.WINDOWS))

const isEndpoint = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 2_048 || !URL.canParse(value)) return false
  const url = new URL(value)
  if (url.protocol !== "https:" && url.protocol !== "http:") return false
  return url.username === "" && url.password === "" && !/[?#]/.test(value)
}

const isRegion = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= 64

const isObjectKey = (value: unknown): value is ObjectKey =>
  typeof value === "string" && ParseObjectKey(value) !== undefined

const isFolderPrefix = (value: unknown): value is FolderPrefix =>
  typeof value === "string" && (value === "" || (value.endsWith("/") && ParseObjectKey(value) !== undefined))

const isObjectRef = (value: unknown): value is ObjectRef => {
  if (!isRecord(value) || !onlyAllowed(value, ["remoteId", "bucket", "key"])) return false
  const { remoteId, bucket, key } = value
  return isUuid(remoteId) && isBucket(bucket) && isObjectKey(key)
}

const isVersion = (value: unknown): value is Version => {
  if (value === null) return true
  if (!isRecord(value) || !onlyAllowed(value, ["etag", "size", "modifiedEpoch"])) return false
  const { etag, size, modifiedEpoch } = value
  return (etag === null || isString(etag)) && isCount(size) && isInt(modifiedEpoch)
}

const isLocation = (value: unknown): value is Location => {
  if (!isRecord(value) || !onlyAllowed(value, ["remoteId", "bucket", "prefix"])) return false
  const { remoteId, bucket, prefix } = value
  return isUuid(remoteId) && isBucket(bucket) && isFolderPrefix(prefix)
}

const isSelection = (value: unknown): value is Selection => {
  if (!isRecord(value)) return false
  if (value._tag === "Pick") {
    if (!onlyAllowed(value, ["_tag", "key"]) || !isArray(value.key)) return false
    const { key } = value
    if (key.length < 1 || key.length > ListingLimit.SELECTION) return false
    for (const one of key) if (!isObjectKey(one)) return false
    return true
  }
  if (value._tag === "Manifest") {
    if (!onlyAllowed(value, ["_tag", "manifestId", "except"]) || !isUuid(value.manifestId)) return false
    if (!isArray(value.except) || value.except.length > ListingLimit.SELECTION) return false
    for (const one of value.except) if (!isObjectKey(one)) return false
    return true
  }
  return false
}

const isJobSource = (value: unknown): boolean => {
  if (!isRecord(value) || !onlyAllowed(value, ["remoteId", "bucket", "selection"])) return false
  const { remoteId, bucket, selection } = value
  return isUuid(remoteId) && isBucket(bucket) && isSelection(selection)
}

const isUploadRequest = (value: unknown): value is UploadRequest => {
  if (!isRecord(value)) return false
  if (
    !onlyAllowed(value, [
      "uploadId",
      "location",
      "folder",
      "name",
      "size",
      "contentType",
      "conflict",
      "replace",
      "modifiedEpoch"
    ])
  ) {
    return false
  }
  const { uploadId, location, folder, name, size, contentType, conflict, replace, modifiedEpoch } = value
  if (!isUuid(uploadId)) return false
  if (!isLocation(location)) return false
  if (!isArray(folder) || folder.length > 64) return false
  for (const one of folder) if (!isEntryName(one)) return false
  if (!isEntryName(name)) return false
  if (!isCount(size) || size > TransferLimit.OBJECT) return false
  if (!isString(contentType) || contentType.length > 255) return false
  if (!isConflictPolicy(conflict)) return false
  if (replace !== undefined && !isUuid(replace)) return false
  if (modifiedEpoch !== undefined && !isInt(modifiedEpoch)) return false
  return true
}

const isRequest = (value: unknown): value is Request => {
  if (!isRecord(value)) return false
  switch (value._tag) {
    case "Copy":
    case "Move":
      return onlyAllowed(value, ["_tag", "source", "target"]) && isJobSource(value.source) && isLocation(value.target)
    case "Rename":
      return onlyAllowed(value, ["_tag", "source", "name"]) && isObjectRef(value.source) && isEntryName(value.name)
    case "Delete":
      return onlyAllowed(value, ["_tag", "source"]) && isJobSource(value.source)
    case "UploadPath": {
      if (!onlyAllowed(value, ["_tag", "path", "target"])) return false
      const { path, target } = value
      if (!isArray(path) || path.length < 1 || path.length > 1_000) return false
      for (const one of path) if (!isLocalPath(one)) return false
      return isLocation(target)
    }
    case "DownloadPath":
      return (
        onlyAllowed(value, ["_tag", "source", "directory"]) && isJobSource(value.source) && isLocalPath(value.directory)
      )
    case "Upload":
      return onlyAllowed(value, ["_tag", "upload"]) && isUploadRequest(value.upload)
    case "Folder":
      return onlyAllowed(value, ["_tag", "ref"]) && isObjectRef(value.ref)
    default:
      return false
  }
}

const isRemoteAddress = (value: unknown): value is RemoteAddress => {
  if (!isRecord(value)) return false
  if (!onlyAllowed(value, ["remoteId", "provider", "endpoint", "region", "addressing"])) return false
  const { remoteId, provider, endpoint, region, addressing } = value
  if (!isUuid(remoteId)) return false
  if (provider !== undefined && !isProvider(provider)) return false
  return isEndpoint(endpoint) && isRegion(region) && isAddressing(addressing)
}

const isHeader = (value: Record<string, unknown>): boolean => {
  if (
    !onlyAllowed(value, [
      "_tag",
      "version",
      "jobId",
      "kind",
      "request",
      "label",
      "root",
      "target",
      "notice",
      "address",
      "epoch",
      "seq"
    ])
  ) {
    return false
  }
  if (value.version !== 1) return false
  if (!isUuid(value.jobId) || !isJobKind(value.kind) || !isRequest(value.request)) return false
  if (!isString(value.label)) return false
  const { root, target, notice, address } = value
  if (root !== undefined) {
    if (!isRecord(root) || !onlyAllowed(root, ["count", "name"]) || !isCount(root.count)) return false
    if (!isArray(root.name)) return false
    for (const one of root.name) if (!isString(one)) return false
  }
  if (target !== null && !isString(target)) return false
  if (!isArray(notice)) return false
  for (const one of notice) if (!isJobNotice(one)) return false
  if (address !== undefined) {
    if (!isArray(address)) return false
    for (const one of address) if (!isRemoteAddress(one)) return false
  }
  return isInt(value.epoch)
}

/** Hot path: most journal lines are Items. */
const isItem = (value: Record<string, unknown>): boolean => {
  if (Object.keys(value).length !== 10) return false
  if (!isCount(value.item) || !isCount(value.size) || !isInt(value.modifiedEpoch) || !isBoolean(value.marker)) {
    return false
  }
  const { etag, source, target, existing } = value
  if (etag !== null && typeof etag !== "string") return false
  if (!isItemPlace(source) || !isItemPlace(target)) return false
  if (existing !== null) {
    if (
      !isVersionRecord(existing) ||
      !(existing.etag === null || typeof existing.etag === "string") ||
      !isCount(existing.size) ||
      !isInt(existing.modifiedEpoch)
    ) {
      return false
    }
  }
  return true
}

const isVersionRecord = (value: unknown): value is Record<string, unknown> => {
  if (!isRecord(value)) return false
  let index = 0
  for (const key in value) {
    if (index === 0) {
      if (key !== "etag") return false
    } else if (index === 1) {
      if (key !== "size") return false
    } else if (index === 2) {
      if (key !== "modifiedEpoch") return false
    } else {
      return false
    }
    index++
  }
  return index === 3
}

const isItemRef = (value: unknown): boolean => {
  if (!isRecord(value)) return false
  let index = 0
  for (const key in value) {
    if (index === 0) {
      if (key !== "remoteId") return false
    } else if (index === 1) {
      if (key !== "bucket") return false
    } else if (index === 2) {
      if (key !== "key") return false
    } else {
      return false
    }
    index++
  }
  if (index !== 3) return false
  const { remoteId, bucket, key } = value
  if (!isUuid(remoteId) || !isBucket(bucket) || typeof key !== "string") return false
  return ParseObjectKey(key) !== undefined
}

const isItemPlace = (value: unknown): boolean => {
  if (value === null) return true
  if (!isRecord(value)) return false
  if (value._tag === "Remote") {
    let index = 0
    for (const key in value) {
      if (index === 0) {
        if (key !== "_tag") return false
      } else if (index === 1) {
        if (key !== "ref") return false
      } else {
        return false
      }
      index++
    }
    return index === 2 && isItemRef(value.ref)
  }
  if (value._tag === "Disk") {
    let index = 0
    for (const key in value) {
      if (index === 0) {
        if (key !== "_tag") return false
      } else if (index === 1) {
        if (key !== "directory") return false
      } else if (index === 2) {
        if (key !== "name") return false
      } else {
        return false
      }
      index++
    }
    return index === 3 && typeof value.directory === "string" && typeof value.name === "string"
  }
  return false
}

const isSealed = (value: Record<string, unknown>): boolean => {
  return onlyAllowed(value, ["_tag", "count", "size", "seq"]) && isCount(value.count) && isCount(value.size)
}

const isStarted = (value: Record<string, unknown>): boolean => {
  return (
    onlyAllowed(value, ["_tag", "conflict", "epoch", "seq"]) && isConflictPolicy(value.conflict) && isInt(value.epoch)
  )
}

const isPhase = (value: Record<string, unknown>): boolean => {
  return onlyAllowed(value, ["_tag", "phase", "seq"]) && isJobPhase(value.phase)
}

const isChoice = (value: Record<string, unknown>): boolean => {
  return (
    onlyAllowed(value, ["_tag", "item", "choice", "everyItem", "seq"]) &&
    isCount(value.item) &&
    isConflictChoice(value.choice) &&
    isBoolean(value.everyItem)
  )
}

const isIntent = (value: Record<string, unknown>): boolean => {
  return (
    onlyAllowed(value, ["_tag", "item", "step", "epoch", "seq"]) &&
    isCount(value.item) &&
    isJournalStep(value.step) &&
    (value.epoch === undefined || isInt(value.epoch))
  )
}

const isRefused = (value: Record<string, unknown>): boolean => {
  return (
    onlyAllowed(value, ["_tag", "item", "target", "seq"]) &&
    isCount(value.item) &&
    (value.target === undefined || isObjectRef(value.target))
  )
}

const isUnanswered = (value: Record<string, unknown>): boolean => {
  return (
    onlyAllowed(value, ["_tag", "item", "target", "epoch", "seq"]) &&
    isCount(value.item) &&
    isObjectRef(value.target) &&
    isInt(value.epoch)
  )
}

const isAnswered = (value: Record<string, unknown>): boolean => {
  return onlyAllowed(value, ["_tag", "item", "target", "seq"]) && isCount(value.item) && isObjectRef(value.target)
}

const isMultipart = (value: Record<string, unknown>): boolean => {
  return (
    onlyAllowed(value, ["_tag", "item", "uploadId", "target", "partSize", "seq"]) &&
    isCount(value.item) &&
    isString(value.uploadId) &&
    isObjectRef(value.target) &&
    isCount(value.partSize)
  )
}

const isPart = (value: Record<string, unknown>): boolean => {
  return (
    onlyAllowed(value, ["_tag", "item", "number", "etag", "size", "digest", "seq"]) &&
    isCount(value.item) &&
    isCount(value.number) &&
    isString(value.etag) &&
    isCount(value.size) &&
    (value.digest === undefined || isString(value.digest))
  )
}

const isDone = (value: Record<string, unknown>): boolean => {
  return (
    onlyAllowed(value, ["_tag", "item", "step", "outcome", "version", "detail", "seq"]) &&
    isCount(value.item) &&
    isJournalStep(value.step) &&
    isItemOutcome(value.outcome) &&
    isVersion(value.version) &&
    isString(value.detail)
  )
}

const isState = (value: Record<string, unknown>): boolean => {
  const { state, detail, epoch } = value
  return (
    onlyAllowed(value, ["_tag", "state", "detail", "epoch", "seq"]) &&
    isJobState(state) &&
    (detail === null || isString(detail)) &&
    isInt(epoch)
  )
}

const isDismissed = (value: Record<string, unknown>): boolean => {
  return onlyAllowed(value, ["_tag", "seq"])
}

const isFastLine = (value: unknown): value is JournalLine => {
  if (!isRecord(value)) return false
  const line = value
  if (!isCount(line.seq)) return false
  switch (line._tag) {
    case "Header":
      return isHeader(line)
    case "Item":
      return isItem(line)
    case "Sealed":
      return isSealed(line)
    case "Started":
      return isStarted(line)
    case "Phase":
      return isPhase(line)
    case "Choice":
      return isChoice(line)
    case "Intent":
      return isIntent(line)
    case "Refused":
      return isRefused(line)
    case "Unanswered":
      return isUnanswered(line)
    case "Answered":
      return isAnswered(line)
    case "Multipart":
      return isMultipart(line)
    case "Part":
      return isPart(line)
    case "Done":
      return isDone(line)
    case "State":
      return isState(line)
    case "Dismissed":
      return isDismissed(line)
    default:
      return false
  }
}

const normalizeRef = (ref: ObjectRef): ObjectRef => ({
  remoteId: ref.remoteId,
  bucket: ref.bucket,
  key: ref.key
})

const normalizeLocation = (location: Location): Location => ({
  remoteId: location.remoteId,
  bucket: location.bucket,
  prefix: location.prefix
})

const normalizeSelection = (selection: Selection): Selection =>
  selection._tag === "Pick"
    ? { _tag: "Pick", key: selection.key }
    : { _tag: "Manifest", manifestId: selection.manifestId, except: selection.except }

const normalizeRequest = (request: Request): Request => {
  switch (request._tag) {
    case "Copy":
    case "Move":
      return {
        _tag: request._tag,
        source: {
          remoteId: request.source.remoteId,
          bucket: request.source.bucket,
          selection: normalizeSelection(request.source.selection)
        },
        target: normalizeLocation(request.target)
      }
    case "Rename":
      return { _tag: "Rename", source: normalizeRef(request.source), name: request.name }
    case "Delete":
      return {
        _tag: "Delete",
        source: {
          remoteId: request.source.remoteId,
          bucket: request.source.bucket,
          selection: normalizeSelection(request.source.selection)
        }
      }
    case "UploadPath":
      return { _tag: "UploadPath", path: request.path, target: normalizeLocation(request.target) }
    case "DownloadPath":
      return {
        _tag: "DownloadPath",
        source: {
          remoteId: request.source.remoteId,
          bucket: request.source.bucket,
          selection: normalizeSelection(request.source.selection)
        },
        directory: request.directory
      }
    case "Upload": {
      const { upload } = request
      return {
        _tag: "Upload",
        upload: {
          uploadId: upload.uploadId,
          location: normalizeLocation(upload.location),
          folder: upload.folder,
          name: upload.name,
          size: upload.size,
          contentType: upload.contentType,
          conflict: upload.conflict,
          ...(upload.replace === undefined ? {} : { replace: upload.replace }),
          ...(upload.modifiedEpoch === undefined ? {} : { modifiedEpoch: upload.modifiedEpoch })
        }
      }
    }
    case "Folder":
      return { _tag: "Folder", ref: normalizeRef(request.ref) }
  }
}

const normalizeAddress = (address: RemoteAddress): RemoteAddress => ({
  remoteId: address.remoteId,
  ...(address.provider === undefined ? {} : { provider: address.provider }),
  endpoint: address.endpoint,
  region: address.region,
  addressing: address.addressing
})

/** Whether an optional key is present as undefined, which Schema encoding refuses rather than omitting. */
const hasExplicitUndefined = (entry: JournalLine): boolean => {
  if (entry._tag === "Header") {
    if (Object.hasOwn(entry, "root") && entry.root === undefined) return true
    if (Object.hasOwn(entry, "address") && entry.address === undefined) return true
    if (entry.request._tag === "Upload") {
      const { upload } = entry.request
      if (Object.hasOwn(upload, "replace") && upload.replace === undefined) return true
      if (Object.hasOwn(upload, "modifiedEpoch") && upload.modifiedEpoch === undefined) return true
    }
    for (const address of entry.address ?? []) {
      if (Object.hasOwn(address, "provider") && address.provider === undefined) return true
    }
    return false
  }
  if (entry._tag === "Intent") return Object.hasOwn(entry, "epoch") && entry.epoch === undefined
  if (entry._tag === "Refused") return Object.hasOwn(entry, "target") && entry.target === undefined
  if (entry._tag === "Part") return Object.hasOwn(entry, "digest") && entry.digest === undefined
  return false
}

const hasHighUnit = (text: string): boolean => {
  for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) >= 0x7f) return true
  return false
}

const escapeHigh = (json: string): string =>
  json.replace(highUnits, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)

type ItemLine = Extract<JournalLine, { readonly _tag: "Item" }>

const itemHasHigh = (entry: ItemLine): boolean => {
  if (entry.etag !== null && hasHighUnit(entry.etag)) return true
  if (entry.existing !== null && entry.existing.etag !== null && hasHighUnit(entry.existing.etag)) return true
  const { source, target } = entry
  if (source !== null && source._tag === "Disk" && (hasHighUnit(source.directory) || hasHighUnit(source.name))) {
    return true
  }
  if (target !== null && target._tag === "Disk" && (hasHighUnit(target.directory) || hasHighUnit(target.name))) {
    return true
  }
  return false
}

const encodeItem = (entry: ItemLine): string | undefined => {
  if (!isFastLine(entry)) return undefined
  const json = JSON.stringify({
    seq: entry.seq,
    _tag: "Item",
    item: entry.item,
    source: entry.source,
    target: entry.target,
    size: entry.size,
    etag: entry.etag,
    modifiedEpoch: entry.modifiedEpoch,
    marker: entry.marker,
    existing: entry.existing
  })
  return `${itemHasHigh(entry) ? escapeHigh(json) : json}\n`
}

const encodeFast = (entry: JournalLine): object | undefined => {
  if (!isFastLine(entry) || hasExplicitUndefined(entry)) return undefined
  const { seq } = entry
  switch (entry._tag) {
    case "Header": {
      const { version, jobId, kind, request, label, root, target, notice, address, epoch } = entry
      return {
        seq,
        _tag: "Header",
        version,
        jobId,
        kind,
        request: normalizeRequest(request),
        label,
        ...(root === undefined ? {} : { root: { count: root.count, name: root.name } }),
        target,
        notice,
        ...(address === undefined ? {} : { address: address.map(normalizeAddress) }),
        epoch
      }
    }
    case "Sealed":
      return { seq, _tag: "Sealed", count: entry.count, size: entry.size }
    case "Started":
      return { seq, _tag: "Started", conflict: entry.conflict, epoch: entry.epoch }
    case "Phase":
      return { seq, _tag: "Phase", phase: entry.phase }
    case "Choice":
      return { seq, _tag: "Choice", item: entry.item, choice: entry.choice, everyItem: entry.everyItem }
    case "Intent":
      return {
        seq,
        _tag: "Intent",
        item: entry.item,
        step: entry.step,
        ...(entry.epoch === undefined ? {} : { epoch: entry.epoch })
      }
    case "Refused":
      return {
        seq,
        _tag: "Refused",
        item: entry.item,
        ...(entry.target === undefined ? {} : { target: normalizeRef(entry.target) })
      }
    case "Unanswered":
      return {
        seq,
        _tag: "Unanswered",
        item: entry.item,
        target: normalizeRef(entry.target),
        epoch: entry.epoch
      }
    case "Answered":
      return { seq, _tag: "Answered", item: entry.item, target: normalizeRef(entry.target) }
    case "Multipart":
      return {
        seq,
        _tag: "Multipart",
        item: entry.item,
        uploadId: entry.uploadId,
        target: normalizeRef(entry.target),
        partSize: entry.partSize
      }
    case "Part":
      return {
        seq,
        _tag: "Part",
        item: entry.item,
        number: entry.number,
        etag: entry.etag,
        size: entry.size,
        ...(entry.digest === undefined ? {} : { digest: entry.digest })
      }
    case "Done":
      return {
        seq,
        _tag: "Done",
        item: entry.item,
        step: entry.step,
        outcome: entry.outcome,
        version:
          entry.version === null
            ? null
            : {
                etag: entry.version.etag,
                size: entry.version.size,
                modifiedEpoch: entry.version.modifiedEpoch
              },
        detail: entry.detail
      }
    case "State":
      return { seq, _tag: "State", state: entry.state, detail: entry.detail, epoch: entry.epoch }
    case "Dismissed":
      return { seq, _tag: "Dismissed" }
  }
}

const parseLine = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const decodeParsed = (value: unknown): Option.Option<JournalLine> =>
  Option.gen(function* () {
    const [entry, { seq }] = [yield* decodeEntry(value), yield* decodePlace(value)]
    return { ...entry, seq }
  })

const encodeSlow = (entry: JournalLine): string => {
  const { seq, ...item } = entry
  return `{"seq":${seq},${encode(item)
    .slice(1)
    .replace(highUnits, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`
}

/** Lines decoded before other fibers get a turn. */
const DecodeBatch = 2_000

export const JobFile = (jobId: JobId) => `${DataPath.JOB}/${jobId}${suffix}`

export const FileJob = (name: string): Option.Option<JobId> =>
  name.endsWith(suffix) ? decodeId(name.slice(0, -suffix.length)) : Option.none()

/**
 * Lines are plain ASCII, with everything else escaped. A cut can then never split a character, and any other
 * character in a journal proves damage that a text decoder would otherwise have hidden.
 */
export const EncodeLine = (line: ReadonlyArray<JournalLine>): string => {
  let out = ""
  for (const entry of line) {
    if (entry._tag === "Item") {
      const encoded = encodeItem(entry)
      out += encoded === undefined ? encodeSlow(entry) : encoded
      continue
    }
    const value = encodeFast(entry)
    if (value === undefined) {
      out += encodeSlow(entry)
      continue
    }
    const json = JSON.stringify(value)
    out += `${highUnit.test(json) ? json.replace(highUnits, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`) : json}\n`
  }
  return out
}

/** The part before a torn last line. */
export const WholeLine = (text: string): string => text.slice(0, text.lastIndexOf("\n") + 1)

/** The first `count` lines. Undefined when there are fewer. */
export const FirstLine = (text: string, count: number): string | undefined => {
  let end = 0
  for (let line = 0; line < count; line++) {
    end = text.indexOf("\n", end) + 1
    if (end === 0) return undefined
  }
  return text.slice(0, end)
}

export const DecodeJournal = Effect.fnUntraced(function* (text: string) {
  const whole = WholeLine(text)
  const line = whole === "" ? [] : whole.slice(0, -1).split("\n")
  const entry: JournalLine[] = []
  const end = (damaged: boolean): Journal => ({ entry, torn: whole.length < text.length, damaged })
  for (let index = 0; index < line.length; index++) {
    if (index % DecodeBatch === DecodeBatch - 1) yield* Effect.yieldNow
    const value = line[index]
    if (value === undefined || !plainLine.test(value)) return end(true)
    const parsed = parseLine(value)
    if (parsed === undefined) return end(true)
    if (isFastLine(parsed)) {
      entry.push(parsed)
      continue
    }
    const decoded = decodeParsed(parsed)
    if (Option.isNone(decoded)) return end(true)
    entry.push(decoded.value)
  }
  return end(false)
})
