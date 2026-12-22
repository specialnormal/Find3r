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
  IMAGE_BYTE: 64 * 1024 * 1024
} as const
