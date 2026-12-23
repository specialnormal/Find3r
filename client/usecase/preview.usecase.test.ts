import { expect, it } from "@effect/vitest"

import { SampleBucket, SampleRemoteId } from "@/client/adapter/finder.memory.adapter"
import { RowKind } from "@/shared/config/listing.config"
import { PreviewBound, PreviewKind } from "@/shared/config/preview.config"
import { ObjectKey } from "@/shared/dto/key.dto"
import type { Preview } from "@/shared/dto/preview.dto"

import { CutText, IconKind, IconOf, ReasonOf } from "./preview.usecase"

const preview: Preview = {
  ref: { remoteId: SampleRemoteId, bucket: SampleBucket, key: ObjectKey.make("a.txt") },
  name: "a.txt",
  kind: PreviewKind.TEXT,
  contentType: "text/plain",
  size: 600_000,
  previewSize: 6_000,
  automatic: false,
  version: "1"
}

it("says when only the start of a text is shown", () => {
  const { GALLERY, LOOK } = PreviewBound
  expect(CutText(preview, LOOK)).toBe("Showing the first 6 KB of 600 KB.")
  expect(CutText({ ...preview, previewSize: 524_288 }, GALLERY)).toBe("Showing the first 66 KB of 600 KB.")
  expect(CutText({ ...preview, size: 6_000 }, LOOK)).toBeNull()
  expect(CutText({ ...preview, kind: PreviewKind.PDF }, LOOK)).toBeNull()
})

it("gives a reason, and Quick Look where that helps, for whatever does not load by itself", () => {
  expect(ReasonOf({ ...preview, automatic: true })).toBeNull()
  const reason = (kind: PreviewKind) => ReasonOf({ ...preview, kind, size: 9_000_000 })
  expect(reason(PreviewKind.NONE)).toEqual({ text: "No preview for this kind of file.", look: false })
  expect(reason(PreviewKind.IMAGE)?.text).toContain("9 MB")
  for (const kind of Object.values(PreviewKind)) expect(reason(kind)?.look).toBe(kind !== PreviewKind.NONE)
})

it.each([
  ["Beach.JPG", IconKind.IMAGE],
  ["clip.mp4", IconKind.VIDEO],
  ["a.b.tar.gz", IconKind.ARCHIVE],
  ["main.ts", IconKind.CODE],
  ["รายงาน.pdf", IconKind.PDF],
  ["LICENSE", IconKind.FILE],
  ["odd.", IconKind.FILE]
])("draws %s by its ending", (name, icon) => {
  expect(IconOf({ kind: RowKind.OBJECT, name })).toBe(icon)
  expect(IconOf({ kind: RowKind.FOLDER, name })).toBe(IconKind.FOLDER)
})
