import { InlineType, type PreviewKind } from "@/shared/config/preview.config"
import type { ValueOf } from "@/shared/config/value.config"
import { EncodeKey } from "@/shared/dto/key.dto"

/** What rows are put together by when they are grouped by kind, in the order the groups are listed. */
export const KindGroup = {
  IMAGE: "Images",
  MOVIE: "Movies",
  AUDIO: "Audio",
  PDF: "PDF Documents",
  DOCUMENT: "Documents",
  CODE: "Code and Data",
  ARCHIVE: "Archives",
  OTHER: "Other"
} as const
export type KindGroup = ValueOf<typeof KindGroup>

/**
 * Extension to media type, the words of the Kind column and its group. The only place that knows them: clients show
 * what the server says. Their icon tables name no extension that is missing here.
 */
const Media = {
  png: ["image/png", "PNG image", KindGroup.IMAGE],
  jpg: ["image/jpeg", "JPEG image", KindGroup.IMAGE],
  jpeg: ["image/jpeg", "JPEG image", KindGroup.IMAGE],
  jpe: ["image/jpeg", "JPEG image", KindGroup.IMAGE],
  gif: ["image/gif", "GIF image", KindGroup.IMAGE],
  webp: ["image/webp", "WebP image", KindGroup.IMAGE],
  avif: ["image/avif", "AVIF image", KindGroup.IMAGE],
  bmp: ["image/bmp", "BMP image", KindGroup.IMAGE],
  heic: ["image/heic", "HEIC image", KindGroup.IMAGE],
  tif: ["image/tiff", "TIFF image", KindGroup.IMAGE],
  tiff: ["image/tiff", "TIFF image", KindGroup.IMAGE],
  svg: ["image/svg+xml", "SVG image", KindGroup.IMAGE],
  ico: ["image/vnd.microsoft.icon", "Windows icon", KindGroup.IMAGE],
  mp4: ["video/mp4", "MPEG-4 movie", KindGroup.MOVIE],
  m4v: ["video/x-m4v", "MPEG-4 movie", KindGroup.MOVIE],
  webm: ["video/webm", "WebM movie", KindGroup.MOVIE],
  mov: ["video/quicktime", "QuickTime movie", KindGroup.MOVIE],
  mkv: ["video/matroska", "Matroska movie", KindGroup.MOVIE],
  avi: ["video/x-msvideo", "AVI movie", KindGroup.MOVIE],
  mp3: ["audio/mpeg", "MP3 audio", KindGroup.AUDIO],
  m4a: ["audio/mp4", "MPEG-4 audio", KindGroup.AUDIO],
  aac: ["audio/aac", "AAC audio", KindGroup.AUDIO],
  wav: ["audio/wav", "WAV audio", KindGroup.AUDIO],
  ogg: ["audio/ogg", "Ogg audio", KindGroup.AUDIO],
  opus: ["audio/ogg", "Opus audio", KindGroup.AUDIO],
  flac: ["audio/flac", "FLAC audio", KindGroup.AUDIO],
  aif: ["audio/aiff", "AIFF audio", KindGroup.AUDIO],
  aiff: ["audio/aiff", "AIFF audio", KindGroup.AUDIO],
  pdf: ["application/pdf", "PDF document", KindGroup.PDF],
  txt: ["text/plain", "Plain text", KindGroup.DOCUMENT],
  log: ["text/plain", "Log file", KindGroup.DOCUMENT],
  md: ["text/markdown", "Markdown document", KindGroup.DOCUMENT],
  rtf: ["application/rtf", "Rich text document", KindGroup.DOCUMENT],
  doc: ["application/msword", "Word document", KindGroup.DOCUMENT],
  docx: [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "Word document",
    KindGroup.DOCUMENT
  ],
  pages: ["application/vnd.apple.pages", "Pages document", KindGroup.DOCUMENT],
  xls: ["application/vnd.ms-excel", "Excel workbook", KindGroup.DOCUMENT],
  xlsx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Excel workbook", KindGroup.DOCUMENT],
  ppt: ["application/vnd.ms-powerpoint", "PowerPoint presentation", KindGroup.DOCUMENT],
  pptx: [
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "PowerPoint presentation",
    KindGroup.DOCUMENT
  ],
  csv: ["text/csv", "CSV document", KindGroup.CODE],
  tsv: ["text/tab-separated-values", "TSV document", KindGroup.CODE],
  json: ["application/json", "JSON document", KindGroup.CODE],
  yaml: ["application/yaml", "YAML document", KindGroup.CODE],
  yml: ["application/yaml", "YAML document", KindGroup.CODE],
  toml: ["application/toml", "TOML document", KindGroup.CODE],
  html: ["text/html", "HTML document", KindGroup.CODE],
  htm: ["text/html", "HTML document", KindGroup.CODE],
  xml: ["application/xml", "XML document", KindGroup.CODE],
  css: ["text/css", "CSS file", KindGroup.CODE],
  js: ["text/javascript", "JavaScript file", KindGroup.CODE],
  mjs: ["text/javascript", "JavaScript file", KindGroup.CODE],
  jsx: ["text/javascript", "JavaScript file", KindGroup.CODE],
  ts: ["text/plain", "TypeScript file", KindGroup.CODE],
  mts: ["text/plain", "TypeScript file", KindGroup.CODE],
  tsx: ["text/plain", "TypeScript file", KindGroup.CODE],
  rs: ["text/plain", "Rust file", KindGroup.CODE],
  go: ["text/plain", "Go file", KindGroup.CODE],
  py: ["text/plain", "Python file", KindGroup.CODE],
  rb: ["text/plain", "Ruby file", KindGroup.CODE],
  sh: ["text/plain", "Shell script", KindGroup.CODE],
  sql: ["text/plain", "SQL file", KindGroup.CODE],
  c: ["text/plain", "C file", KindGroup.CODE],
  h: ["text/plain", "C header", KindGroup.CODE],
  cpp: ["text/plain", "C++ file", KindGroup.CODE],
  java: ["text/plain", "Java file", KindGroup.CODE],
  swift: ["text/plain", "Swift file", KindGroup.CODE],
  kt: ["text/plain", "Kotlin file", KindGroup.CODE],
  zip: ["application/zip", "ZIP archive", KindGroup.ARCHIVE],
  gz: ["application/gzip", "Gzip archive", KindGroup.ARCHIVE],
  tgz: ["application/gzip", "Gzip archive", KindGroup.ARCHIVE],
  tar: ["application/x-tar", "Tar archive", KindGroup.ARCHIVE],
  xz: ["application/x-xz", "XZ archive", KindGroup.ARCHIVE],
  bz2: ["application/x-bzip2", "Bzip2 archive", KindGroup.ARCHIVE],
  zst: ["application/zstd", "Zstandard archive", KindGroup.ARCHIVE],
  "7z": ["application/x-7z-compressed", "7-Zip archive", KindGroup.ARCHIVE],
  rar: ["application/vnd.rar", "RAR archive", KindGroup.ARCHIVE],
  dmg: ["application/x-apple-diskimage", "Disk image", KindGroup.ARCHIVE],
  iso: ["application/x-iso9660-image", "Disk image", KindGroup.ARCHIVE]
} as const satisfies Record<string, readonly [string, string, KindGroup]>

const known: ReadonlyMap<string, readonly [string, string, KindGroup]> = new Map(Object.entries(Media))
const inline: ReadonlyMap<string, PreviewKind> = new Map(Object.entries(InlineType))
/** Types that are text to a reader and harmless when served as `text/plain`. */
const textual = new Set([
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "text/css",
  "text/javascript",
  "application/json",
  "application/yaml",
  "application/toml"
])
/** Stored types that carry no information, because an uploader did not know better. */
const vague = new Set(["", "application/octet-stream", "binary/octet-stream"])

/** Other names of types on the allow-list. Browsers and `file` write the first one for a `.m4a`. */
const alias: ReadonlyMap<string, string> = new Map([
  ["audio/x-m4a", "audio/mp4"],
  ["audio/m4a", "audio/mp4"],
  ["audio/mp3", "audio/mpeg"]
])

const generic = "application/octet-stream"

const extensionOf = (name: string) => /[^.]\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase()

export const ContentTypeOf = (name: string): string => known.get(extensionOf(name) ?? "")?.[0] ?? generic

/** The text of the Kind column. */
export const KindLabel = (name: string): string => {
  const extension = extensionOf(name)
  if (extension === undefined) return "Document"
  return known.get(extension)?.[1] ?? `${extension.toUpperCase()} file`
}

/** A name without an extension is a document, as in the Kind column. */
export const KindGroupOf = (name: string): KindGroup => {
  const extension = extensionOf(name)
  if (extension === undefined) return KindGroup.DOCUMENT
  return known.get(extension)?.[2] ?? KindGroup.OTHER
}

/** The allow-listed type an object may be shown as. Undefined means it can only be downloaded. */
export const InlineTypeOf = (name: string, stored: string | undefined): string | undefined => {
  const base = (stored ?? "").split(";")[0]?.trim().toLowerCase() ?? ""
  const type = vague.has(base) ? ContentTypeOf(name) : (alias.get(base) ?? base)
  if (inline.has(type)) return type
  return textual.has(type) ? "text/plain" : undefined
}

/** How an allow-listed type is shown. */
export const PreviewKindOf = (type: string | undefined): PreviewKind | undefined => inline.get(type ?? "")

/** These only say how the bytes were sent. Every other encoding, known or not, changes what they mean. */
const transport: ReadonlySet<string> = new Set(["", "identity", "aws-chunked"])

/** What has to be undone before the bytes are what their type says, in the order it was done. Empty for nothing. */
export const EncodingOf = (encoding = ""): string =>
  encoding
    .toLowerCase()
    .split(",")
    .map((one) => one.trim())
    .filter((one) => !transport.has(one))
    .join()

/** The compression a client can undo by itself. */
export const CompressionOf = (encoding: string | undefined): string | undefined => {
  const one = EncodingOf(encoding)
  return /^(?:gzip|br|zstd|deflate)$/.test(one) ? one : undefined
}

/**
 * One file name that any disk accepts and that keeps its extension when cut. `fit` makes it one that this very disk can
 * hold. It comes last, since a cut may leave a space at the end.
 */
export const SafeName = (name: string, fit: (name: string) => string = (one) => one): string => {
  // oxlint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f/\\:]/g, "_")
  if (/^\.{0,2}$/.test(clean)) return "download"
  const extension = extensionOf(clean)
  const tail = extension === undefined ? "" : clean.slice(-extension.length - 1)
  // 60 characters of any script fit the 255 bytes that file systems allow.
  return fit(
    `${Array.from(clean.slice(0, clean.length - tail.length))
      .slice(0, 60)
      .join("")}${tail}`
  )
}

/** A Content-Disposition value. Header syntax and direction marks in the name cannot escape it. */
export const Disposition = (name: string, shown: boolean): string => {
  // oxlint-disable-next-line no-control-regex
  const clean = name.toWellFormed().replace(/[\u0000-\u001f\u007f/\\\u202a-\u202e\u2066-\u2069]/g, "_") || "download"
  const ascii = clean.replace(/[^\x20-\x7e]|["%]/g, "_")
  const encoded = encodeURIComponent(clean).replace(
    /['()*]/g,
    (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`
  )
  return `${shown ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/**
 * `report.pdf` becomes `report (2).pdf`. Works on the wire form of a key, so names that are not UTF-8 survive, and
 * on a plain path when `encode` is the identity.
 */
export const AlternateName = (path: string, serial: number, encode: (text: string) => string = EncodeKey): string => {
  const name = path.slice(path.lastIndexOf("/") + 1)
  const extension = /[^.]((?:\.tar)?\.[A-Za-z0-9]{1,8})$/.exec(name)?.[1] ?? ""
  return `${path.slice(0, path.length - extension.length)}${encode(` (${serial})`)}${extension}`
}
