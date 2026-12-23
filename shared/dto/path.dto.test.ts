import { Schema } from "effect"
import { describe, expect, it } from "vitest"

import { HostName } from "@/shared/config/host.config"

import { BasePath, IsBelow, IsRooted, JoinPath, LocalPath, NameBelow, SlashPath } from "./path.dto"

const posix = ["/", "/Users/me/Downloads", "/a\\b", "/C:\\a"]
const windows = [
  "C:\\",
  "c:\\Users\\me\\ดาวน์โหลด",
  "\\\\nas\\photo",
  "\\\\nas\\photo\\2026\\a.jpg",
  "\\\\wsl.localhost\\Ubuntu\\home"
]
const refused = [
  "",
  "Downloads",
  "C:",
  "C:a.txt",
  "C:/Users",
  "\\Users",
  "\\\\nas",
  "\\\\nas\\",
  "\\\\.\\PhysicalDrive0",
  "\\\\?\\C:\\Users",
  "\\\\.",
  "C:\\a.txt:hidden",
  "\\\\nas\\photo\\a:b",
  "C:\\a\0b",
  "/a\0b"
]

describe("a local path", () => {
  it("is absolute and written as its own system writes it", () => {
    const accepts = Schema.is(LocalPath)
    for (const path of [...posix, ...windows]) expect(accepts(path), path).toBe(true)
    for (const path of refused) expect(accepts(path), path).toBe(false)
    expect(accepts(`/${"a".repeat(4_096)}`)).toBe(false)
  })

  it("belongs to one host only", () => {
    for (const path of posix) {
      expect([IsRooted(path, HostName.POSIX), IsRooted(path, HostName.WINDOWS)], path).toEqual([true, false])
    }
    for (const path of windows) {
      expect([IsRooted(path, HostName.POSIX), IsRooted(path, HostName.WINDOWS)], path).toEqual([false, true])
    }
  })
})

/** A folder, a name below it and the path of both. */
const place = [
  ["/Users/me", "photo/a.txt", "/Users/me/photo/a.txt"],
  ["/", "a.txt", "/a.txt"],
  ["/a", "b\\c", "/a/b\\c"],
  ["C:\\Users\\me", "photo/a.txt", "C:\\Users\\me\\photo\\a.txt"],
  ["D:\\", "photo/a.txt", "D:\\photo\\a.txt"],
  ["\\\\nas\\photo", "2026/a.txt", "\\\\nas\\photo\\2026\\a.txt"]
] as const

describe("a name below a folder", () => {
  it("joins, and comes apart into the same two", () => {
    for (const [directory, name, path] of place) {
      expect(JoinPath(directory, name)).toBe(path)
      expect(BasePath(path, name)).toBe(directory)
      expect(NameBelow(directory, path)).toBe(name)
    }
  })

  it("joins below a folder that ends in a separator, and below the empty one of an older journal", () => {
    expect(JoinPath("/tmp/", "a")).toBe("/tmp/a")
    expect(JoinPath("C:\\tmp\\", "a")).toBe("C:\\tmp\\a")
    expect(JoinPath("", "a.txt")).toBe("/a.txt")
  })

  it("is nothing for the root itself", () => {
    expect([NameBelow("/", "/"), NameBelow("D:\\", "D:\\")]).toEqual(["", ""])
  })

  it("tells what lies below a folder from what only begins like it", () => {
    for (const [path, root] of [
      ["/a/b", "/a"],
      ["/a", "/a"],
      ["/a", "/"],
      ["C:\\a\\b", "C:\\a"],
      ["C:\\a", "C:\\"],
      ["\\\\nas\\photo\\a", "\\\\nas\\photo"]
    ] as const) {
      expect(IsBelow(path, root), `${path} ${root}`).toBe(true)
    }
    for (const [path, root] of [
      ["/ab", "/a"],
      ["/", "/a"],
      ["C:\\ab", "C:\\a"],
      ["D:\\a", "C:\\"],
      ["\\\\nas\\photo2", "\\\\nas\\photo"]
    ] as const) {
      expect(IsBelow(path, root), `${path} ${root}`).toBe(false)
    }
  })

  it("compares with slashes, which are separators on Windows only", () => {
    expect([SlashPath("C:\\a\\b"), SlashPath("\\\\nas\\a"), SlashPath("/a\\b")]).toEqual(["C:/a/b", "//nas/a", "/a\\b"])
  })
})
