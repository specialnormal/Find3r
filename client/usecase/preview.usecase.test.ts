import { expect, it } from "@effect/vitest"

import { SampleBucket, SampleRemoteId } from "@/client/adapter/finder.memory.adapter"
import { RowKind } from "@/shared/config/listing.config"
import { PreviewKind } from "@/shared/config/preview.config"
import { ObjectKey } from "@/shared/dto/key.dto"
import type { Preview } from "@/shared/dto/preview.dto"

import { CutText, IconKind, IconOf } from "./preview.usecase"

const preview: Preview = {
  ref: { remoteId: SampleRemoteId, bucket: SampleBucket, key: ObjectKey.make("a.txt") },
  name: "a.txt",
  kind: PreviewKind.TEXT,
  contentType: "text/plain",
  size: 600_000,
  previewSize: 6_000,
  automatic: false
}

it("says when only the start of a text is shown", () => {
  expect(CutText(preview)).toBe("Showing the first 6 KB of 600 KB.")
  expect(CutText({ ...preview, size: 6_000 })).toBeNull()
  expect(CutText({ ...preview, kind: PreviewKind.PDF })).toBeNull()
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
