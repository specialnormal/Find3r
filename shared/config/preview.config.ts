import type { ValueOf } from "./value.config"

export const PreviewKind = {
  IMAGE: "image",
  TEXT: "text",
  PDF: "pdf",
  AUDIO: "audio",
  VIDEO: "video",
  NONE: "none"
} as const
export type PreviewKind = ValueOf<typeof PreviewKind>

/** The only media types ever served inline. SVG and HTML are absent on purpose: they can run script. */
export const InlineType = {
  "image/png": PreviewKind.IMAGE,
  "image/jpeg": PreviewKind.IMAGE,
  "image/gif": PreviewKind.IMAGE,
  "image/webp": PreviewKind.IMAGE,
  "image/avif": PreviewKind.IMAGE,
  "image/bmp": PreviewKind.IMAGE,
  "text/plain": PreviewKind.TEXT,
  "application/pdf": PreviewKind.PDF,
  "audio/mpeg": PreviewKind.AUDIO,
  "audio/mp4": PreviewKind.AUDIO,
  "audio/wav": PreviewKind.AUDIO,
  "audio/ogg": PreviewKind.AUDIO,
  "audio/flac": PreviewKind.AUDIO,
  "video/mp4": PreviewKind.VIDEO,
  "video/webm": PreviewKind.VIDEO,
  "video/quicktime": PreviewKind.VIDEO
} as const satisfies Record<string, PreviewKind>

export const PreviewLimit = {
  /** Text shown before the preview is cut. */
  TEXT_BYTE: 512 * 1024,
  IMAGE_BYTE: 64 * 1024 * 1024,
  /** The same two for a preview nobody asked for, which the gallery loads when the selection rests. */
  AUTOMATIC_TEXT_BYTE: 64 * 1024,
  AUTOMATIC_IMAGE_BYTE: 8 * 1024 * 1024,
  /** Temporary copies the Mac helper holds for previews. The least recently shown go first. */
  COPY_BYTE: 256 * 1024 * 1024,
  /** Copies that stay whatever they weigh, because the app may still be about to read them. A few large ones fit any disk. */
  COPY_COUNT: 3,
  /** What stays free on the disk when another app is given a file. */
  RESERVE_BYTE: 1_000_000_000
} as const

/** How much of an object a request may answer with. The server keeps to it before it reads. */
export const PreviewBound = {
  /** The whole object. Downloads and Open in App. */
  NONE: "none",
  /** Quick Look: at most `Preview.previewSize`. */
  LOOK: "look",
  /** The gallery: only what `Preview.automatic` allows, and less text. */
  GALLERY: "gallery"
} as const
export type PreviewBound = ValueOf<typeof PreviewBound>
