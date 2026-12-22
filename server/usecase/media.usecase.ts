import { InlineType, type PreviewKind } from "@/shared/config/preview.config"
import { EncodeKey } from "@/shared/dto/key.dto"

/** Extension to media type and the words of the Kind column. */
const Media = {
  png: ["image/png", "PNG image"],
  jpg: ["image/jpeg", "JPEG image"],
  jpeg: ["image/jpeg", "JPEG image"],
  gif: ["image/gif", "GIF image"],
  webp: ["image/webp", "WebP image"],
  avif: ["image/avif", "AVIF image"],
  bmp: ["image/bmp", "BMP image"],
  heic: ["image/heic", "HEIC image"],
  tif: ["image/tiff", "TIFF image"],
  tiff: ["image/tiff", "TIFF image"],
  svg: ["image/svg+xml", "SVG image"],
  pdf: ["application/pdf", "PDF document"],
  txt: ["text/plain", "Plain text"],
  log: ["text/plain", "Log file"],
  md: ["text/markdown", "Markdown document"],
  csv: ["text/csv", "CSV document"],
  json: ["application/json", "JSON document"],
  yaml: ["application/yaml", "YAML document"],
  yml: ["application/yaml", "YAML document"],
  toml: ["application/toml", "TOML document"],
  html: ["text/html", "HTML document"],
  htm: ["text/html", "HTML document"],
  xml: ["application/xml", "XML document"],
  css: ["text/css", "CSS file"],
  js: ["text/javascript", "JavaScript file"],
  ts: ["text/plain", "TypeScript file"],
  mp3: ["audio/mpeg", "MP3 audio"],
  m4a: ["audio/mp4", "MPEG-4 audio"],
  wav: ["audio/wav", "WAV audio"],
  ogg: ["audio/ogg", "Ogg audio"],
  flac: ["audio/flac", "FLAC audio"],
  mp4: ["video/mp4", "MPEG-4 movie"],
  webm: ["video/webm", "WebM movie"],
  mov: ["video/quicktime", "QuickTime movie"],
  zip: ["application/zip", "ZIP archive"],
  gz: ["application/gzip", "Gzip archive"],
  tar: ["application/x-tar", "Tar archive"],
  doc: ["application/msword", "Word document"],
  docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Word document"],
  xls: ["application/vnd.ms-excel", "Excel workbook"],
  xlsx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Excel workbook"],
  ppt: ["application/vnd.ms-powerpoint", "PowerPoint presentation"],
  pptx: ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "PowerPoint presentation"]
} as const satisfies Record<string, readonly [string, string]>

const known: ReadonlyMap<string, readonly [string, string]> = new Map(Object.entries(Media))
const inline: ReadonlyMap<string, PreviewKind> = new Map(Object.entries(InlineType))
/** Types that are text to a reader and harmless when served as `text/plain`. */
const textual = new Set([
  "text/markdown",
  "text/csv",
  "text/css",
  "text/javascript",
  "application/json",
  "application/yaml",
  "application/toml"
])
/** Stored types that carry no information, because an uploader did not know better. */
const vague = new Set(["", "application/octet-stream", "binary/octet-stream"])

const generic = "application/octet-stream"

const extensionOf = (name: string) => /[^.]\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase()

export const ContentTypeOf = (name: string): string => known.get(extensionOf(name) ?? "")?.[0] ?? generic

/** The text of the Kind column. */
export const KindLabel = (name: string): string => {
  const extension = extensionOf(name)
  if (extension === undefined) return "Document"
  return known.get(extension)?.[1] ?? `${extension.toUpperCase()} file`
}

/** The allow-listed type an object may be shown as. Undefined means it can only be downloaded. */
export const InlineTypeOf = (name: string, stored: string | undefined): string | undefined => {
  const base = (stored ?? "").split(";")[0]?.trim().toLowerCase() ?? ""
  const type = vague.has(base) ? ContentTypeOf(name) : base
  if (inline.has(type)) return type
  return textual.has(type) ? "text/plain" : undefined
}

/** How an allow-listed type is shown. */
export const PreviewKindOf = (type: string | undefined): PreviewKind | undefined => inline.get(type ?? "")

/** One file name that any disk accepts and that keeps its extension when cut. */
export const SafeName = (name: string): string => {
  // oxlint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f/\\:]/g, "_")
  if (/^\.{0,2}$/.test(clean)) return "download"
  const extension = extensionOf(clean)
  const tail = extension === undefined ? "" : clean.slice(-extension.length - 1)
  // 60 characters of any script fit the 255 bytes that file systems allow.
  return `${Array.from(clean.slice(0, clean.length - tail.length))
    .slice(0, 60)
    .join("")}${tail}`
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
