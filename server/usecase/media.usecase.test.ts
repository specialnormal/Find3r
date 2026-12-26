import { expect, it } from "vitest"

import {
  AlternateName,
  ContentTypeOf,
  Disposition,
  InlineTypeOf,
  KindGroup,
  KindGroupOf,
  KindLabel,
  SafeName
} from "./media.usecase"

it("trusts a stored type on the allow-list and guesses only when the type says nothing", () => {
  expect(InlineTypeOf("a.bin", "image/PNG; x=1")).toBe("image/png")
  expect(InlineTypeOf("a.jpg", "application/octet-stream")).toBe("image/jpeg")
  expect(InlineTypeOf("a.JPG", undefined)).toBe("image/jpeg")
  expect(InlineTypeOf("notes.md", "text/markdown")).toBe("text/plain")
  expect(InlineTypeOf("data.json", "application/json")).toBe("text/plain")
  expect(InlineTypeOf("song.m4a", "audio/x-m4a")).toBe("audio/mp4")
  expect(InlineTypeOf("song.mp3", "audio/mp3")).toBe("audio/mpeg")
})

it("never shows a type that can run script", () => {
  for (const [name, type] of [
    ["a.svg", "image/svg+xml"],
    ["a.png", "image/svg+xml"],
    ["a.txt", "text/html"],
    ["a.html", undefined],
    ["a.svg", "application/octet-stream"],
    ["a.xml", "text/xml"],
    ["a.txt", "constructor"],
    ["a", undefined]
  ] as const) {
    expect(InlineTypeOf(name, type)).toBeUndefined()
  }
})

it("names files for people", () => {
  expect(KindLabel("a.pdf")).toBe("PDF document")
  expect(KindLabel("a.JPEG")).toBe("JPEG image")
  expect(KindLabel("a.xyz")).toBe("XYZ file")
  expect(KindLabel("README")).toBe("Document")
  expect(KindLabel(".env")).toBe("Document")
  expect(KindLabel("a.this is no extension")).toBe("Document")
  expect(ContentTypeOf("a.png")).toBe("image/png")
  expect(ContentTypeOf("a.svg")).toBe("image/svg+xml")
  expect(ContentTypeOf("a")).toBe("application/octet-stream")
})

it("knows a group for everything the two apps draw an icon for", () => {
  const list = {
    [KindGroup.IMAGE]: "jpg jpe jpeg png gif webp avif bmp tif tiff heic svg ico",
    [KindGroup.MOVIE]: "mp4 mov m4v webm mkv avi",
    [KindGroup.AUDIO]: "mp3 m4a aac wav ogg opus flac aif aiff",
    [KindGroup.PDF]: "pdf",
    [KindGroup.DOCUMENT]: "txt md log rtf doc docx pages xls xlsx ppt pptx",
    [KindGroup.CODE]:
      "js jsx mjs ts tsx mts json yaml yml toml xml htm html css rs go py rb sh sql c h cpp java swift kt csv tsv",
    [KindGroup.ARCHIVE]: "zip tgz gz tar xz bz2 zst 7z rar dmg iso",
    [KindGroup.OTHER]: "bin xyz"
  }
  for (const [group, extension] of Object.entries(list)) {
    for (const one of extension.split(" ")) expect([one, KindGroupOf(`a.${one}`)]).toEqual([one, group])
  }
  expect(KindGroupOf("README")).toBe(KindGroup.DOCUMENT)
  expect(KindGroupOf("a.MKV")).toBe(KindGroup.MOVIE)
})

it("writes a disposition that no name can break out of", () => {
  expect(Disposition("a b.txt", false)).toBe(`attachment; filename="a b.txt"; filename*=UTF-8''a%20b.txt`)
  const hostile = Disposition('x"\r\nset-cookie: a=1/..\\é\u202e.txt', true)
  expect(hostile).toMatch(/^inline; filename="[\x20-\x7e]*"; filename\*=UTF-8''[\w%.!~-]+$/)
  expect(hostile).not.toMatch(/[\r\n]/)
  expect(Disposition("รายงาน.pdf", false)).toContain(
    "filename*=UTF-8''%E0%B8%A3%E0%B8%B2%E0%B8%A2%E0%B8%87%E0%B8%B2%E0%B8%99.pdf"
  )
  expect(Disposition("it's (1)*.txt", false)).toContain("filename*=UTF-8''it%27s%20%281%29%2A.txt")
  expect(Disposition("", false)).toContain('filename="download"')
})

it("makes any name safe as one file on disk", () => {
  expect(SafeName("a/b\0c")).toBe("a_b_c")
  expect(SafeName("..")).toBe("download")
  expect(SafeName(`${"ก".repeat(300)}.pdf`)).toBe(`${"ก".repeat(60)}.pdf`)
})

it("fits a copy to its disk last, so that a cut leaves no name the disk cannot hold", () => {
  const fit = (name: string) => name.replace(/[. ]$/, "_")
  expect(SafeName("x.", fit)).toBe("x_")
  expect(SafeName(`${"a".repeat(59)} longer`, fit)).toBe(`${"a".repeat(59)}_`)
})

it("finds the next name to try beside an existing one", () => {
  expect(AlternateName("a.txt", 2)).toBe("a%20(2).txt".replace("(", "%28").replace(")", "%29"))
  expect(AlternateName("trip/a.tar.gz", 3)).toBe("trip/a%20%283%29.tar.gz")
  expect(AlternateName("trip.d/.env", 2)).toBe("trip.d/.env%20%282%29")
  expect(AlternateName("trip/a b.txt", 2, (text) => text)).toBe("trip/a b (2).txt")
  expect(AlternateName("%FF", 2)).toBe("%FF%20%282%29")
})
